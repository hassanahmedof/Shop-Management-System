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
  Supplier,
  SupplierCredit,
} from '../types/shop';
import {
  calcProfitMarginPct,
  getKarachiDateIso,
  roundMoney,
  roundMoneyUp,
} from '../utils/formatters';
import {
  getEffectiveBaseUnit,
  roundStockQty,
} from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import { notifyDiscordTransaction } from './discordNotificationService';
import {
  clip,
  generateTxnNumber,
  runTxWithLegacyProductActiveHeal,
  shopCol,
  shopDoc,
} from './shopBase';

// ------------------------------------------------------------------
// Purchases & Supplier Balances (Multi-Unit + FIFO Batch Creation)
// ------------------------------------------------------------------
export interface PurchaseLineDraft {
  productId: string;
  unitName?: string;
  conversionFactor?: number;
  expiryDate?: string;
  quantity: number;
  purchasePricePerUnit: number;
  salePricePerUnit?: number;
}

export async function createPurchase(
  uid: string,
  input: {
    purchaseDate: string;
    supplierId: string;
    paymentMethod: PaymentMethod;
    amountPaid: number;
    applyCreditIds?: string[];
    notes: string;
    items: PurchaseLineDraft[];
  }
): Promise<string> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test((input.purchaseDate || '').trim())) {
    throw new Error('Please select a valid purchase date.');
  }
  if (!input.supplierId) throw new Error('Please select a supplier.');
  if (!input.items.length) throw new Error('Please add at least one product.');

  interface MergedPurchaseLine {
    productId: string;
    unitName: string;
    conversionFactor: number;
    unitQuantity: number;
    baseQuantity: number;
    purchasePricePerUnit: number;
    salePricePerUnit?: number;
    expiryDate: string;
  }

  const merged = new Map<string, MergedPurchaseLine>();
  const involvedProductIds = new Set<string>();

  for (const row of input.items) {
    const unitQty = roundStockQty(Number(row.quantity) || 0);
    const conv = roundStockQty(Number(row.conversionFactor) || 1);
    const baseQty = roundStockQty(unitQty * conv);
    const parsedUnitCost = Number(row.purchasePricePerUnit);
    if (!Number.isFinite(parsedUnitCost) || parsedUnitCost <= 0) {
      throw new Error('Purchase price must be greater than zero.');
    }
    const unitCost = roundMoneyUp(parsedUnitCost);
    if (unitQty <= 0) throw new Error('Quantity purchased must be greater than zero.');
    if (conv <= 0) throw new Error('Unit conversion factor must be greater than zero.');
    if (baseQty <= 0) throw new Error('Converted base quantity must be greater than zero.');

    let nextUnitSell: number | undefined;
    if (row.salePricePerUnit !== undefined) {
      const rawSell = Number(row.salePricePerUnit);
      if (!Number.isFinite(rawSell) || roundMoneyUp(rawSell) < unitCost) {
        throw new Error('Sell price cannot be less than purchase cost.');
      }
      nextUnitSell = roundMoneyUp(rawSell);
    }

    const cleanUnit = clip(row.unitName || '', 40);
    const exp = clip(row.expiryDate || '', 20);
    if (exp && !/^\d{4}-\d{2}-\d{2}$/.test(exp)) {
      throw new Error('Expiry date must be a valid YYYY-MM-DD date.');
    }
    const key = `${row.productId}::${cleanUnit.toLowerCase() || '__base__'}::${conv}::${exp}::${unitCost}`;
    involvedProductIds.add(row.productId);

    const cur = merged.get(key);
    if (cur) {
      cur.unitQuantity = roundStockQty(cur.unitQuantity + unitQty);
      cur.baseQuantity = roundStockQty(cur.unitQuantity * cur.conversionFactor);
      cur.purchasePricePerUnit = unitCost;
      if (nextUnitSell !== undefined) {
        cur.salePricePerUnit = nextUnitSell;
      }
    } else {
      merged.set(key, {
        productId: row.productId,
        unitName: cleanUnit,
        conversionFactor: conv,
        unitQuantity: unitQty,
        baseQuantity: roundStockQty(unitQty * conv),
        purchasePricePerUnit: unitCost,
        ...(nextUnitSell !== undefined ? { salePricePerUnit: nextUnitSell } : {}),
        expiryDate: exp,
      });
    }
  }

  const purchaseRef = doc(shopCol(uid, 'purchases'));
  const purchaseNumber = generateTxnNumber('PO');

  const requestedCreditIds = Array.from(
    new Set((input.applyCreditIds || []).map((id) => id.trim()).filter(Boolean))
  );

  try {
    let discordPayload: Parameters<typeof notifyDiscordTransaction>[1] | null = null;
    let missingActiveProductIds: string[] = [];

    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          const supRef = shopDoc(uid, 'suppliers', input.supplierId);
          const involvedPids = Array.from(involvedProductIds);
          const [supSnap, prodSnaps, creditSnaps] = await Promise.all([
            tx.get(supRef),
            Promise.all(involvedPids.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(requestedCreditIds.map((cid) => tx.get(shopDoc(uid, 'supplierCredits', cid)))),
          ]);
          if (!supSnap.exists()) throw new Error('Selected supplier not found.');
          const supplier = { id: supSnap.id, ...(supSnap.data() as Omit<Supplier, 'id'>) };

          const productMap = new Map<string, Product>();
          for (let i = 0; i < involvedPids.length; i += 1) {
            const pSnap = prodSnaps[i];
            if (!pSnap.exists()) throw new Error('Selected product not found.');
            const rawProd = pSnap.data() as Omit<Product, 'id'>;
            if (rawProd.isActive === undefined) {
              missingActiveProductIds.push(involvedPids[i]);
            }
            productMap.set(involvedPids[i], { id: pSnap.id, ...rawProd });
          }

          const candidateCredits: SupplierCredit[] = [];
          for (let i = 0; i < requestedCreditIds.length; i += 1) {
            const cSnap = creditSnaps[i];
            if (!cSnap.exists()) {
              throw new Error('Selected supplier credit was not found.');
            }
            const credit = { id: cSnap.id, ...(cSnap.data() as Omit<SupplierCredit, 'id'>) };
            if (credit.ownerUid !== uid || credit.supplierId !== supplier.id) {
              throw new Error('Selected supplier credit does not belong to this supplier.');
            }
            if (credit.status === 'exhausted' || Math.round(credit.remainingAmount || 0) <= 0) {
              throw new Error(`Supplier credit ${credit.creditNumber} has no remaining balance.`);
            }
            if (Array.isArray(credit.appliedPurchaseIds) && credit.appliedPurchaseIds.includes(purchaseRef.id)) {
              throw new Error(`Supplier credit ${credit.creditNumber} is already applied to this purchase.`);
            }
            candidateCredits.push(credit);
          }

      let totalAmount = 0;
      let totalQuantity = 0;
      const discordItems: Array<{
        productName: string;
        quantity: number;
        unitPrice: number;
        lineTotal: number;
        unit: string;
      }> = [];

      const runningProductState = new Map<
        string,
        {
          currentStock: number;
          purchasePrice: number;
          salePrice: number;
          packagingUnits?: Product['packagingUnits'];
          salePriceUpdated?: boolean;
        }
      >();
      for (const [pid, prod] of productMap.entries()) {
        runningProductState.set(pid, {
          currentStock: roundStockQty(Math.max(0, prod.currentStock)),
          purchasePrice: Math.max(0, roundMoney(prod.purchasePrice)),
          salePrice: Math.max(0, roundMoneyUp(prod.salePrice)),
          packagingUnits: Array.isArray(prod.packagingUnits)
            ? prod.packagingUnits.map((pkg) => ({ ...pkg }))
            : undefined,
        });
      }

      for (const line of merged.values()) {
        const product = productMap.get(line.productId)!;
        const baseUnit = getEffectiveBaseUnit(product);
        const unitLabel = line.unitName || baseUnit;
        const lineTotal = roundMoneyUp(line.unitQuantity * line.purchasePricePerUnit);
        const unitCostInBase =
          line.baseQuantity > 0 ? roundMoney(lineTotal / line.baseQuantity) : 0;

        totalAmount = roundMoneyUp(totalAmount + lineTotal);
        totalQuantity = roundStockQty(totalQuantity + line.baseQuantity);

        discordItems.push({
          productName: clip(product.name, 180),
          quantity: line.unitQuantity,
          unitPrice: line.purchasePricePerUnit,
          lineTotal,
          unit:
            line.conversionFactor > 1
              ? clip(`${unitLabel} (${line.conversionFactor} ${baseUnit})`, 40)
              : clip(unitLabel, 40),
        });

        const state = runningProductState.get(line.productId)!;
        const oldStock = state.currentStock;
        const newStock = roundStockQty(oldStock + line.baseQuantity);
        const weightedBaseCost =
          newStock > 0
            ? roundMoney((oldStock * state.purchasePrice + lineTotal) / newStock)
            : unitCostInBase;
        state.currentStock = newStock;
        state.purchasePrice = weightedBaseCost;

        if (line.salePricePerUnit !== undefined) {
          const nextBaseSalePrice =
            line.conversionFactor > 1
              ? roundMoneyUp(line.salePricePerUnit / line.conversionFactor)
              : roundMoneyUp(line.salePricePerUnit);
          state.salePrice = Math.max(0, nextBaseSalePrice);
          state.salePriceUpdated = true;
          if (Array.isArray(state.packagingUnits) && state.packagingUnits.length > 0) {
            const targetUnitLower = unitLabel.toLowerCase();
            state.packagingUnits = state.packagingUnits.map((pkg) => {
              const pkgNameLower = (pkg.unitName || '').trim().toLowerCase();
              if (
                pkgNameLower === targetUnitLower ||
                (line.conversionFactor <= 1 && roundStockQty(pkg.conversionQty) === 1)
              ) {
                return {
                  ...pkg,
                  salePrice: roundMoneyUp(line.salePricePerUnit!),
                };
              }
              return pkg;
            });
          }
        }

        const itemRef = doc(shopCol(uid, 'purchaseItems'));
        tx.set(itemRef, {
          ownerUid: uid,
          purchaseId: purchaseRef.id,
          purchaseDate: input.purchaseDate,
          supplierId: supplier.id,
          productId: line.productId,
          productName: clip(product.name, 180),
          quantity: line.unitQuantity,
          unitName: clip(unitLabel, 40),
          unitQuantity: line.unitQuantity,
          conversionFactor: line.conversionFactor,
          baseQuantity: line.baseQuantity,
          expiryDate: clip(line.expiryDate, 20),
          purchasePricePerUnit: line.purchasePricePerUnit,
          lineTotal,
          status: 'completed',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        // Create dedicated FIFO Inventory Batch preserving exact cost & expiry of this lot
        const batchRef = doc(shopCol(uid, 'inventoryBatches'));
        tx.set(batchRef, {
          ownerUid: uid,
          productId: line.productId,
          productName: clip(product.name, 180),
          purchaseId: purchaseRef.id,
          purchaseNumber,
          purchaseDate: input.purchaseDate,
          supplierId: supplier.id,
          supplierName: clip(supplier.name, 150),
          initialBaseQty: line.baseQuantity,
          remainingBaseQty: line.baseQuantity,
          unitCostInBase,
          expiryDate: clip(line.expiryDate, 20),
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });

        const movRef = doc(shopCol(uid, 'stockMovements'));
        tx.set(movRef, {
          ownerUid: uid,
          productId: line.productId,
          productName: clip(product.name, 180),
          movementDate: input.purchaseDate,
          movementType: 'purchase',
          quantityChange: line.baseQuantity,
          previousStock: oldStock,
          newStock,
          unitName: clip(unitLabel, 40),
          unitQuantity: line.unitQuantity,
          conversionFactor: line.conversionFactor,
          baseQuantity: line.baseQuantity,
          referenceId: purchaseRef.id,
          notes: clip(
            `Purchase ${purchaseNumber} (${line.unitQuantity} ${unitLabel} = +${line.baseQuantity} ${baseUnit}) from ${supplier.name}`,
            500
          ),
          createdAt: serverTimestamp(),
        });
      }

      for (const [pid, state] of runningProductState.entries()) {
        const newMargin = Math.max(
          -1000,
          Math.min(100, calcProfitMarginPct(state.purchasePrice, state.salePrice))
        );
        const prodUpdate: Record<string, unknown> = {
          currentStock: state.currentStock,
          purchasePrice: state.purchasePrice,
          profitMarginPct: newMargin,
          updatedAt: serverTimestamp(),
        };
        if (state.salePriceUpdated) {
          prodUpdate.salePrice = state.salePrice;
          if (state.packagingUnits !== undefined) {
            prodUpdate.packagingUnits = state.packagingUnits;
          }
        }
        tx.update(shopDoc(uid, 'products', pid), prodUpdate);
      }

      let creditApplied = 0;
      const usedCreditIds: string[] = [];
      let remainingNeededForCredits = totalAmount;

      for (const credit of candidateCredits) {
        if (remainingNeededForCredits <= 0) break;
        const avail = Math.max(0, Math.round(credit.remainingAmount || 0));
        if (avail <= 0) continue;
        const applyAmt = Math.min(avail, remainingNeededForCredits);
        if (applyAmt <= 0) continue;

        const nextRemaining = Math.max(0, avail - applyAmt);
        const nextUsed = Math.round((credit.usedAmount || 0) + applyAmt);
        const nextStatus: SupplierCredit['status'] = nextRemaining <= 0 ? 'exhausted' : 'partial';
        const prevApplied = Array.isArray(credit.appliedPurchaseIds) ? credit.appliedPurchaseIds : [];

        tx.update(shopDoc(uid, 'supplierCredits', credit.id), {
          remainingAmount: nextRemaining,
          usedAmount: nextUsed,
          status: nextStatus,
          appliedPurchaseIds: [...prevApplied, purchaseRef.id],
          updatedAt: serverTimestamp(),
        });

        creditApplied += applyAmt;
        remainingNeededForCredits -= applyAmt;
        usedCreditIds.push(credit.id);
      }

      const remainingAfterCredit = Math.max(0, roundMoneyUp(totalAmount - creditApplied));
      const safeAmountPaidInput = Number.isFinite(Number(input.amountPaid))
        ? Number(input.amountPaid)
        : 0;
      const amountPaid = Math.min(remainingAfterCredit, Math.max(0, roundMoneyUp(safeAmountPaidInput)));
      const balanceDue = Math.max(0, roundMoneyUp(totalAmount - creditApplied - amountPaid));

      const purchaseNotesBase = clip(input.notes, 420);
      const purchaseNotes =
        creditApplied > 0
          ? clip(
              purchaseNotesBase
                ? `${purchaseNotesBase} | Credit applied: PKR ${creditApplied}`
                : `Credit applied: PKR ${creditApplied}`,
              500
            )
          : clip(input.notes, 500);

      tx.set(purchaseRef, {
        ownerUid: uid,
        purchaseNumber,
        purchaseDate: input.purchaseDate,
        supplierId: supplier.id,
        supplierName: clip(supplier.name, 150),
        totalAmount,
        amountPaid,
        balanceDue,
        ...(creditApplied > 0 ? { creditApplied, appliedCreditIds: usedCreditIds } : {}),
        paymentMethod: input.paymentMethod,
        totalQuantity,
        itemCount: merged.size,
        notes: purchaseNotes,
        status: 'completed',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      const supUpdate: Record<string, unknown> = {
        totalPurchased: roundMoney((supplier.totalPurchased || 0) + totalAmount),
        totalPaid: roundMoney((supplier.totalPaid || 0) + amountPaid),
        outstandingBalance: roundMoney((supplier.outstandingBalance || 0) + balanceDue),
        updatedAt: serverTimestamp(),
      };
      if (creditApplied > 0) {
        supUpdate.creditBalance = Math.max(0, roundMoney((supplier.creditBalance || 0) - creditApplied));
        supUpdate.totalCreditApplied = roundMoney((supplier.totalCreditApplied || 0) + creditApplied);
      }
      tx.update(supRef, supUpdate);

      const logRef = doc(shopCol(uid, 'auditLogs'));
      tx.set(logRef, {
        ownerUid: uid,
        action: 'CREATE_PURCHASE',
        entityType: 'purchase',
        entityId: purchaseRef.id,
        summary: clip(
          creditApplied > 0
            ? `Recorded purchase ${purchaseNumber} from ${supplier.name}: PKR ${totalAmount} (Credit: PKR ${creditApplied}, Paid: PKR ${amountPaid}, Due: PKR ${balanceDue})`
            : `Recorded purchase ${purchaseNumber} from ${supplier.name}: PKR ${totalAmount} (Paid: PKR ${amountPaid}, Due: PKR ${balanceDue})`,
          400
        ),
        createdAt: serverTimestamp(),
      });

          discordPayload = {
            type: 'purchase',
            dedupeId: purchaseRef.id,
            purchaseId: purchaseNumber,
            purchaseDate: input.purchaseDate,
            supplierName: clip(supplier.name, 150),
            paymentMethod: input.paymentMethod,
            items: discordItems,
            totalAmount,
            amountPaid,
            balanceDue,
            notes: purchaseNotes,
          };
        })
    );

    if (discordPayload) {
      void notifyDiscordTransaction(uid, discordPayload);
    }

    enqueueSheetsBackgroundTask({
      dedupeId: purchaseRef.id,
      shopId: uid,
      entityType: 'purchase',
      entityId: purchaseRef.id,
      action: 'CREATE_PURCHASE',
      summary: `Purchase ${purchaseNumber}`,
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
      affectedDates: [input.purchaseDate],
    });

    scheduleCatalogProjectionSync(uid, Array.from(involvedProductIds));

    return purchaseRef.id;
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('Selected') ||
        err.message.includes('Please') ||
        err.message.includes('Supplier credit'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/purchases/${purchaseRef.id}`);
  }
}

export async function settlePurchaseBalance(
  uid: string,
  purchase: Purchase,
  paymentAmount: number,
  paymentMethod: PaymentMethod,
  options?: { applyCreditIds?: string[] }
): Promise<void> {
  if (purchase.status === 'cancelled') throw new Error('Cannot pay a cancelled purchase.');
  const rawPay = Number(paymentAmount);
  const requestedCreditIds = Array.from(
    new Set((options?.applyCreditIds || []).map((id) => id.trim()).filter(Boolean))
  );
  if (!Number.isFinite(rawPay) || rawPay < 0) {
    throw new Error('Payment amount cannot be negative.');
  }
  const cashPay = roundMoneyUp(rawPay);
  if (cashPay <= 0 && requestedCreditIds.length === 0) {
    throw new Error('Payment amount or supplier credit must be greater than zero.');
  }

  let settledSummary = `Settled balance for ${purchase.purchaseNumber}`;
  let settledPurchaseDate = purchase.purchaseDate;

  try {
    await runTransaction(db, async (tx) => {
      const pRef = shopDoc(uid, 'purchases', purchase.id);
      const sRef = shopDoc(uid, 'suppliers', purchase.supplierId);
      const [pSnap, sSnap, creditSnaps] = await Promise.all([
        tx.get(pRef),
        tx.get(sRef),
        Promise.all(requestedCreditIds.map((cid) => tx.get(shopDoc(uid, 'supplierCredits', cid)))),
      ]);
      if (!pSnap.exists()) throw new Error('Purchase not found.');

      const curP = pSnap.data() as Purchase;
      if (curP.status === 'cancelled') {
        throw new Error('Cannot pay a cancelled purchase.');
      }

      const rawCurrentDue = roundMoney(
        curP.balanceDue ?? Math.max(0, (curP.totalAmount || 0) - (curP.amountPaid || 0))
      );
      const currentDue = roundMoneyUp(rawCurrentDue);
      if (currentDue <= 0) {
        throw new Error('Purchase balance is already fully paid.');
      }

      const candidateCredits: SupplierCredit[] = [];
      for (let i = 0; i < requestedCreditIds.length; i += 1) {
        const cSnap = creditSnaps[i];
        if (!cSnap.exists()) {
          throw new Error('Selected supplier credit was not found.');
        }
        const credit = { id: cSnap.id, ...(cSnap.data() as Omit<SupplierCredit, 'id'>) };
        if (credit.ownerUid !== uid || credit.supplierId !== curP.supplierId) {
          throw new Error('Selected supplier credit does not belong to this supplier.');
        }
        if (credit.status === 'exhausted' || Math.round(credit.remainingAmount || 0) <= 0) {
          throw new Error(`Supplier credit ${credit.creditNumber} has no remaining balance.`);
        }
        if (Array.isArray(credit.appliedPurchaseIds) && credit.appliedPurchaseIds.includes(purchase.id)) {
          throw new Error(`Supplier credit ${credit.creditNumber} is already applied to this purchase.`);
        }
        candidateCredits.push(credit);
      }

      if (cashPay > currentDue) {
        throw new Error(
          `Payment amount (PKR ${cashPay}) cannot exceed remaining balance due (PKR ${currentDue}).`
        );
      }

      // Apply credits up to remaining balance after cashPay
      let creditAppliedNow = 0;
      const usedCreditIdsNow: string[] = [];
      const maxCreditsToApply = Math.max(0, currentDue - cashPay);
      let remainingForCredits = maxCreditsToApply;

      for (const credit of candidateCredits) {
        if (remainingForCredits <= 0) break;
        const avail = Math.max(0, Math.round(credit.remainingAmount || 0));
        if (avail <= 0) continue;
        const applyAmt = Math.min(avail, remainingForCredits);
        if (applyAmt <= 0) continue;

        const nextRemaining = Math.max(0, avail - applyAmt);
        const nextUsed = Math.round((credit.usedAmount || 0) + applyAmt);
        const nextStatus: SupplierCredit['status'] = nextRemaining <= 0 ? 'exhausted' : 'partial';
        const prevApplied = Array.isArray(credit.appliedPurchaseIds) ? credit.appliedPurchaseIds : [];

        tx.update(shopDoc(uid, 'supplierCredits', credit.id), {
          remainingAmount: nextRemaining,
          usedAmount: nextUsed,
          status: nextStatus,
          appliedPurchaseIds: [...prevApplied, purchase.id],
          updatedAt: serverTimestamp(),
        });

        creditAppliedNow += applyAmt;
        remainingForCredits -= applyAmt;
        usedCreditIdsNow.push(credit.id);
      }

      const totalSettled = roundMoneyUp(cashPay + creditAppliedNow);
      if (totalSettled <= 0) {
        throw new Error('Payment amount or supplier credit must be greater than zero.');
      }
      if (totalSettled > currentDue) {
        throw new Error(
          `Payment + credit applied (PKR ${totalSettled}) cannot exceed remaining balance due (PKR ${currentDue}).`
        );
      }

      const newPaid = roundMoneyUp((curP.amountPaid || 0) + cashPay);
      const newDue = Math.max(0, roundMoneyUp(currentDue - totalSettled));
      const newCreditAppliedTotal = Math.round((curP.creditApplied || 0) + creditAppliedNow);
      const mergedAppliedCreditIds = Array.from(
        new Set([...(curP.appliedCreditIds || []), ...usedCreditIdsNow])
      );
      const purchaseNum = curP.purchaseNumber || purchase.purchaseNumber;
      const supplierName = curP.supplierName || purchase.supplierName;
      settledPurchaseDate = curP.purchaseDate || purchase.purchaseDate;
      settledSummary = `Settled balance for ${purchaseNum}`;

      const noteSegments: string[] = [];
      if (creditAppliedNow > 0) noteSegments.push(`Credit PKR ${creditAppliedNow}`);
      if (cashPay > 0) noteSegments.push(`Paid PKR ${cashPay} (${paymentMethod})`);
      const noteText = noteSegments.join(' + ');

      const purchaseUpdate: Record<string, unknown> = {
        amountPaid: newPaid,
        balanceDue: newDue,
        paymentMethod,
        notes: clip(curP.notes ? `${curP.notes} | ${noteText}` : noteText, 500),
        updatedAt: serverTimestamp(),
      };
      if (newCreditAppliedTotal > 0) {
        purchaseUpdate.creditApplied = newCreditAppliedTotal;
        purchaseUpdate.appliedCreditIds = mergedAppliedCreditIds;
      }

      tx.update(pRef, purchaseUpdate);

      if (sSnap.exists()) {
        const sup = sSnap.data() as Supplier;
        const supUpdate: Record<string, unknown> = {
          totalPaid: roundMoney((sup.totalPaid || 0) + cashPay),
          outstandingBalance: Math.max(0, roundMoney((sup.outstandingBalance || 0) - totalSettled)),
          updatedAt: serverTimestamp(),
        };
        if (creditAppliedNow > 0) {
          supUpdate.creditBalance = Math.max(0, roundMoney((sup.creditBalance || 0) - creditAppliedNow));
          supUpdate.totalCreditApplied = roundMoney((sup.totalCreditApplied || 0) + creditAppliedNow);
        }
        tx.update(sRef, supUpdate);
      }

      const logRef = doc(shopCol(uid, 'auditLogs'));
      tx.set(logRef, {
        ownerUid: uid,
        action: 'SETTLE_SUPPLIER_BALANCE',
        entityType: 'purchase',
        entityId: purchase.id,
        summary: clip(`${noteText} toward ${purchaseNum} (${supplierName})`, 400),
        createdAt: serverTimestamp(),
      });
    });

    enqueueSheetsBackgroundTask({
      dedupeId: `${purchase.id}:settle:${Date.now()}`,
      shopId: uid,
      entityType: 'purchase',
      entityId: purchase.id,
      action: 'SETTLE_SUPPLIER_BALANCE',
      summary: settledSummary,
      targetSheets: ['Purchases', 'Suppliers', 'Daily Summary', 'Monthly Summary'],
      affectedDates: settledPurchaseDate ? [settledPurchaseDate] : undefined,
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('Payment') ||
        err.message.includes('cancelled') ||
        err.message.includes('already fully paid') ||
        err.message.includes('Supplier credit') ||
        err.message.includes('Selected supplier') ||
        err.message.includes('Purchase not found'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/purchases/${purchase.id}`);
  }
}

export async function cancelPurchase(
  uid: string,
  purchase: Purchase,
  reason = 'Cancelled by owner',
  options?: {
    preloadedItems?: PurchaseItem[];
    knownPurchaseBatches?: InventoryBatch[];
  }
): Promise<void> {
  if (purchase.status === 'cancelled') return;

  const stopPreQuery = startPerfTimer();
  let preQueries = 0;
  let preDocsRead = 0;
  let items: PurchaseItem[] = [];
  let linkedBatchIds: string[] = [];

  try {
    const preloadedItems = options?.preloadedItems;
    const hasCompletePreloadedItems = Boolean(
      preloadedItems &&
        preloadedItems.length > 0 &&
        purchase.itemCount > 0 &&
        preloadedItems.length >= purchase.itemCount &&
        preloadedItems.every((i) => i.purchaseId === purchase.id)
    );

    if (hasCompletePreloadedItems && preloadedItems) {
      items = preloadedItems;
    } else {
      const itemsQuery = query(
        shopCol(uid, 'purchaseItems'),
        where('ownerUid', '==', uid),
        where('purchaseId', '==', purchase.id)
      );
      preQueries += 1;
      const itemsSnap = await getDocs(itemsQuery);
      preDocsRead += itemsSnap.docs.length;
      items = itemsSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<PurchaseItem, 'id'>) }));
    }

    const activeItems = items.filter((item) => item.status !== 'cancelled');
    const neededBatchesPerProduct = new Map<string, number>();
    for (const item of activeItems) {
      neededBatchesPerProduct.set(
        item.productId,
        (neededBatchesPerProduct.get(item.productId) || 0) + 1
      );
    }

    const batchIdSet = new Set<string>();
    const matchedPerProduct = new Map<string, number>();
    for (const b of options?.knownPurchaseBatches || []) {
      if (b.purchaseId === purchase.id && b.status !== 'cancelled') {
        if (!batchIdSet.has(b.id)) {
          batchIdSet.add(b.id);
          matchedPerProduct.set(b.productId, (matchedPerProduct.get(b.productId) || 0) + 1);
        }
      }
    }

    const missingPids: string[] = [];
    for (const [pid, neededCount] of neededBatchesPerProduct.entries()) {
      if ((matchedPerProduct.get(pid) || 0) < neededCount) {
        missingPids.push(pid);
      }
    }

    if (missingPids.length > 0) {
      const FIRESTORE_IN_CHUNK_SIZE = 30;
      const pidChunks: string[][] = [];
      for (let i = 0; i < missingPids.length; i += FIRESTORE_IN_CHUNK_SIZE) {
        pidChunks.push(missingPids.slice(i, i + FIRESTORE_IN_CHUNK_SIZE));
      }

      preQueries += pidChunks.length * 2;
      const batchSnaps = await Promise.all(
        pidChunks.flatMap((chunk) => [
          getDocs(
            query(
              shopCol(uid, 'inventoryBatches'),
              where('ownerUid', '==', uid),
              where('productId', 'in', chunk),
              where('status', '==', 'active')
            )
          ),
          getDocs(
            query(
              shopCol(uid, 'inventoryBatches'),
              where('ownerUid', '==', uid),
              where('productId', 'in', chunk),
              where('status', '==', 'exhausted')
            )
          ),
        ])
      );
      for (const bSnap of batchSnaps) {
        preDocsRead += bSnap.docs.length;
        for (const d of bSnap.docs) {
          if ((d.data() as InventoryBatch).purchaseId === purchase.id) {
            batchIdSet.add(d.id);
          }
        }
      }
    }
    linkedBatchIds = Array.from(batchIdSet);
    recordPerfMetric(
      'firebase_tx',
      'cancel_purchase_pre_queries',
      stopPreQuery(),
      {
        products: neededBatchesPerProduct.size,
        missingProducts: missingPids.length,
        batchesLinked: linkedBatchIds.length,
      },
      { queries: preQueries, docsRead: preDocsRead }
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/purchaseItems`);
  }

  const todayIso = getKarachiDateIso();

  try {
    let cancelledPurchaseNumber = purchase.purchaseNumber;
    let missingActiveProductIds: string[] = [];

    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          const pRef = shopDoc(uid, 'purchases', purchase.id);
          const supRef = shopDoc(uid, 'suppliers', purchase.supplierId);
          const uniqueProdIds = Array.from(new Set(items.map((item) => item.productId)));

          const [pSnap, supSnap, prodSnaps, batchSnaps] = await Promise.all([
            tx.get(pRef),
            tx.get(supRef),
            Promise.all(uniqueProdIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(linkedBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);
          if (!pSnap.exists()) {
            throw new Error('Purchase not found.');
          }
          const curP = pSnap.data() as Purchase;
          if (curP.status === 'cancelled') {
            throw new Error('Purchase is already cancelled.');
          }
          if ((curP.creditApplied || 0) > 0 || (curP.returnedAmount || 0) > 0) {
            throw new Error(
              'Cannot cancel purchase: this purchase already has supplier returns or supplier credits applied.'
            );
          }
          const purchaseNumber = curP.purchaseNumber || purchase.purchaseNumber;
          cancelledPurchaseNumber = purchaseNumber;

          const prodMap = new Map<string, Product>();
          for (let i = 0; i < uniqueProdIds.length; i += 1) {
            const prodSnap = prodSnaps[i];
            if (prodSnap.exists()) {
              const rawProd = prodSnap.data() as Omit<Product, 'id'>;
              if (rawProd.isActive === undefined) {
                missingActiveProductIds.push(uniqueProdIds[i]);
              }
              prodMap.set(uniqueProdIds[i], { id: prodSnap.id, ...rawProd });
            }
          }

          const batchDocs: InventoryBatch[] = [];
          for (const bSnap of batchSnaps) {
            if (bSnap.exists()) {
              const bData = { id: bSnap.id, ...(bSnap.data() as Omit<InventoryBatch, 'id'>) };
              if (bData.status !== 'cancelled') {
                if (roundStockQty(bData.remainingBaseQty) < roundStockQty(bData.initialBaseQty)) {
                  throw new Error(
                    `Cannot cancel purchase: some units from "${bData.productName}" (${purchaseNumber}) have already been sold or adjusted.`
                  );
                }
                batchDocs.push(bData);
              }
            }
          }

          const runningStock = new Map<string, number>();
          for (const [pid, prod] of prodMap.entries()) {
            runningStock.set(pid, roundStockQty(prod.currentStock));
          }

          for (const item of items) {
            if (item.status === 'cancelled') continue;
            const baseQty = roundStockQty(item.baseQuantity ?? item.quantity * (item.conversionFactor || 1));
            const cur = runningStock.get(item.productId);
            if (cur !== undefined) {
              if (cur < baseQty) {
                throw new Error(
                  `Cannot cancel purchase: "${item.productName}" only has ${cur} in stock (purchased ${baseQty}).`
                );
              }
              const next = roundStockQty(cur - baseQty);
              runningStock.set(item.productId, next);

              const movProductName =
                clip(item.productName || prodMap.get(item.productId)?.name || 'Product', 180) || 'Product';
              const movUnitQty = roundStockQty(Number(item.unitQuantity ?? item.quantity) || 0);
              const movConv = roundStockQty(Number(item.conversionFactor) || 1);
              const movRef = doc(shopCol(uid, 'stockMovements'));
              tx.set(movRef, {
                ownerUid: uid,
                productId: item.productId,
                productName: movProductName,
                movementDate: todayIso,
                movementType: 'purchase_cancel',
                quantityChange: -baseQty,
                previousStock: cur,
                newStock: next,
                unitName: clip(item.unitName || '', 40),
                ...(movUnitQty > 0 ? { unitQuantity: movUnitQty } : {}),
                ...(movConv > 0 ? { conversionFactor: movConv } : {}),
                ...(baseQty > 0 ? { baseQuantity: baseQty } : {}),
                referenceId: purchase.id,
                notes: clip(`Reversed from cancelled purchase ${purchaseNumber}`, 500),
                createdAt: serverTimestamp(),
              });
            }
            tx.update(shopDoc(uid, 'purchaseItems', item.id), {
              status: 'cancelled',
              updatedAt: serverTimestamp(),
            });
          }

          for (const batchDoc of batchDocs) {
            tx.update(shopDoc(uid, 'inventoryBatches', batchDoc.id), {
              remainingBaseQty: 0,
              status: 'cancelled',
              updatedAt: serverTimestamp(),
            });
          }

          for (const [pid, nextStock] of runningStock.entries()) {
            tx.update(shopDoc(uid, 'products', pid), {
              currentStock: nextStock,
              updatedAt: serverTimestamp(),
            });
          }

          if (supSnap.exists()) {
            const sup = supSnap.data() as Supplier;
            const revTotal = roundMoney(curP.totalAmount || 0);
            const revPaid = roundMoney(curP.amountPaid || 0);
            const revDue = roundMoney(curP.balanceDue ?? Math.max(0, revTotal - revPaid));
            tx.update(supRef, {
              totalPurchased: Math.max(0, roundMoney((sup.totalPurchased || 0) - revTotal)),
              totalPaid: Math.max(0, roundMoney((sup.totalPaid || 0) - revPaid)),
              outstandingBalance: Math.max(0, roundMoney((sup.outstandingBalance || 0) - revDue)),
              updatedAt: serverTimestamp(),
            });
          }

          const notes = curP.notes ? `${curP.notes} | Cancelled: ${reason}` : `Cancelled: ${reason}`;
          tx.update(pRef, {
            status: 'cancelled',
            notes: clip(notes, 500),
            updatedAt: serverTimestamp(),
          });

          const logRef = doc(shopCol(uid, 'auditLogs'));
          tx.set(logRef, {
            ownerUid: uid,
            action: 'CANCEL_PURCHASE',
            entityType: 'purchase',
            entityId: purchase.id,
            summary: clip(`Cancelled purchase ${purchaseNumber} and reversed stock`, 400),
            createdAt: serverTimestamp(),
          });
        })
    );

    enqueueSheetsBackgroundTask({
      dedupeId: `${purchase.id}:cancel`,
      shopId: uid,
      entityType: 'purchase',
      entityId: purchase.id,
      action: 'CANCEL_PURCHASE',
      summary: `Cancelled purchase ${cancelledPurchaseNumber}`,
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
      affectedDates: Array.from(new Set([purchase.purchaseDate, todayIso].filter(Boolean))),
    });
    scheduleCatalogProjectionSync(
      uid,
      Array.from(new Set(items.map((item) => item.productId)))
    );
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('Cannot cancel') ||
        err.message.includes('already cancelled') ||
        err.message.includes('Purchase not found'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/purchases/${purchase.id}`);
  }
}
