import {
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  InventoryBatch,
  PaymentMethod,
  Product,
  Purchase,
  PurchaseItem,
  PurchaseReturnItem,
  PurchaseReturnRefundMethod,
  Supplier,
} from '../types/shop';
import { roundMoney } from '../utils/formatters';
import { getEffectiveBaseUnit, roundStockQty } from '../utils/packaging';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import {
  clip,
  generateTxnNumber,
  runTxWithLegacyProductActiveHeal,
  shopCol,
  shopDoc,
} from './shopBase';

export interface PurchaseBatchRemainingSummary {
  purchaseItem: PurchaseItem;
  batch: InventoryBatch | null;
  originalBaseQty: number;
  alreadyReturnedBaseQty: number;
  batchRemainingBaseQty: number;
  soldOrAdjustedBaseQty: number;
  returnableBaseQty: number;
  unitCostInBase: number;
  remainingReturnableAmount: number;
}

export function computePurchaseBatchRemainingSummary(
  poItems: PurchaseItem[],
  poBatches: InventoryBatch[],
  productMap: Map<string, Product>
): PurchaseBatchRemainingSummary[] {
  const usedBatchIds = new Set<string>();

  return poItems
    .filter((item) => item.status !== 'cancelled')
    .map((item) => {
      const originalBaseQty = roundStockQty(
        item.baseQuantity ?? item.quantity * (item.conversionFactor || 1)
      );
      const alreadyReturnedBaseQty = roundStockQty(Math.max(0, item.returnedBaseQty || 0));
      const itemExp = item.expiryDate || '';
      const conv = roundStockQty(item.conversionFactor || 1) || 1;
      const expectedBaseCost =
        conv > 0 ? Math.max(0, Math.round((item.purchasePricePerUnit || 0) / conv)) : 0;

      const candidates = poBatches.filter(
        (b) =>
          b.purchaseId === item.purchaseId &&
          b.productId === item.productId &&
          b.status !== 'cancelled' &&
          !usedBatchIds.has(b.id)
      );

      let matchedBatch: InventoryBatch | null =
        candidates.find(
          (b) =>
            (b.expiryDate || '') === itemExp &&
            roundStockQty(b.initialBaseQty) === originalBaseQty
        ) ||
        candidates.find(
          (b) =>
            (b.expiryDate || '') === itemExp &&
            Math.abs((b.unitCostInBase || 0) - expectedBaseCost) <= 1
        ) ||
        candidates[0] ||
        null;

      if (!matchedBatch) {
        matchedBatch =
          poBatches.find(
            (b) =>
              b.purchaseId === item.purchaseId &&
              b.productId === item.productId &&
              b.status !== 'cancelled' &&
              !usedBatchIds.has(b.id)
          ) || null;
      }
      if (matchedBatch) {
        usedBatchIds.add(matchedBatch.id);
      }

      const product = productMap.get(item.productId);
      const batchRemainingBaseQty = matchedBatch
        ? roundStockQty(Math.max(0, matchedBatch.remainingBaseQty || 0))
        : 0;
      const soldOrAdjustedBaseQty = matchedBatch
        ? roundStockQty(
            Math.max(0, originalBaseQty - alreadyReturnedBaseQty - batchRemainingBaseQty)
          )
        : roundStockQty(Math.max(0, originalBaseQty - alreadyReturnedBaseQty));

      const itemUnreturnedCap = roundStockQty(
        Math.max(0, originalBaseQty - alreadyReturnedBaseQty)
      );
      const prodStockCap = product
        ? roundStockQty(Math.max(0, Number(product.currentStock) || 0))
        : batchRemainingBaseQty;
      const returnableBaseQty = matchedBatch
        ? roundStockQty(Math.min(itemUnreturnedCap, batchRemainingBaseQty, prodStockCap))
        : 0;

      const unitCostInBase = matchedBatch
        ? Math.max(0, roundMoney(matchedBatch.unitCostInBase))
        : expectedBaseCost;
      const remainingReturnableAmount = Math.max(
        0,
        Math.round((item.lineTotal || 0) - (item.returnedAmount || 0))
      );

      return {
        purchaseItem: item,
        batch: matchedBatch,
        originalBaseQty,
        alreadyReturnedBaseQty,
        batchRemainingBaseQty,
        soldOrAdjustedBaseQty,
        returnableBaseQty,
        unitCostInBase,
        remainingReturnableAmount,
      };
    });
}

export interface CreatePurchaseReturnLineInput {
  purchaseItemId: string;
  batchId: string;
  unitName?: string;
  conversionFactor?: number;
  quantity: number;
  reason: string;
}

export interface CreatePurchaseReturnInput {
  purchaseId: string;
  returnDate: string;
  paymentMethod: PaymentMethod;
  payableReductionAmount: number;
  cashRefundAmount: number;
  supplierCreditAmount: number;
  notes: string;
  items: CreatePurchaseReturnLineInput[];
}

export interface CreatePurchaseReturnResult {
  returnId: string;
  returnNumber: string;
  supplierCreditId?: string;
  totalReturnAmount: number;
}

export async function createPurchaseReturn(
  uid: string,
  input: CreatePurchaseReturnInput
): Promise<CreatePurchaseReturnResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test((input.returnDate || '').trim())) {
    throw new Error('Please select a valid return date.');
  }
  if (!input.purchaseId) throw new Error('Purchase reference is required.');
  if (!input.items.length) throw new Error('Please select at least one item to return.');

  for (const line of input.items) {
    const qty = roundStockQty(Number(line.quantity) || 0);
    const conv = roundStockQty(Number(line.conversionFactor) || 1);
    if (qty <= 0 || conv <= 0) {
      throw new Error('Return quantity must be greater than zero.');
    }
    if (!line.purchaseItemId || !line.batchId) {
      throw new Error('Selected item batch reference is missing.');
    }
    if (!clip(line.reason, 200)) {
      throw new Error('Please enter a return reason for every returned item.');
    }
  }

  const returnRef = doc(shopCol(uid, 'purchaseReturns'));
  const returnNumber = generateTxnNumber('PR');

  let preloadedItemIds: string[] = [];
  let preloadedProductIds: string[] = [];
  try {
    const itemsSnap = await getDocs(
      query(
        shopCol(uid, 'purchaseItems'),
        where('ownerUid', '==', uid),
        where('purchaseId', '==', input.purchaseId)
      )
    );
    preloadedItemIds = itemsSnap.docs.map((d) => d.id);
    preloadedProductIds = Array.from(
      new Set(
        itemsSnap.docs
          .map((d) => String((d.data() as PurchaseItem).productId || ''))
          .filter(Boolean)
      )
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/purchaseItems`);
  }

  const allBatchIds = Array.from(new Set(input.items.map((l) => l.batchId)));
  const allItemIds = Array.from(
    new Set([...preloadedItemIds, ...input.items.map((l) => l.purchaseItemId)])
  );

  let createdCreditId: string | undefined;
  let computedTotalReturn = 0;
  let supplierNameForLog = '';
  let purchaseNumberForLog = '';
  const affectedProductIds = new Set<string>(preloadedProductIds);

  try {
    let missingActiveProductIds: string[] = [];

    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          const pRef = shopDoc(uid, 'purchases', input.purchaseId);
          const pSnap = await tx.get(pRef);
          if (!pSnap.exists()) throw new Error('Purchase not found.');
          const curP = { id: pSnap.id, ...(pSnap.data() as Omit<Purchase, 'id'>) };
          if (curP.status === 'cancelled') {
            throw new Error('Cannot return items from a cancelled purchase.');
          }
          purchaseNumberForLog = curP.purchaseNumber;
          supplierNameForLog = curP.supplierName;

          const supRef = shopDoc(uid, 'suppliers', curP.supplierId);
          const preloadedProdSet = new Set(preloadedProductIds);

          const [supSnap, itemSnaps, batchSnaps, preloadedProdSnaps] = await Promise.all([
            tx.get(supRef),
            Promise.all(allItemIds.map((id) => tx.get(shopDoc(uid, 'purchaseItems', id)))),
            Promise.all(allBatchIds.map((id) => tx.get(shopDoc(uid, 'inventoryBatches', id)))),
            Promise.all(preloadedProductIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
          ]);

          if (!supSnap.exists()) throw new Error('Supplier not found.');
          const supplier = { id: supSnap.id, ...(supSnap.data() as Omit<Supplier, 'id'>) };

          const itemMap = new Map<string, PurchaseItem>();
          const prodIdSet = new Set<string>();
          for (const snap of itemSnaps) {
            if (snap.exists()) {
              const item = { id: snap.id, ...(snap.data() as Omit<PurchaseItem, 'id'>) };
              itemMap.set(item.id, item);
              if (item.productId) prodIdSet.add(item.productId);
            }
          }
          for (const line of input.items) {
            const pItem = itemMap.get(line.purchaseItemId);
            if (!pItem) {
              throw new Error('Purchase item record not found.');
            }
            if (pItem.purchaseId !== curP.id) {
              throw new Error('Purchase item does not belong to the selected purchase.');
            }
            if (pItem.status === 'cancelled') {
              throw new Error(`Cannot return cancelled item "${pItem.productName}".`);
            }
            prodIdSet.add(pItem.productId);
          }

          const batchMap = new Map<string, InventoryBatch>();
          for (const snap of batchSnaps) {
            if (snap.exists()) {
              batchMap.set(snap.id, {
                id: snap.id,
                ...(snap.data() as Omit<InventoryBatch, 'id'>),
              });
            }
          }

          const missingProdIds = Array.from(prodIdSet).filter((pid) => !preloadedProdSet.has(pid));
          const extraProdSnaps =
            missingProdIds.length > 0
              ? await Promise.all(missingProdIds.map((pid) => tx.get(shopDoc(uid, 'products', pid))))
              : [];
          const productSnaps = [...preloadedProdSnaps, ...extraProdSnaps];
          const productMap = new Map<string, Product>();
          const runningProductStock = new Map<string, number>();
          for (const snap of productSnaps) {
            if (snap.exists()) {
              const rawProd = snap.data() as Omit<Product, 'id'>;
              if (rawProd.isActive === undefined) {
                missingActiveProductIds.push(snap.id);
              }
              const prod = { id: snap.id, ...rawProd };
              productMap.set(snap.id, prod);
              runningProductStock.set(snap.id, roundStockQty(Number(prod.currentStock) || 0));
            }
          }

          const batchDeducted = new Map<string, number>();
          const itemDeducted = new Map<string, number>();
          const itemAmountDeducted = new Map<string, number>();
          const productDeducted = new Map<string, number>();

          const returnItems: PurchaseReturnItem[] = [];
          const pendingMovements: Array<{
            productId: string;
            productName: string;
            quantityChange: number;
            previousStock: number;
            newStock: number;
            unitName: string;
            unitQuantity: number;
            conversionFactor: number;
            baseQuantity: number;
            unitCost: number;
            totalCost: number;
            notes: string;
          }> = [];

          let totalReturnAmount = 0;
          let totalBaseQuantity = 0;

          for (const line of input.items) {
            const pItem = itemMap.get(line.purchaseItemId)!;
            const batch = batchMap.get(line.batchId);
            if (!batch) {
              throw new Error(`Inventory batch for "${pItem.productName}" not found.`);
            }
            if (batch.purchaseId !== curP.id || batch.productId !== pItem.productId) {
              throw new Error(`Inventory batch does not match "${pItem.productName}" in this purchase.`);
            }
            if (batch.status !== 'active' || roundStockQty(batch.remainingBaseQty) <= 0) {
              throw new Error(`Batch for "${pItem.productName}" has no remaining returnable stock.`);
            }
            const product = productMap.get(pItem.productId);
            if (!product) {
              throw new Error(`Product "${pItem.productName}" not found.`);
            }
            affectedProductIds.add(product.id);

            const unitQty = roundStockQty(Number(line.quantity));
            const conv = roundStockQty(Number(line.conversionFactor) || 1);
            const baseQty = roundStockQty(unitQty * conv);
            const baseUnit = getEffectiveBaseUnit(product);
            const unitLabel = clip(line.unitName || pItem.unitName || baseUnit, 40) || baseUnit;

            const originalItemBase = roundStockQty(
              pItem.baseQuantity ?? pItem.quantity * (pItem.conversionFactor || 1)
            );
            const alreadyReturnedBase = roundStockQty(Math.max(0, pItem.returnedBaseQty || 0));
            const itemUnreturnedCap = roundStockQty(
              Math.max(0, originalItemBase - alreadyReturnedBase - (itemDeducted.get(pItem.id) || 0))
            );
            const batchRemCap = roundStockQty(
              Math.max(0, batch.remainingBaseQty - (batchDeducted.get(batch.id) || 0))
            );
            const prodStockCap = roundStockQty(
              Math.max(0, runningProductStock.get(product.id) || 0)
            );

            const maxAllowedBase = roundStockQty(
              Math.min(itemUnreturnedCap, batchRemCap, prodStockCap)
            );
            if (baseQty > maxAllowedBase) {
              throw new Error(
                `Cannot return ${baseQty} ${baseUnit} of "${product.name}". Maximum returnable remaining from this purchase lot is ${maxAllowedBase} ${baseUnit}.`
              );
            }

            const prevStock = runningProductStock.get(product.id) || 0;
            const nextStock = roundStockQty(prevStock - baseQty);
            runningProductStock.set(product.id, nextStock);

            batchDeducted.set(batch.id, roundStockQty((batchDeducted.get(batch.id) || 0) + baseQty));
            itemDeducted.set(pItem.id, roundStockQty((itemDeducted.get(pItem.id) || 0) + baseQty));
            productDeducted.set(
              product.id,
              roundStockQty((productDeducted.get(product.id) || 0) + baseQty)
            );

            const unitCostInBase = Math.max(0, roundMoney(batch.unitCostInBase));
            const unitCostPerSelectedUnit = roundMoney(unitCostInBase * conv);
            const fifoInventoryCost = roundMoney(baseQty * unitCostInBase);
            const remainingItemMonetary = Math.max(
              0,
              Math.round(
                (pItem.lineTotal || 0) -
                  (pItem.returnedAmount || 0) -
                  (itemAmountDeducted.get(pItem.id) || 0)
              )
            );

            const isExhaustingRemainingItem = baseQty >= itemUnreturnedCap;
            const computedLineTotal = isExhaustingRemainingItem
              ? remainingItemMonetary
              : Math.min(remainingItemMonetary, Math.max(0, Math.round(baseQty * unitCostInBase)));

            if (computedLineTotal <= 0 && unitCostInBase > 0) {
              throw new Error(`Computed return amount for "${product.name}" must be at least PKR 1.`);
            }

            itemAmountDeducted.set(
              pItem.id,
              Math.round((itemAmountDeducted.get(pItem.id) || 0) + computedLineTotal)
            );

            totalReturnAmount += computedLineTotal;
            totalBaseQuantity = roundStockQty(totalBaseQuantity + baseQty);

            returnItems.push({
              productId: product.id,
              productName: clip(product.name, 180),
              purchaseItemId: pItem.id,
              batchId: batch.id,
              unitName: unitLabel,
              unitQuantity: unitQty,
              conversionFactor: conv,
              baseQuantity: baseQty,
              unitCostInBase,
              unitCostPerSelectedUnit,
              lineTotal: computedLineTotal,
              reason: clip(line.reason, 200),
            });

            pendingMovements.push({
              productId: product.id,
              productName: clip(product.name, 180),
              quantityChange: -baseQty,
              previousStock: prevStock,
              newStock: nextStock,
              unitName: unitLabel,
              unitQuantity: unitQty,
              conversionFactor: conv,
              baseQuantity: baseQty,
              unitCost: unitCostInBase,
              totalCost: fifoInventoryCost,
              notes: clip(
                `Purchase Return ${returnNumber} on ${curP.purchaseNumber} (${unitQty} ${unitLabel}): ${line.reason}`,
                500
              ),
            });
          }

          if (totalReturnAmount <= 0) {
            throw new Error('Total return amount must be greater than PKR 0.');
          }
          computedTotalReturn = totalReturnAmount;

          const payableReductionAmount = Math.round(
            Math.max(0, Number(input.payableReductionAmount) || 0)
          );
          const cashRefundAmount = Math.round(Math.max(0, Number(input.cashRefundAmount) || 0));
          const supplierCreditAmount = Math.round(
            Math.max(0, Number(input.supplierCreditAmount) || 0)
          );

          if (payableReductionAmount + cashRefundAmount + supplierCreditAmount !== totalReturnAmount) {
            throw new Error(
              `Refund breakdown (${payableReductionAmount + cashRefundAmount + supplierCreditAmount}) must equal total return amount (PKR ${totalReturnAmount}).`
            );
          }

          const currentPoBalanceDue = Math.max(0, Math.round(curP.balanceDue || 0));
          if (payableReductionAmount > currentPoBalanceDue) {
            throw new Error(
              `Payable reduction (PKR ${payableReductionAmount}) cannot exceed remaining PO balance due (PKR ${currentPoBalanceDue}).`
            );
          }

          let refundMethod: PurchaseReturnRefundMethod = 'mixed';
          if (payableReductionAmount === totalReturnAmount) {
            refundMethod = 'payable_reduction';
          } else if (cashRefundAmount === totalReturnAmount) {
            refundMethod = 'cash_refund';
          } else if (supplierCreditAmount === totalReturnAmount) {
            refundMethod = 'supplier_credit';
          }

          let supplierCreditRefId = '';
          if (supplierCreditAmount > 0) {
            const creditRef = doc(shopCol(uid, 'supplierCredits'));
            const creditNumber = generateTxnNumber('SC');
            supplierCreditRefId = creditRef.id;
            createdCreditId = creditRef.id;
            tx.set(creditRef, {
              ownerUid: uid,
              creditNumber,
              creditDate: input.returnDate,
              supplierId: supplier.id,
              supplierName: clip(supplier.name, 150),
              sourceReturnId: returnRef.id,
              sourceReturnNumber: returnNumber,
              sourcePurchaseId: curP.id,
              sourcePurchaseNumber: curP.purchaseNumber,
              originalAmount: supplierCreditAmount,
              remainingAmount: supplierCreditAmount,
              usedAmount: 0,
              status: 'available',
              appliedPurchaseIds: [],
              notes: clip(
                input.notes || `Credit issued from purchase return ${returnNumber} (${curP.purchaseNumber})`,
                500
              ),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          for (const [bId, dedQty] of batchDeducted.entries()) {
            const batch = batchMap.get(bId)!;
            const nextRem = roundStockQty(Math.max(0, batch.remainingBaseQty - dedQty));
            tx.update(shopDoc(uid, 'inventoryBatches', bId), {
              remainingBaseQty: nextRem,
              status: nextRem <= 0 ? 'exhausted' : 'active',
              updatedAt: serverTimestamp(),
            });
          }

          for (const [itemId, dedBase] of itemDeducted.entries()) {
            const pItem = itemMap.get(itemId)!;
            const dedAmt = itemAmountDeducted.get(itemId) || 0;
            tx.update(shopDoc(uid, 'purchaseItems', itemId), {
              returnedBaseQty: roundStockQty((pItem.returnedBaseQty || 0) + dedBase),
              returnedAmount: Math.round((pItem.returnedAmount || 0) + dedAmt),
              updatedAt: serverTimestamp(),
            });
          }

          for (const [pid, nextStock] of runningProductStock.entries()) {
            if ((productDeducted.get(pid) || 0) > 0) {
              tx.update(shopDoc(uid, 'products', pid), {
                currentStock: nextStock,
                updatedAt: serverTimestamp(),
              });
            }
          }

          const nextPoBalanceDue = Math.max(0, currentPoBalanceDue - payableReductionAmount);
          const nextPoReturned = Math.round((curP.returnedAmount || 0) + totalReturnAmount);
          const nextPoCashRefunded = Math.round((curP.cashRefunded || 0) + cashRefundAmount);
          const nextPoCreditIssued = Math.round((curP.creditIssued || 0) + supplierCreditAmount);
          const returnNoteSuffix = `Return ${returnNumber}: PKR ${totalReturnAmount}`;
          const nextPoNotes = curP.notes ? `${curP.notes} | ${returnNoteSuffix}` : returnNoteSuffix;

          tx.update(pRef, {
            balanceDue: nextPoBalanceDue,
            returnedAmount: nextPoReturned,
            cashRefunded: nextPoCashRefunded,
            creditIssued: nextPoCreditIssued,
            notes: clip(nextPoNotes, 500),
            updatedAt: serverTimestamp(),
          });

          tx.update(supRef, {
            outstandingBalance: Math.max(
              0,
              roundMoney((supplier.outstandingBalance || 0) - payableReductionAmount)
            ),
            creditBalance: roundMoney((supplier.creditBalance || 0) + supplierCreditAmount),
            totalReturned: roundMoney((supplier.totalReturned || 0) + totalReturnAmount),
            totalRefundedCash: roundMoney((supplier.totalRefundedCash || 0) + cashRefundAmount),
            totalCreditIssued: roundMoney((supplier.totalCreditIssued || 0) + supplierCreditAmount),
            updatedAt: serverTimestamp(),
          });

          tx.set(returnRef, {
            ownerUid: uid,
            returnNumber,
            returnDate: input.returnDate,
            purchaseId: curP.id,
            purchaseNumber: curP.purchaseNumber,
            supplierId: supplier.id,
            supplierName: clip(supplier.name, 150),
            refundMethod,
            paymentMethod: input.paymentMethod,
            totalReturnAmount,
            payableReductionAmount,
            cashRefundAmount,
            supplierCreditAmount,
            ...(supplierCreditRefId ? { supplierCreditId: supplierCreditRefId } : {}),
            totalBaseQuantity,
            itemCount: returnItems.length,
            items: returnItems,
            notes: clip(input.notes, 500),
            status: 'completed',
            createdAt: serverTimestamp(),
          });

          for (const mov of pendingMovements) {
            tx.set(doc(shopCol(uid, 'stockMovements')), {
              ownerUid: uid,
              productId: mov.productId,
              productName: mov.productName,
              movementDate: input.returnDate,
              movementType: 'purchase_return',
              quantityChange: mov.quantityChange,
              previousStock: mov.previousStock,
              newStock: mov.newStock,
              unitName: mov.unitName,
              unitQuantity: mov.unitQuantity,
              conversionFactor: mov.conversionFactor,
              baseQuantity: mov.baseQuantity,
              unitCost: mov.unitCost,
              totalCost: mov.totalCost,
              referenceId: returnRef.id,
              notes: mov.notes,
              createdAt: serverTimestamp(),
            });
          }

          tx.set(doc(shopCol(uid, 'auditLogs')), {
            ownerUid: uid,
            action: 'purchase_return',
            entityType: 'purchaseReturn',
            entityId: returnRef.id,
            summary: clip(
              `Purchase return ${returnNumber} on ${curP.purchaseNumber} (${supplier.name}): PKR ${totalReturnAmount}`,
              400
            ),
            createdAt: serverTimestamp(),
          });
        })
    );
  } catch (err) {
    if (
      err instanceof Error &&
      /not found|cannot return|does not belong|remaining|exceed|equal total|at least|must be/i.test(
        err.message
      )
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/purchaseReturns/${returnRef.id}`);
  }

  scheduleCatalogProjectionSync(uid, Array.from(affectedProductIds));
  enqueueSheetsBackgroundTask({
    dedupeId: returnRef.id,
    shopId: uid,
    entityType: 'purchase',
    entityId: input.purchaseId,
    action: 'PURCHASE_RETURN',
    summary: clip(`Purchase return ${returnNumber} on ${purchaseNumberForLog} (${supplierNameForLog})`, 180),
    targetSheets: [
      'Purchases',
      'Purchase Details',
      'Products',
      'Inventory',
      'Stock Movements',
      'Suppliers',
      'Daily Summary',
      'Monthly Summary',
    ],
    affectedDates: [input.returnDate],
  });

  return {
    returnId: returnRef.id,
    returnNumber,
    supplierCreditId: createdCreditId,
    totalReturnAmount: computedTotalReturn,
  };
}
