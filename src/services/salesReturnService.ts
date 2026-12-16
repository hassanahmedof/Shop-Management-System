import {
  doc,
  getDoc,
  getDocs,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  BatchAllocation,
  Customer,
  CustomerCredit,
  InventoryBatch,
  PaymentMethod,
  Product,
  Sale,
  SaleItem,
  SalePaymentStatus,
  SaleReturnCondition,
  SaleReturnItem,
  SaleReturnRefundMethod,
} from '../types/shop';
import { normalizeCustomerWhatsapp, roundMoney, roundMoneyUp } from '../utils/formatters';
import { getEffectiveBaseUnit, getEffectiveSaleType, roundStockQty } from '../utils/packaging';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import { fetchSaleItemsAndReferencedBatches } from './saleLedgerService';
import {
  clip,
  generateTxnNumber,
  runTxWithLegacyProductActiveHeal,
  shopCol,
  shopDoc,
} from './shopBase';

export interface SaleItemReturnableSummary {
  saleItem: SaleItem;
  originalBaseQty: number;
  conversionFactor: number;
  alreadyReturnedBaseQty: number;
  alreadyReturnedSaleableBaseQty: number;
  alreadyReturnedDamagedBaseQty: number;
  remainingReturnableBaseQty: number;
  remainingReturnableAmount: number;
  unitCostInBase: number;
}

export function computeSaleReturnableSummary(saleItems: SaleItem[]): SaleItemReturnableSummary[] {
  return saleItems
    .filter((item) => item.status !== 'cancelled')
    .map((item) => {
      const conv = roundStockQty(item.conversionFactor || 1) || 1;
      const originalBaseQty = roundStockQty(
        item.baseQuantity ?? item.quantity * conv
      );
      const alreadyReturnedBaseQty = roundStockQty(Math.max(0, item.returnedBaseQty || 0));
      const alreadyReturnedSaleableBaseQty = roundStockQty(
        Math.max(0, item.returnedSaleableBaseQty || 0)
      );
      const alreadyReturnedDamagedBaseQty = roundStockQty(
        Math.max(0, item.returnedDamagedBaseQty || 0)
      );
      const remainingReturnableBaseQty = roundStockQty(
        Math.max(0, originalBaseQty - alreadyReturnedBaseQty)
      );
      const remainingReturnableAmount = Math.max(
        0,
        Math.round((item.lineTotal || 0) - (item.returnedAmount || 0))
      );
      const unitCostInBase =
        originalBaseQty > 0
          ? Math.max(0, roundMoney((item.lineCost || 0) / originalBaseQty))
          : Math.max(0, roundMoney(item.purchasePriceAtSale || 0));

      return {
        saleItem: item,
        originalBaseQty,
        conversionFactor: conv,
        alreadyReturnedBaseQty,
        alreadyReturnedSaleableBaseQty,
        alreadyReturnedDamagedBaseQty,
        remainingReturnableBaseQty,
        remainingReturnableAmount,
        unitCostInBase,
      };
    });
}

export function toDeterministicSaleReturnId(clientRequestId?: string): string | null {
  const cleaned = (clientRequestId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) return null;
  return `sr_${cleaned}`.slice(0, 96);
}

interface SlicedBatchCostResult {
  restoredAllocations: BatchAllocation[];
  totalCost: number;
  weightedBaseUnitCost: number;
}

/**
 * Computes FIFO cost slices (walking batchAllocations in reverse LIFO order) after
 * skipping `skipAlreadyReturnedBase` base units already processed on earlier returns
 * or prior sub-lines in the same return.
 */
function sliceReturnAllocationsFromSaleItem(
  item: SaleItem,
  requestedBaseQty: number,
  skipAlreadyReturnedBase: number
): SlicedBatchCostResult {
  const originalBaseQty = roundStockQty(
    item.baseQuantity ?? item.quantity * (item.conversionFactor || 1)
  );
  const fallbackBaseCost =
    originalBaseQty > 0 && item.lineCost > 0
      ? Math.max(0, roundMoney(item.lineCost / originalBaseQty))
      : Math.max(0, roundMoney(item.purchasePriceAtSale || 0));

  const allocs = Array.isArray(item.batchAllocations)
    ? item.batchAllocations.filter((a) => a && a.batchId && roundStockQty(a.consumedBaseQty) > 0)
    : [];

  if (allocs.length === 0) {
    const totalCost = roundMoney(requestedBaseQty * fallbackBaseCost);
    return {
      restoredAllocations: [],
      totalCost,
      weightedBaseUnitCost: fallbackBaseCost,
    };
  }

  let toSkip = roundStockQty(Math.max(0, skipAlreadyReturnedBase));
  let remaining = roundStockQty(Math.max(0, requestedBaseQty));
  const reversed = [...allocs].reverse();
  const restoredAllocations: BatchAllocation[] = [];
  let totalCost = 0;

  for (const alloc of reversed) {
    if (remaining <= 0) break;
    const batchQty = roundStockQty(alloc.consumedBaseQty);
    if (toSkip >= batchQty) {
      toSkip = roundStockQty(toSkip - batchQty);
      continue;
    }
    const availableInSlice = roundStockQty(batchQty - toSkip);
    toSkip = 0;

    const take = roundStockQty(Math.min(remaining, availableInSlice));
    if (take <= 0) continue;

    const unitCost = Math.max(0, roundMoney(alloc.unitCostInBase));
    restoredAllocations.push({
      batchId: alloc.batchId,
      consumedBaseQty: take,
      unitCostInBase: unitCost,
    });
    totalCost = roundMoney(totalCost + roundMoney(take * unitCost));
    remaining = roundStockQty(remaining - take);
  }

  if (remaining > 0) {
    totalCost = roundMoney(totalCost + roundMoney(remaining * fallbackBaseCost));
  }

  const weightedBaseUnitCost =
    requestedBaseQty > 0 ? roundMoney(totalCost / requestedBaseQty) : fallbackBaseCost;

  return {
    restoredAllocations,
    totalCost,
    weightedBaseUnitCost,
  };
}

export interface CreateSalesReturnLineInput {
  saleItemId: string;
  unitName?: string;
  conversionFactor?: number;
  quantity: number;
  condition: SaleReturnCondition;
  reason: string;
}

export interface CreateSalesReturnInput {
  saleId: string;
  returnDate: string;
  paymentMethod: PaymentMethod;
  dueReductionAmount: number;
  cashRefundAmount: number;
  customerCreditAmount: number;
  notes: string;
  items: CreateSalesReturnLineInput[];
  clientRequestId?: string;
}

export interface CreateSalesReturnResult {
  returnId: string;
  returnNumber: string;
  customerCreditId?: string;
  totalReturnAmount: number;
  dueReductionAmount: number;
  cashRefundAmount: number;
  customerCreditAmount: number;
  saleableBaseQuantity: number;
  damagedBaseQuantity: number;
}

export async function createSalesReturn(
  uid: string,
  input: CreateSalesReturnInput
): Promise<CreateSalesReturnResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test((input.returnDate || '').trim())) {
    throw new Error('Please select a valid return date.');
  }
  if (!input.saleId) {
    throw new Error('Sale invoice reference is required.');
  }
  if (!input.items.length) {
    throw new Error('Please select at least one item quantity to return.');
  }

  for (const line of input.items) {
    const qty = roundStockQty(Number(line.quantity) || 0);
    const conv = roundStockQty(Number(line.conversionFactor) || 1);
    if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(conv) || conv <= 0) {
      throw new Error('Return quantity and conversion factor must be greater than zero.');
    }
    if (!line.saleItemId) {
      throw new Error('Sale item reference is missing.');
    }
    if (line.condition !== 'saleable' && line.condition !== 'damaged') {
      throw new Error('Return condition must be saleable or damaged.');
    }
    if (!clip(line.reason, 200)) {
      throw new Error('Please enter a return reason for every returned item.');
    }
  }

  const deterministicId = toDeterministicSaleReturnId(input.clientRequestId);
  const returnRef = deterministicId
    ? shopDoc(uid, 'salesReturns', deterministicId)
    : doc(shopCol(uid, 'salesReturns'));
  const cleanClientRequestId = clip((input.clientRequestId || '').trim(), 96);
  const returnNumber = generateTxnNumber('SR');

  if (deterministicId) {
    try {
      const existingSnap = await getDoc(returnRef);
      if (existingSnap.exists()) {
        const d = existingSnap.data();
        return {
          returnId: existingSnap.id,
          returnNumber: String(d.returnNumber || returnNumber),
          customerCreditId: d.customerCreditId ? String(d.customerCreditId) : undefined,
          totalReturnAmount: Number(d.totalReturnAmount || 0),
          dueReductionAmount: Number(d.dueReductionAmount || 0),
          cashRefundAmount: Number(d.cashRefundAmount || 0),
          customerCreditAmount: Number(d.customerCreditAmount || 0),
          saleableBaseQuantity: Number(d.saleableBaseQuantity || 0),
          damagedBaseQuantity: Number(d.damagedBaseQuantity || 0),
        };
      }
    } catch {
      // Proceed to atomic transaction
    }
  }

  const { items: preFetchedSaleItems, uniqueProdIds, referencedBatchIds } =
    await fetchSaleItemsAndReferencedBatches(uid, input.saleId);
  const selectedItemIds = Array.from(
    new Set([
      ...input.items.map((l) => l.saleItemId),
      ...preFetchedSaleItems.map((i) => i.id),
    ])
  );

  let createdCreditId: string | undefined;
  let resultSummary: CreateSalesReturnResult = {
    returnId: returnRef.id,
    returnNumber,
    totalReturnAmount: 0,
    dueReductionAmount: 0,
    cashRefundAmount: 0,
    customerCreditAmount: 0,
    saleableBaseQuantity: 0,
    damagedBaseQuantity: 0,
  };
  const affectedSaleableProductIds = new Set<string>();
  let saleNumberForLog = '';
  let customerNameForLog = '';
  let customerIdForSheets = '';
  let saleDateForSheets = input.returnDate;

  try {
    let missingActiveProductIds: string[] = [];

    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          affectedSaleableProductIds.clear();
          createdCreditId = undefined;

          const saleRef = shopDoc(uid, 'sales', input.saleId);
          const [existingRetSnap, saleSnap, itemSnaps, prodSnaps, batchSnaps] = await Promise.all([
            deterministicId ? tx.get(returnRef) : Promise.resolve(null),
            tx.get(saleRef),
            Promise.all(selectedItemIds.map((id) => tx.get(shopDoc(uid, 'saleItems', id)))),
            Promise.all(uniqueProdIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(referencedBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);

          if (existingRetSnap && existingRetSnap.exists()) {
            const d = existingRetSnap.data();
            resultSummary = {
              returnId: existingRetSnap.id,
              returnNumber: String(d.returnNumber || returnNumber),
              customerCreditId: d.customerCreditId ? String(d.customerCreditId) : undefined,
              totalReturnAmount: Number(d.totalReturnAmount || 0),
              dueReductionAmount: Number(d.dueReductionAmount || 0),
              cashRefundAmount: Number(d.cashRefundAmount || 0),
              customerCreditAmount: Number(d.customerCreditAmount || 0),
              saleableBaseQuantity: Number(d.saleableBaseQuantity || 0),
              damagedBaseQuantity: Number(d.damagedBaseQuantity || 0),
            };
            return;
          }

          if (!saleSnap.exists()) {
            throw new Error('Sale invoice not found.');
          }
          const liveSale = { id: saleSnap.id, ...(saleSnap.data() as Omit<Sale, 'id'>) };
          if (liveSale.status === 'cancelled') {
            throw new Error('Cannot record a return against a cancelled sale.');
          }
          saleNumberForLog = liveSale.saleNumber;
          saleDateForSheets = liveSale.saleDate || input.returnDate;
          customerIdForSheets = (liveSale.customerId || '').trim();
          customerNameForLog = liveSale.customerName || '';

          const customerRef = customerIdForSheets
            ? shopDoc(uid, 'customers', customerIdForSheets)
            : null;
          const custSnap = customerRef ? await tx.get(customerRef) : null;
          const customer =
            custSnap && custSnap.exists()
              ? { id: custSnap.id, ...(custSnap.data() as Omit<Customer, 'id'>) }
              : null;

          const itemMap = new Map<string, SaleItem>();
          for (const snap of itemSnaps) {
            if (snap.exists()) {
              const sItem = { id: snap.id, ...(snap.data() as Omit<SaleItem, 'id'>) };
              itemMap.set(sItem.id, sItem);
            }
          }

          const productMap = new Map<string, Product>();
          const runningSaleableStock = new Map<string, number>();
          const runningDamagedStock = new Map<string, number>();
          for (const snap of prodSnaps) {
            if (snap.exists()) {
              const rawProd = snap.data() as Omit<Product, 'id'>;
              if (rawProd.isActive === undefined) {
                missingActiveProductIds.push(snap.id);
              }
              const prod = { id: snap.id, ...rawProd };
              productMap.set(prod.id, prod);
              runningSaleableStock.set(prod.id, roundStockQty(Math.max(0, prod.currentStock || 0)));
              runningDamagedStock.set(prod.id, roundStockQty(Math.max(0, prod.damagedStock || 0)));
            }
          }

          const batchMap = new Map<string, InventoryBatch>();
          const batchRestoreAccum = new Map<string, {
            batchId: string;
            productId: string;
            productName: string;
            totalBaseQty: number;
            unitCostInBase: number;
            expiryDate: string;
            requiresExpiry: boolean;
          }>();
          for (const snap of batchSnaps) {
            if (snap.exists()) {
              const b = { id: snap.id, ...(snap.data() as Omit<InventoryBatch, 'id'>) };
              batchMap.set(b.id, b);
            }
          }

          // Validate each input line belongs to this sale & compute item totals per saleItemId
          const requestedBaseByItem = new Map<string, number>();
          const lineResolvedMeta: Array<{
            line: CreateSalesReturnLineInput;
            sItem: SaleItem;
            product: Product;
            unitQty: number;
            conv: number;
            baseQty: number;
            unitLabel: string;
          }> = [];

          for (const line of input.items) {
            const sItem = itemMap.get(line.saleItemId);
            if (!sItem) {
              throw new Error('Selected sale item record not found.');
            }
            if (sItem.saleId !== liveSale.id) {
              throw new Error('Selected item does not belong to this invoice.');
            }
            if (sItem.status === 'cancelled') {
              throw new Error(`Cannot return cancelled item "${sItem.productName}".`);
            }
            const product = productMap.get(sItem.productId);
            if (!product) {
              throw new Error(`Product "${sItem.productName}" no longer exists.`);
            }

            const unitQty = roundStockQty(Number(line.quantity));
            const conv = roundStockQty(Number(line.conversionFactor) || sItem.conversionFactor || 1);
            const baseQty = roundStockQty(unitQty * conv);
            const baseUnit = getEffectiveBaseUnit(product);
            const unitLabel = clip(line.unitName || sItem.unitName || baseUnit, 40) || baseUnit;

            const prevRequestedForItem = requestedBaseByItem.get(sItem.id) || 0;
            const nextRequestedForItem = roundStockQty(prevRequestedForItem + baseQty);
            requestedBaseByItem.set(sItem.id, nextRequestedForItem);

            const originalItemBase = roundStockQty(
              sItem.baseQuantity ?? sItem.quantity * (sItem.conversionFactor || 1)
            );
            const alreadyReturnedBase = roundStockQty(Math.max(0, sItem.returnedBaseQty || 0));
            const maxReturnableForItem = roundStockQty(
              Math.max(0, originalItemBase - alreadyReturnedBase)
            );

            if (nextRequestedForItem > maxReturnableForItem) {
              throw new Error(
                `Cannot return ${nextRequestedForItem} ${baseUnit} of "${product.name}". Remaining returnable quantity is ${maxReturnableForItem} ${baseUnit}.`
              );
            }

            lineResolvedMeta.push({
              line,
              sItem,
              product,
              unitQty,
              conv,
              baseQty,
              unitLabel,
            });
          }

          const itemProcessedBase = new Map<string, number>();
          const itemProcessedSaleableBase = new Map<string, number>();
          const itemProcessedDamagedBase = new Map<string, number>();
          const itemProcessedAmount = new Map<string, number>();
          const saleableProductAdded = new Map<string, number>();
          const damagedProductAdded = new Map<string, number>();

          const returnItems: SaleReturnItem[] = [];
          const pendingMovements: Array<{
            productId: string;
            productName: string;
            movementType: 'sale_return' | 'sale_return_damaged';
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
          let saleableBaseQuantity = 0;
          let damagedBaseQuantity = 0;
          let totalCostRestored = 0;
          let totalDamagedCost = 0;

          for (const entry of lineResolvedMeta) {
            const { line, sItem, product, unitQty, conv, baseQty, unitLabel } = entry;
            const originalItemBase = roundStockQty(
              sItem.baseQuantity ?? sItem.quantity * (sItem.conversionFactor || 1)
            );
            const alreadyReturnedBase = roundStockQty(Math.max(0, sItem.returnedBaseQty || 0));
            const sessionPriorBase = itemProcessedBase.get(sItem.id) || 0;
            const skipBase = roundStockQty(alreadyReturnedBase + sessionPriorBase);

            const sliced = sliceReturnAllocationsFromSaleItem(sItem, baseQty, skipBase);

            const totalItemRequestInThisTx = requestedBaseByItem.get(sItem.id) || baseQty;
            const remainingMonetary = Math.max(
              0,
              Math.round(
                (sItem.lineTotal || 0) -
                  (sItem.returnedAmount || 0) -
                  (itemProcessedAmount.get(sItem.id) || 0)
              )
            );
            const itemUnreturnedAfterThisLine = roundStockQty(
              originalItemBase - alreadyReturnedBase - sessionPriorBase - baseQty
            );
            const isFinalExhaustingLine =
              itemUnreturnedAfterThisLine <= 0 &&
              roundStockQty(sessionPriorBase + baseQty) >= totalItemRequestInThisTx;

            const perBaseSalePrice = originalItemBase > 0 ? (sItem.lineTotal || 0) / originalItemBase : 0;
            const computedLineTotal = isFinalExhaustingLine
              ? remainingMonetary
              : Math.min(remainingMonetary, Math.max(0, Math.round(baseQty * perBaseSalePrice)));

            itemProcessedBase.set(sItem.id, roundStockQty(sessionPriorBase + baseQty));
            itemProcessedAmount.set(
              sItem.id,
              Math.round((itemProcessedAmount.get(sItem.id) || 0) + computedLineTotal)
            );

            totalReturnAmount += computedLineTotal;
            totalBaseQuantity = roundStockQty(totalBaseQuantity + baseQty);

            if (line.condition === 'saleable') {
              itemProcessedSaleableBase.set(
                sItem.id,
                roundStockQty((itemProcessedSaleableBase.get(sItem.id) || 0) + baseQty)
              );
              saleableBaseQuantity = roundStockQty(saleableBaseQuantity + baseQty);
              totalCostRestored = roundMoney(totalCostRestored + sliced.totalCost);

              const allocExpiryByBatch = new Map<string, string>();
              if (Array.isArray(sItem.batchAllocations)) {
                for (const rawAlloc of sItem.batchAllocations) {
                  const exp = clip((rawAlloc as { expiryDate?: string })?.expiryDate, 20);
                  if (rawAlloc?.batchId && exp && !allocExpiryByBatch.has(rawAlloc.batchId)) {
                    allocExpiryByBatch.set(rawAlloc.batchId, exp);
                  }
                }
              }
              const productRequiresExpiry =
                Boolean(clip(product.expiryDate, 20)) ||
                Boolean((product as { trackExpiry?: boolean }).trackExpiry);

              for (const slice of sliced.restoredAllocations) {
                const sliceExpiry = allocExpiryByBatch.get(slice.batchId) || '';
                const existing = batchRestoreAccum.get(slice.batchId);
                if (existing) {
                  const prevQty = existing.totalBaseQty;
                  const nextQty = roundStockQty(prevQty + slice.consumedBaseQty);
                  existing.unitCostInBase =
                    nextQty > 0
                      ? roundMoney(
                          (prevQty * existing.unitCostInBase +
                            slice.consumedBaseQty * slice.unitCostInBase) /
                            nextQty
                        )
                      : existing.unitCostInBase;
                  existing.totalBaseQty = nextQty;
                  if (!existing.expiryDate && sliceExpiry) {
                    existing.expiryDate = sliceExpiry;
                  }
                  if (productRequiresExpiry) {
                    existing.requiresExpiry = true;
                  }
                } else {
                  batchRestoreAccum.set(slice.batchId, {
                    batchId: slice.batchId,
                    productId: product.id,
                    productName: clip(product.name, 180),
                    totalBaseQty: slice.consumedBaseQty,
                    unitCostInBase: slice.unitCostInBase,
                    expiryDate: sliceExpiry,
                    requiresExpiry: productRequiresExpiry,
                  });
                }
              }

              const prevStock = runningSaleableStock.get(product.id) || 0;
              const nextStock = roundStockQty(prevStock + baseQty);
              runningSaleableStock.set(product.id, nextStock);
              saleableProductAdded.set(
                product.id,
                roundStockQty((saleableProductAdded.get(product.id) || 0) + baseQty)
              );
              affectedSaleableProductIds.add(product.id);

              pendingMovements.push({
                productId: product.id,
                productName: clip(product.name, 180),
                movementType: 'sale_return',
                quantityChange: baseQty,
                previousStock: prevStock,
                newStock: nextStock,
                unitName: unitLabel,
                unitQuantity: unitQty,
                conversionFactor: conv,
                baseQuantity: baseQty,
                unitCost: sliced.weightedBaseUnitCost,
                totalCost: sliced.totalCost,
                notes: clip(
                  `Sales Return ${returnNumber} on ${liveSale.saleNumber} (${unitQty} ${unitLabel} · Saleable): ${line.reason}`,
                  500
                ),
              });
            } else {
              // Damaged return: track damagedStock and loss movement WITHOUT restoring saleable stock or inventoryBatches
              itemProcessedDamagedBase.set(
                sItem.id,
                roundStockQty((itemProcessedDamagedBase.get(sItem.id) || 0) + baseQty)
              );
              damagedBaseQuantity = roundStockQty(damagedBaseQuantity + baseQty);
              totalDamagedCost = roundMoney(totalDamagedCost + sliced.totalCost);

              const curSaleableStock = runningSaleableStock.get(product.id) || 0;
              const prevDamaged = runningDamagedStock.get(product.id) || 0;
              runningDamagedStock.set(product.id, roundStockQty(prevDamaged + baseQty));
              damagedProductAdded.set(
                product.id,
                roundStockQty((damagedProductAdded.get(product.id) || 0) + baseQty)
              );

              pendingMovements.push({
                productId: product.id,
                productName: clip(product.name, 180),
                movementType: 'sale_return_damaged',
                quantityChange: 0,
                previousStock: curSaleableStock,
                newStock: curSaleableStock,
                unitName: unitLabel,
                unitQuantity: unitQty,
                conversionFactor: conv,
                baseQuantity: baseQty,
                unitCost: sliced.weightedBaseUnitCost,
                totalCost: sliced.totalCost,
                notes: clip(
                  `Damaged Sales Return ${returnNumber} on ${liveSale.saleNumber} (${unitQty} ${unitLabel} · Not Restocked): ${line.reason}`,
                  500
                ),
              });
            }

            const salePricePerSelectedUnit =
              unitQty > 0 ? roundMoney(computedLineTotal / unitQty) : roundMoney(sItem.salePricePerUnit || 0);

            returnItems.push({
              saleItemId: sItem.id,
              productId: product.id,
              productName: clip(product.name, 180),
              unitName: unitLabel,
              unitQuantity: unitQty,
              conversionFactor: conv,
              baseQuantity: baseQty,
              salePricePerSelectedUnit,
              unitCostInBase: sliced.weightedBaseUnitCost,
              lineTotal: computedLineTotal,
              lineCost: sliced.totalCost,
              restockedBaseQty: line.condition === 'saleable' ? baseQty : 0,
              damagedBaseQty: line.condition === 'damaged' ? baseQty : 0,
              condition: line.condition,
              reason: clip(line.reason, 200),
              batchAllocations: sliced.restoredAllocations.slice(0, 50),
            });
          }

          if (totalReturnAmount <= 0) {
            throw new Error('Total return amount must be greater than PKR 0.');
          }

          const dueReductionAmount = Math.round(Math.max(0, Number(input.dueReductionAmount) || 0));
          const cashRefundAmount = Math.round(Math.max(0, Number(input.cashRefundAmount) || 0));
          const customerCreditAmount = Math.round(
            Math.max(0, Number(input.customerCreditAmount) || 0)
          );

          if (dueReductionAmount + cashRefundAmount + customerCreditAmount !== totalReturnAmount) {
            throw new Error(
              `Return settlement (${dueReductionAmount + cashRefundAmount + customerCreditAmount}) must equal total return amount (PKR ${totalReturnAmount}).`
            );
          }

          const liveTotal = roundMoneyUp(Math.max(0, liveSale.totalAmount || 0));
          const livePaid =
            liveSale.amountPaid !== undefined
              ? roundMoneyUp(Math.max(0, liveSale.amountPaid))
              : liveTotal;
          const liveCreditApplied = roundMoneyUp(Math.max(0, liveSale.creditApplied || 0));
          const livePrevDueReduced = roundMoneyUp(Math.max(0, liveSale.returnedDueReduced || 0));
          const liveDue =
            liveSale.balanceDue !== undefined
              ? roundMoneyUp(Math.max(0, liveSale.balanceDue))
              : roundMoneyUp(Math.max(0, liveTotal - livePaid - liveCreditApplied - livePrevDueReduced));

          const prevCashRefunded = roundMoneyUp(Math.max(0, liveSale.cashRefunded || 0));
          const prevCreditIssued = roundMoneyUp(Math.max(0, liveSale.creditIssued || 0));
          const maxCashRefundable = Math.max(
            0,
            Math.min(
              livePaid - prevCashRefunded,
              livePaid + liveCreditApplied - prevCashRefunded - prevCreditIssued
            )
          );
          const maxTotalRefundable = Math.max(0, livePaid + liveCreditApplied - prevCashRefunded - prevCreditIssued);

          const requiredDueReductionFirst = Math.min(totalReturnAmount, liveDue);
          if (dueReductionAmount < requiredDueReductionFirst) {
            throw new Error(
              `Unpaid invoice balance (PKR ${liveDue}) must be reduced first by at least PKR ${requiredDueReductionFirst} before issuing cash refund or store credit.`
            );
          }
          if (dueReductionAmount > liveDue) {
            throw new Error(
              `Due reduction (PKR ${dueReductionAmount}) cannot exceed remaining invoice balance (PKR ${liveDue}).`
            );
          }
          if (cashRefundAmount > maxCashRefundable) {
            throw new Error(
              `Cash refund (PKR ${cashRefundAmount}) cannot exceed actual cash paid minus prior refunds (PKR ${maxCashRefundable}).`
            );
          }
          if (cashRefundAmount + customerCreditAmount > maxTotalRefundable) {
            throw new Error(
              `Cash refund + store credit (PKR ${cashRefundAmount + customerCreditAmount}) cannot exceed net refundable amount including store credit applied (PKR ${maxTotalRefundable}).`
            );
          }
          if (customerCreditAmount > 0 && !customer) {
            throw new Error('Store credit can only be issued for sales linked to a customer.');
          }

          let refundMethod: SaleReturnRefundMethod = 'mixed';
          if (dueReductionAmount === totalReturnAmount) {
            refundMethod = 'due_reduction';
          } else if (cashRefundAmount === totalReturnAmount) {
            refundMethod = 'cash_refund';
          } else if (customerCreditAmount === totalReturnAmount) {
            refundMethod = 'customer_credit';
          }

          const plannedWrites =
            batchRestoreAccum.size +
            itemProcessedBase.size +
            new Set([...saleableProductAdded.keys(), ...damagedProductAdded.keys()]).size +
            pendingMovements.length +
            (customer ? 1 : 0) +
            (customerCreditAmount > 0 ? 1 : 0) +
            3;
          if (plannedWrites > 500) {
            throw new Error(
              `This return requires ${plannedWrites} database writes, exceeding Firestore's 500-write atomic limit. Please split the return.`
            );
          }

          const replacementExpiryByBatchId = new Map<string, string>();
          for (const rest of batchRestoreAccum.values()) {
            const batch = batchMap.get(rest.batchId);
            if (!batch || batch.status === 'cancelled') {
              const recoveredExpiry = clip(batch?.expiryDate, 20) || clip(rest.expiryDate, 20);
              if (rest.requiresExpiry && !recoveredExpiry) {
                throw new Error(
                  `Cannot return saleable stock for expiry-tracked product "${rest.productName}" because original batch "${rest.batchId}" has no recoverable expiry date.`
                );
              }
              replacementExpiryByBatchId.set(rest.batchId, recoveredExpiry);
            }
          }

          let customerCreditRefId = '';
          if (customerCreditAmount > 0 && customer) {
            const creditRef = doc(shopCol(uid, 'customerCredits'));
            const creditNumber = generateTxnNumber('CC');
            customerCreditRefId = creditRef.id;
            createdCreditId = creditRef.id;
            tx.set(creditRef, {
              ownerUid: uid,
              creditNumber,
              creditDate: input.returnDate,
              customerId: customer.id,
              customerName: clip(customer.name, 150),
              sourceReturnId: returnRef.id,
              sourceReturnNumber: returnNumber,
              sourceSaleId: liveSale.id,
              sourceSaleNumber: liveSale.saleNumber,
              originalAmount: customerCreditAmount,
              remainingAmount: customerCreditAmount,
              usedAmount: 0,
              status: 'available',
              appliedSaleIds: [],
              appliedPaymentIds: [],
              notes: clip(
                input.notes || `Credit issued from sales return ${returnNumber} (${liveSale.saleNumber})`,
                500
              ),
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }

          // Restore saleable inventory batches (or create new active restock batch if original batch missing/cancelled)
          for (const rest of batchRestoreAccum.values()) {
            const batch = batchMap.get(rest.batchId);
            if (!batch || batch.status === 'cancelled') {
              const newBatchRef = doc(shopCol(uid, 'inventoryBatches'));
              tx.set(newBatchRef, {
                ownerUid: uid,
                productId: rest.productId,
                productName: rest.productName,
                purchaseId: liveSale.id,
                purchaseNumber: clip(`RET-${liveSale.saleNumber}`, 40),
                purchaseDate: input.returnDate,
                supplierId: '',
                supplierName: '',
                initialBaseQty: rest.totalBaseQty,
                remainingBaseQty: rest.totalBaseQty,
                unitCostInBase: rest.unitCostInBase,
                expiryDate: replacementExpiryByBatchId.get(rest.batchId) || '',
                status: 'active',
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              });
            } else {
              const nextRem = roundStockQty(
                Math.min(batch.initialBaseQty, Math.max(0, batch.remainingBaseQty) + rest.totalBaseQty)
              );
              tx.update(shopDoc(uid, 'inventoryBatches', rest.batchId), {
                remainingBaseQty: nextRem,
                status: nextRem > 0 ? 'active' : 'exhausted',
                updatedAt: serverTimestamp(),
              });
            }
          }

          // Update returned counters on saleItems
          for (const [itemId, addedBase] of itemProcessedBase.entries()) {
            const sItem = itemMap.get(itemId)!;
            const addedSaleable = itemProcessedSaleableBase.get(itemId) || 0;
            const addedDamaged = itemProcessedDamagedBase.get(itemId) || 0;
            const addedAmt = itemProcessedAmount.get(itemId) || 0;
            tx.update(shopDoc(uid, 'saleItems', itemId), {
              returnedBaseQty: roundStockQty((sItem.returnedBaseQty || 0) + addedBase),
              returnedSaleableBaseQty: roundStockQty(
                (sItem.returnedSaleableBaseQty || 0) + addedSaleable
              ),
              returnedDamagedBaseQty: roundStockQty(
                (sItem.returnedDamagedBaseQty || 0) + addedDamaged
              ),
              returnedAmount: Math.round((sItem.returnedAmount || 0) + addedAmt),
              updatedAt: serverTimestamp(),
            });
          }

          // Update products (currentStock and/or damagedStock)
          const touchedPids = new Set([
            ...saleableProductAdded.keys(),
            ...damagedProductAdded.keys(),
          ]);
          for (const pid of touchedPids) {
            const prod = productMap.get(pid)!;
            const upd: Record<string, unknown> = {
              isActive: prod.isActive !== false,
              updatedAt: serverTimestamp(),
            };
            if ((saleableProductAdded.get(pid) || 0) > 0) {
              upd.currentStock = runningSaleableStock.get(pid)!;
            }
            if ((damagedProductAdded.get(pid) || 0) > 0) {
              upd.damagedStock = runningDamagedStock.get(pid)!;
            }
            tx.update(shopDoc(uid, 'products', pid), upd);
          }

          // Update sale return cumulative totals & payment balance
          const nextSaleDue = Math.max(0, liveDue - dueReductionAmount);
          const nextPaymentStatus: SalePaymentStatus = nextSaleDue === 0 ? 'paid' : 'unpaid';
          const returnedCostDelta = roundMoney(totalCostRestored + totalDamagedCost);
          const returnedProfitDelta = roundMoney(totalReturnAmount - returnedCostDelta);

          tx.update(saleRef, {
            balanceDue: nextSaleDue,
            paymentStatus: nextPaymentStatus,
            returnedAmount: Math.round((liveSale.returnedAmount || 0) + totalReturnAmount),
            returnedCost: roundMoney((liveSale.returnedCost || 0) + returnedCostDelta),
            returnedDamagedCost: roundMoney((liveSale.returnedDamagedCost || 0) + totalDamagedCost),
            returnedProfit: roundMoney((liveSale.returnedProfit || 0) + returnedProfitDelta),
            returnedQuantity: roundStockQty((liveSale.returnedQuantity || 0) + totalBaseQuantity),
            returnedDueReduced: Math.round((liveSale.returnedDueReduced || 0) + dueReductionAmount),
            cashRefunded: Math.round(prevCashRefunded + cashRefundAmount),
            creditIssued: Math.round(prevCreditIssued + customerCreditAmount),
            updatedAt: serverTimestamp(),
          });

          if (customer && customerRef) {
            tx.update(customerRef, {
              outstandingBalance: Math.max(
                0,
                roundMoneyUp((customer.outstandingBalance || 0) - dueReductionAmount)
              ),
              creditBalance: roundMoneyUp((customer.creditBalance || 0) + customerCreditAmount),
              totalReturned: roundMoneyUp((customer.totalReturned || 0) + totalReturnAmount),
              totalRefundedCash: roundMoneyUp(
                (customer.totalRefundedCash || 0) + cashRefundAmount
              ),
              totalCreditIssued: roundMoneyUp(
                (customer.totalCreditIssued || 0) + customerCreditAmount
              ),
              updatedAt: serverTimestamp(),
            });
          }

          const saleWhatsappNorm = normalizeCustomerWhatsapp(
            liveSale.customerWhatsappNormalized ||
              liveSale.customerWhatsapp ||
              customer?.phoneNormalized ||
              customer?.phone
          );

          tx.set(returnRef, {
            ownerUid: uid,
            returnNumber,
            returnDate: input.returnDate,
            saleId: liveSale.id,
            saleNumber: liveSale.saleNumber,
            saleDate: liveSale.saleDate,
            saleType: getEffectiveSaleType(liveSale.saleType),
            ...(customer
              ? { customerId: customer.id, customerName: clip(customer.name, 150) }
              : liveSale.customerName
              ? { customerName: clip(liveSale.customerName, 150) }
              : {}),
            ...(saleWhatsappNorm ? { customerWhatsapp: clip(saleWhatsappNorm, 32) } : {}),
            refundMethod,
            paymentMethod: input.paymentMethod,
            totalReturnAmount,
            dueReductionAmount,
            cashRefundAmount,
            customerCreditAmount,
            ...(customerCreditRefId ? { customerCreditId: customerCreditRefId } : {}),
            totalBaseQuantity,
            saleableBaseQuantity,
            damagedBaseQuantity,
            totalCostRestored,
            totalDamagedCost,
            itemCount: returnItems.length,
            items: returnItems,
            ...(cleanClientRequestId ? { clientRequestId: cleanClientRequestId } : {}),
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
              movementType: mov.movementType,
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
            action: 'SALES_RETURN',
            entityType: 'sales_return',
            entityId: returnRef.id,
            summary: clip(
              `Sales return ${returnNumber} on ${liveSale.saleNumber}${
                customer ? ` (${customer.name})` : ''
              }: PKR ${totalReturnAmount} (Due -${dueReductionAmount}, Cash ${cashRefundAmount}, Credit ${customerCreditAmount}, Saleable ${saleableBaseQuantity}, Damaged ${damagedBaseQuantity})`,
              400
            ),
            createdAt: serverTimestamp(),
          });

          resultSummary = {
            returnId: returnRef.id,
            returnNumber,
            ...(customerCreditRefId ? { customerCreditId: customerCreditRefId } : {}),
            totalReturnAmount,
            dueReductionAmount,
            cashRefundAmount,
            customerCreditAmount,
            saleableBaseQuantity,
            damagedBaseQuantity,
          };
        })
    );
  } catch (err) {
    if (
      err instanceof Error &&
      /not found|cannot return|cannot record|does not belong|remaining|exceed|equal|must be|reduced first|credit|cancelled|split the return|expiry/i.test(
        err.message
      )
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/salesReturns/${returnRef.id}`);
  }

  if (affectedSaleableProductIds.size > 0) {
    scheduleCatalogProjectionSync(uid, Array.from(affectedSaleableProductIds));
  }

  enqueueSheetsBackgroundTask({
    dedupeId: resultSummary.returnId,
    shopId: uid,
    entityType: 'sale',
    entityId: input.saleId,
    action: 'SALES_RETURN',
    summary: clip(
      `Sales return ${resultSummary.returnNumber} on ${saleNumberForLog}${
        customerNameForLog ? ` (${customerNameForLog})` : ''
      }`,
      180
    ),
    targetSheets: [
      'Sales',
      'Sales Details',
      'Products',
      'Inventory',
      'Stock Movements',
      'Daily Summary',
      'Monthly Summary',
      'Staff Performance',
      ...(customerIdForSheets ? (['Customers'] as const) : []),
    ],
    affectedDates: Array.from(new Set([saleDateForSheets, input.returnDate])),
  });

  return resultSummary;
}

/**
 * Applies available CustomerCredit balances (oldest-first) to an unpaid invoice (`saleId`).
 * Keeps cash/online `amountPaid` separate so revenue and cash receipts are never double-counted.
 */
export async function applyCustomerCreditToSale(
  uid: string,
  input: {
    customerId: string;
    saleId: string;
    amount?: number;
    creditIds?: string[];
  }
): Promise<{ appliedAmount: number; appliedCreditIds: string[] }> {
  const customerId = (input.customerId || '').trim();
  const saleId = (input.saleId || '').trim();
  if (!customerId || !saleId) {
    throw new Error('Customer and invoice references are required.');
  }

  let candidateCreditIds = Array.isArray(input.creditIds)
    ? Array.from(new Set(input.creditIds.filter(Boolean)))
    : [];

  if (candidateCreditIds.length === 0) {
    try {
      const snap = await getDocs(
        query(
          shopCol(uid, 'customerCredits'),
          where('ownerUid', '==', uid),
          where('customerId', '==', customerId),
          orderBy('createdAt', 'asc')
        )
      );
      candidateCreditIds = snap.docs
        .filter((d) => {
          const c = d.data() as CustomerCredit;
          return (c.status === 'available' || c.status === 'partial') && Number(c.remainingAmount || 0) > 0;
        })
        .slice(0, 25)
        .map((d) => d.id);
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `shops/${uid}/customerCredits`);
    }
  }

  if (candidateCreditIds.length === 0) {
    throw new Error('This customer has no available store credit to apply.');
  }

  let appliedAmount = 0;
  let appliedCreditIds: string[] = [];
  let saleDateForSheets = '';

  try {
    await runTransaction(db, async (tx) => {
      const custRef = shopDoc(uid, 'customers', customerId);
      const saleRef = shopDoc(uid, 'sales', saleId);
      const [custSnap, saleSnap, creditSnaps] = await Promise.all([
        tx.get(custRef),
        tx.get(saleRef),
        Promise.all(candidateCreditIds.map((cid) => tx.get(shopDoc(uid, 'customerCredits', cid)))),
      ]);

      if (!custSnap.exists()) throw new Error('Customer record not found.');
      if (!saleSnap.exists()) throw new Error('Invoice not found.');

      const customer = { id: custSnap.id, ...(custSnap.data() as Omit<Customer, 'id'>) };
      const sale = { id: saleSnap.id, ...(saleSnap.data() as Omit<Sale, 'id'>) };
      saleDateForSheets = sale.saleDate || '';
      if (sale.status === 'cancelled') {
        throw new Error('Cannot apply store credit to a cancelled invoice.');
      }
      if (sale.customerId !== customerId) {
        throw new Error('Invoice does not belong to the selected customer.');
      }

      const liveTotal = roundMoneyUp(Math.max(0, sale.totalAmount || 0));
      const livePaid = sale.amountPaid !== undefined ? roundMoneyUp(Math.max(0, sale.amountPaid)) : liveTotal;
      const liveCreditApplied = roundMoneyUp(Math.max(0, sale.creditApplied || 0));
      const liveDueReduced = roundMoneyUp(Math.max(0, sale.returnedDueReduced || 0));
      const liveDue =
        sale.balanceDue !== undefined
          ? roundMoneyUp(Math.max(0, sale.balanceDue))
          : roundMoneyUp(Math.max(0, liveTotal - livePaid - liveCreditApplied - liveDueReduced));

      if (liveDue <= 0) {
        throw new Error(`Invoice ${sale.saleNumber} has no remaining balance.`);
      }

      const requestedCap =
        input.amount !== undefined && Number.isFinite(Number(input.amount))
          ? Math.max(0, Math.round(Number(input.amount)))
          : liveDue;
      let targetToApply = Math.min(liveDue, requestedCap);
      if (targetToApply <= 0) {
        throw new Error('Credit amount to apply must be greater than zero.');
      }

      const liveCredits = creditSnaps
        .filter((s) => s.exists())
        .map((s) => ({ id: s.id, ...(s.data() as Omit<CustomerCredit, 'id'>) }))
        .filter(
          (c) =>
            c.customerId === customerId &&
            (c.status === 'available' || c.status === 'partial') &&
            Math.round(c.remainingAmount || 0) > 0
        );

      let totalAppliedNow = 0;
      const usedIdsNow: string[] = [];

      for (const credit of liveCredits) {
        if (targetToApply <= 0) break;
        const avail = Math.round(Math.max(0, credit.remainingAmount || 0));
        const take = Math.min(avail, targetToApply);
        if (take <= 0) continue;

        const nextRem = Math.max(0, avail - take);
        const nextUsed = Math.round((credit.usedAmount || 0) + take);
        const nextStatus: CustomerCredit['status'] = nextRem <= 0 ? 'exhausted' : 'partial';
        const prevSaleIds = Array.isArray(credit.appliedSaleIds) ? credit.appliedSaleIds : [];

        tx.update(shopDoc(uid, 'customerCredits', credit.id), {
          remainingAmount: nextRem,
          usedAmount: nextUsed,
          status: nextStatus,
          appliedSaleIds: prevSaleIds.includes(saleId)
            ? prevSaleIds
            : [...prevSaleIds.slice(-49), saleId],
          updatedAt: serverTimestamp(),
        });

        totalAppliedNow += take;
        targetToApply -= take;
        usedIdsNow.push(credit.id);
      }

      if (totalAppliedNow <= 0) {
        throw new Error('This customer has no available store credit to apply.');
      }

      const nextSaleDue = Math.max(0, liveDue - totalAppliedNow);
      const nextSaleStatus: SalePaymentStatus = nextSaleDue === 0 ? 'paid' : 'unpaid';
      const prevAppliedIds = Array.isArray(sale.appliedCustomerCreditIds)
        ? sale.appliedCustomerCreditIds
        : [];
      const mergedAppliedIds = Array.from(new Set([...prevAppliedIds, ...usedIdsNow])).slice(0, 50);

      tx.update(saleRef, {
        balanceDue: nextSaleDue,
        paymentStatus: nextSaleStatus,
        creditApplied: Math.round(liveCreditApplied + totalAppliedNow),
        appliedCustomerCreditIds: mergedAppliedIds,
        updatedAt: serverTimestamp(),
      });

      tx.update(custRef, {
        outstandingBalance: Math.max(
          0,
          roundMoneyUp((customer.outstandingBalance || 0) - totalAppliedNow)
        ),
        creditBalance: Math.max(0, roundMoneyUp((customer.creditBalance || 0) - totalAppliedNow)),
        totalCreditApplied: roundMoneyUp((customer.totalCreditApplied || 0) + totalAppliedNow),
        updatedAt: serverTimestamp(),
      });

      tx.set(doc(shopCol(uid, 'auditLogs')), {
        ownerUid: uid,
        action: 'APPLY_CUSTOMER_CREDIT',
        entityType: 'sale',
        entityId: saleId,
        summary: clip(
          `Applied PKR ${totalAppliedNow} store credit for ${customer.name} to ${sale.saleNumber}`,
          400
        ),
        createdAt: serverTimestamp(),
      });

      appliedAmount = totalAppliedNow;
      appliedCreditIds = usedIdsNow;
    });
  } catch (err) {
    if (
      err instanceof Error &&
      /not found|no available|cancelled|does not belong|no remaining|greater than zero/i.test(err.message)
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/sales/${saleId}`);
  }

  enqueueSheetsBackgroundTask({
    dedupeId: `${saleId}:credit:${Date.now()}`,
    shopId: uid,
    entityType: 'sale',
    entityId: saleId,
    action: 'APPLY_CUSTOMER_CREDIT',
    summary: `Applied PKR ${appliedAmount} customer credit`,
    targetSheets: ['Customers', 'Sales', 'Daily Summary', 'Monthly Summary'],
    ...(saleDateForSheets ? { affectedDates: [saleDateForSheets] } : {}),
  });

  return { appliedAmount, appliedCreditIds };
}
