import {
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { isNetworkOrOfflineError } from './offlineSyncService';
import type {
  AdjustmentType,
  BatchAllocation,
  InventoryBatch,
  Product,
} from '../types/shop';
import { roundMoney } from '../utils/formatters';
import {
  allocateFifoFromBatches,
  getEffectiveBaseUnit,
  roundStockQty,
} from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import { invalidateStockAdjustmentsCache } from './historyPaginationService';
import {
  clip,
  runTxWithLegacyProductActiveHeal,
  shopCol,
  shopDoc,
} from './shopBase';

export async function fetchHistoricalInventoryBatches(uid: string): Promise<InventoryBatch[]> {
  try {
    const [exhaustedSnap, cancelledSnap] = await Promise.all([
      getDocs(
        query(
          shopCol(uid, 'inventoryBatches'),
          where('ownerUid', '==', uid),
          where('status', '==', 'exhausted')
        )
      ),
      getDocs(
        query(
          shopCol(uid, 'inventoryBatches'),
          where('ownerUid', '==', uid),
          where('status', '==', 'cancelled')
        )
      ),
    ]);

    const combined: InventoryBatch[] = [];
    for (const snap of [exhaustedSnap, cancelledSnap]) {
      for (const d of snap.docs) {
        combined.push({ id: d.id, ...(d.data() as Omit<InventoryBatch, 'id'>) });
      }
    }
    return combined.sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/inventoryBatches`);
  }
}

export function mergeInventoryBatches(
  activeBatches: InventoryBatch[],
  historicalBatches: InventoryBatch[]
): InventoryBatch[] {
  const byId = new Map<string, InventoryBatch>();
  for (const b of historicalBatches) {
    byId.set(b.id, b);
  }
  for (const b of activeBatches) {
    byId.set(b.id, b);
  }
  return Array.from(byId.values()).sort((a, b) => a.purchaseDate.localeCompare(b.purchaseDate));
}

// ------------------------------------------------------------------
// Stock Adjustments (Multi-Unit + FIFO Batch Reconciliation)
// ------------------------------------------------------------------
export async function createStockAdjustment(
  uid: string,
  input: {
    productId: string;
    quantity: number;
    unitName?: string;
    conversionFactor?: number;
    adjustmentDate: string;
    adjustmentType: AdjustmentType;
    reason: string;
    notes: string;
    emptyContainerDelta?: number;
  }
): Promise<string> {
  const unitQty = roundStockQty(Number(input.quantity) || 0);
  const conv = roundStockQty(Number(input.conversionFactor) || 1);
  if (unitQty <= 0) throw new Error('Adjustment quantity must be greater than zero.');
  if (conv <= 0) throw new Error('Unit conversion factor must be greater than zero.');

  const baseQuantity = roundStockQty(unitQty * conv);
  const adjRef = doc(shopCol(uid, 'stockAdjustments'));

  let activeBatchIds: string[] = [];
  if (input.adjustmentType !== 'add') {
    const stopBatchQuery = startPerfTimer();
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
        .filter((d) => {
          const b = d.data() as InventoryBatch;
          return Number(b.remainingBaseQty) > 0;
        })
        .map((d) => d.id);
      recordPerfMetric(
        'firebase_tx',
        'create_stock_adjustment_batch_query',
        stopBatchQuery(),
        { productId: input.productId, adjustmentType: input.adjustmentType },
        { queries: 1, docsRead: snap.docs.length }
      );
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `shops/${uid}/inventoryBatches`);
    }
  }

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

      const batchDocs: InventoryBatch[] = [];
      for (const bSnap of batchSnaps) {
        if (bSnap.exists()) {
          batchDocs.push({ id: bSnap.id, ...(bSnap.data() as Omit<InventoryBatch, 'id'>) });
        }
      }

      const baseUnit = getEffectiveBaseUnit(product);
      const unitLabel = clip(input.unitName || baseUnit, 40) || baseUnit;
      const delta = input.adjustmentType === 'add' ? baseQuantity : -baseQuantity;
      const previousStock = roundStockQty(product.currentStock);
      const newStock = roundStockQty(previousStock + delta);

      if (newStock < 0) {
        throw new Error(
          `Cannot deduct ${unitQty} ${unitLabel} (${baseQuantity} ${baseUnit}) from "${product.name}" (current stock: ${previousStock} ${baseUnit}).`
        );
      }

      const productPatch: Record<string, unknown> = {
        currentStock: newStock,
        updatedAt: serverTimestamp(),
      };
      if (typeof input.emptyContainerDelta === 'number' && input.emptyContainerDelta !== 0) {
        const prevEmpty = roundStockQty(Math.max(0, Number(product.emptyContainersOnHand) || 0));
        productPatch.emptyContainersOnHand = roundStockQty(
          Math.max(0, prevEmpty + input.emptyContainerDelta)
        );
      }

      tx.update(pRef, productPatch);

      let movementUnitCost = Math.max(0, roundMoney(product.purchasePrice));
      let movementTotalCost = roundMoney(movementUnitCost * baseQuantity);
      let adjustmentBatchAllocations: BatchAllocation[] | undefined;

      if (input.adjustmentType === 'add') {
        const batchRef = doc(shopCol(uid, 'inventoryBatches'));
        tx.set(batchRef, {
          ownerUid: uid,
          productId: product.id,
          productName: clip(product.name, 180),
          purchaseId: 'adj_add',
          purchaseNumber: 'ADJ-ADD',
          purchaseDate: input.adjustmentDate,
          supplierId: clip(product.supplierId, 128),
          supplierName: clip(product.supplierName || 'Stock Adjustment', 150),
          initialBaseQty: baseQuantity,
          remainingBaseQty: baseQuantity,
          unitCostInBase: movementUnitCost,
          expiryDate: clip(product.expiryDate, 20),
          status: 'active',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      } else {
        const fifo = allocateFifoFromBatches(batchDocs, baseQuantity, product.purchasePrice);
        movementUnitCost = fifo.weightedBaseUnitCost;
        movementTotalCost = fifo.totalCost;
        adjustmentBatchAllocations = fifo.allocations;
        for (const mut of fifo.updatedBatches) {
          tx.update(shopDoc(uid, 'inventoryBatches', mut.batchId), {
            remainingBaseQty: mut.nextRemainingBaseQty,
            status: mut.nextStatus,
            updatedAt: serverTimestamp(),
          });
        }
      }

      tx.set(adjRef, {
        ownerUid: uid,
        productId: product.id,
        productName: clip(product.name, 180),
        adjustmentDate: input.adjustmentDate,
        adjustmentType: input.adjustmentType,
        quantity: unitQty,
        unitName: unitLabel,
        unitQuantity: unitQty,
        conversionFactor: conv,
        baseQuantity,
        unitCost: movementUnitCost,
        totalCost: movementTotalCost,
        ...(adjustmentBatchAllocations ? { batchAllocations: adjustmentBatchAllocations } : {}),
        reason: clip(input.reason, 200),
        notes: clip(input.notes, 500),
        previousStock,
        newStock,
        createdAt: serverTimestamp(),
      });

      const movRef = doc(shopCol(uid, 'stockMovements'));
      tx.set(movRef, {
        ownerUid: uid,
        productId: product.id,
        productName: clip(product.name, 180),
        movementDate: input.adjustmentDate,
        movementType: `adjustment_${input.adjustmentType}`,
        quantityChange: delta,
        previousStock,
        newStock,
        unitName: unitLabel,
        unitQuantity: unitQty,
        conversionFactor: conv,
        baseQuantity,
        unitCost: movementUnitCost,
        totalCost: movementTotalCost,
        referenceId: adjRef.id,
        notes: clip(`${input.adjustmentType.toUpperCase()} (${unitQty} ${unitLabel}): ${input.reason}`, 500),
        createdAt: serverTimestamp(),
      });

          const logRef = doc(shopCol(uid, 'auditLogs'));
          tx.set(logRef, {
            ownerUid: uid,
            action: 'STOCK_ADJUSTMENT',
            entityType: 'stockAdjustment',
            entityId: adjRef.id,
            summary: clip(
              `${input.adjustmentType.toUpperCase()} ${unitQty} ${unitLabel} (${baseQuantity} ${baseUnit}) on ${product.name} (${previousStock} -> ${newStock})`,
              400
            ),
            createdAt: serverTimestamp(),
          });
        })
    );

    enqueueSheetsBackgroundTask({
      dedupeId: adjRef.id,
      shopId: uid,
      entityType: 'stock_adjustment',
      entityId: adjRef.id,
      action: 'STOCK_ADJUSTMENT',
      summary: clip(`Stock adjustment (${input.adjustmentType})`, 180),
      targetSheets: [
        'Stock Adjustments',
        'Stock Movements',
        'Products',
        'Inventory',
        'Daily Summary',
      ],
      affectedDates: [input.adjustmentDate],
    });

    invalidateStockAdjustmentsCache(uid);
    scheduleCatalogProjectionSync(uid, [input.productId]);

    return adjRef.id;
  } catch (err) {
    if (err instanceof Error && (err.message.includes('Cannot deduct') || err.message.includes('not found'))) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/stockAdjustments/${adjRef.id}`);
  }
}
