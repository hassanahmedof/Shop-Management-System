import {
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { InventoryBatch, Product } from '../types/shop';
import { roundMoney } from '../utils/formatters';
import {
  allocateFifoFromBatches,
  getEffectiveBaseUnit,
  roundStockQty,
} from '../utils/packaging';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import {
  clip,
  generateTxnNumber,
  runTxWithLegacyProductActiveHeal,
  shopCol,
  shopDoc,
} from './shopBase';

export interface CreateOwnerWithdrawalInput {
  productId: string;
  quantity: number;
  unitName?: string;
  conversionFactor?: number;
  withdrawalDate: string;
  withdrawnBy: string;
  reason: string;
  notes: string;
}

export interface CreateOwnerWithdrawalResult {
  withdrawalId: string;
  withdrawalNumber: string;
  unitCost: number;
  totalCost: number;
}

export async function createOwnerWithdrawal(
  uid: string,
  input: CreateOwnerWithdrawalInput
): Promise<CreateOwnerWithdrawalResult> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test((input.withdrawalDate || '').trim())) {
    throw new Error('Please select a valid withdrawal date.');
  }
  const unitQty = roundStockQty(Number(input.quantity) || 0);
  const conv = roundStockQty(Number(input.conversionFactor) || 1);
  if (unitQty <= 0) throw new Error('Withdrawal quantity must be greater than zero.');
  if (conv <= 0) throw new Error('Unit conversion factor must be greater than zero.');
  const cleanReason = clip(input.reason, 200);
  if (!cleanReason) throw new Error('Please enter a reason for the owner withdrawal.');

  const baseQuantity = roundStockQty(unitQty * conv);
  const withdrawalRef = doc(shopCol(uid, 'ownerWithdrawals'));
  const withdrawalNumber = generateTxnNumber('OW');

  let activeBatchIds: string[] = [];
  try {
    const snap = await getDocs(
      query(
        shopCol(uid, 'inventoryBatches'),
        where('ownerUid', '==', uid),
        where('productId', '==', input.productId),
        where('status', '==', 'active')
      )
    );
    activeBatchIds = snap.docs
      .filter((d) => Number((d.data() as InventoryBatch).remainingBaseQty) > 0)
      .map((d) => d.id);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/inventoryBatches`);
  }

  let computedUnitCost = 0;
  let computedTotalCost = 0;
  let productNameForLog = '';

  try {
    let missingActiveProductIds: string[] = [];
    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          const pRef = shopDoc(uid, 'products', input.productId);
          const [pSnap, batchSnaps] = await Promise.all([
            tx.get(pRef),
            Promise.all(activeBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);
          if (!pSnap.exists()) throw new Error('Product not found.');
          const rawProd = pSnap.data() as Omit<Product, 'id'>;
          if (rawProd.isActive === undefined) {
            missingActiveProductIds.push(input.productId);
          }
          const product = { id: pSnap.id, ...rawProd };
          productNameForLog = product.name;

          const batchDocs: InventoryBatch[] = [];
          for (const bSnap of batchSnaps) {
            if (bSnap.exists()) {
              batchDocs.push({ id: bSnap.id, ...(bSnap.data() as Omit<InventoryBatch, 'id'>) });
            }
          }

          const baseUnit = getEffectiveBaseUnit(product);
          const unitLabel = clip(input.unitName || baseUnit, 40) || baseUnit;
          const previousStock = roundStockQty(product.currentStock);
          const newStock = roundStockQty(previousStock - baseQuantity);

          if (newStock < 0) {
            throw new Error(
              `Cannot withdraw ${unitQty} ${unitLabel} (${baseQuantity} ${baseUnit}) of "${product.name}" (current stock: ${previousStock} ${baseUnit}).`
            );
          }

          const fifo = allocateFifoFromBatches(batchDocs, baseQuantity, product.purchasePrice);
          computedUnitCost = roundMoney(fifo.weightedBaseUnitCost);
          computedTotalCost = roundMoney(fifo.totalCost);

          tx.update(pRef, {
            currentStock: newStock,
            updatedAt: serverTimestamp(),
          });

          for (const mut of fifo.updatedBatches) {
            tx.update(shopDoc(uid, 'inventoryBatches', mut.batchId), {
              remainingBaseQty: mut.nextRemainingBaseQty,
              status: mut.nextStatus,
              updatedAt: serverTimestamp(),
            });
          }

          tx.set(withdrawalRef, {
            ownerUid: uid,
            withdrawalNumber,
            withdrawalDate: input.withdrawalDate,
            productId: product.id,
            productName: clip(product.name, 180),
            quantity: unitQty,
            unitName: unitLabel,
            unitQuantity: unitQty,
            conversionFactor: conv,
            baseQuantity,
            unitCost: computedUnitCost,
            totalCost: computedTotalCost,
            batchAllocations: fifo.allocations,
            withdrawnBy: clip(input.withdrawnBy || 'Owner', 120),
            reason: cleanReason,
            notes: clip(input.notes, 500),
            previousStock,
            newStock,
            createdAt: serverTimestamp(),
          });

          tx.set(doc(shopCol(uid, 'stockMovements')), {
            ownerUid: uid,
            productId: product.id,
            productName: clip(product.name, 180),
            movementDate: input.withdrawalDate,
            movementType: 'owner_withdrawal',
            quantityChange: -baseQuantity,
            previousStock,
            newStock,
            unitName: unitLabel,
            unitQuantity: unitQty,
            conversionFactor: conv,
            baseQuantity,
            unitCost: computedUnitCost,
            totalCost: computedTotalCost,
            referenceId: withdrawalRef.id,
            notes: clip(
              `Owner Personal Use ${withdrawalNumber} (${unitQty} ${unitLabel}): ${cleanReason}`,
              500
            ),
            createdAt: serverTimestamp(),
          });

          tx.set(doc(shopCol(uid, 'auditLogs')), {
            ownerUid: uid,
            action: 'owner_withdrawal',
            entityType: 'ownerWithdrawal',
            entityId: withdrawalRef.id,
            summary: clip(
              `Owner withdrawal ${withdrawalNumber}: ${product.name} -${unitQty} ${unitLabel} (FIFO cost PKR ${computedTotalCost})`,
              400
            ),
            createdAt: serverTimestamp(),
          });
        })
    );
  } catch (err) {
    if (
      err instanceof Error &&
      /not found|cannot withdraw|must be|enter a reason|select a valid/i.test(err.message)
    ) {
      throw err;
    }
    handleFirestoreError(
      err,
      OperationType.WRITE,
      `shops/${uid}/ownerWithdrawals/${withdrawalRef.id}`
    );
  }

  scheduleCatalogProjectionSync(uid, [input.productId]);
  enqueueSheetsBackgroundTask({
    dedupeId: withdrawalRef.id,
    shopId: uid,
    entityType: 'stock_adjustment',
    entityId: withdrawalRef.id,
    action: 'OWNER_WITHDRAWAL',
    summary: clip(`Owner withdrawal ${withdrawalNumber} (${productNameForLog})`, 180),
    targetSheets: ['Stock Adjustments', 'Stock Movements', 'Products', 'Inventory', 'Daily Summary'],
    affectedDates: [input.withdrawalDate],
  });

  return {
    withdrawalId: withdrawalRef.id,
    withdrawalNumber,
    unitCost: computedUnitCost,
    totalCost: computedTotalCost,
  };
}
