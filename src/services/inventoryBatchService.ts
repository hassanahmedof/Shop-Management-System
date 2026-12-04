import {
  getDocs,
  query,
  where,
} from 'firebase/firestore';
import { handleFirestoreError, OperationType } from '../lib/firebase';
import type { InventoryBatch } from '../types/shop';
import { roundStockQty } from '../utils/packaging';
import { shopCol } from './shopBase';

function batchCreatedAtMillis(ts?: InventoryBatch['createdAt']): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof (ts as { seconds?: number }).seconds === 'number') {
    return (ts as { seconds: number }).seconds * 1000;
  }
  return 0;
}

export interface MinimalFifoPrefixResult {
  prefixBatchIds: string[];
  allActiveBatchIds: string[];
  hasMoreActiveBatchesByProduct: Record<string, boolean>;
  expectedBatchedCoverByProduct: Record<string, number>;
}

/**
 * Selects only the minimal oldest FIFO prefix of active batches per requested product
 * (matching allocateFifoFromBatches sort order: purchaseDate ASC, createdAt ASC).
 */
export function selectMinimalFifoBatchPrefix(
  batches: InventoryBatch[],
  requestedBaseByProduct: Map<string, number>
): MinimalFifoPrefixResult {
  const activeByProduct = new Map<string, InventoryBatch[]>();
  for (const batch of batches) {
    if (!requestedBaseByProduct.has(batch.productId)) continue;
    if (batch.status !== 'active' || roundStockQty(batch.remainingBaseQty) <= 0) continue;
    let list = activeByProduct.get(batch.productId);
    if (!list) {
      list = [];
      activeByProduct.set(batch.productId, list);
    }
    list.push(batch);
  }

  const prefixBatchIds: string[] = [];
  const allActiveBatchIds: string[] = [];
  const hasMoreActiveBatchesByProduct: Record<string, boolean> = {};
  const expectedBatchedCoverByProduct: Record<string, number> = {};

  for (const [pid, reqBase] of requestedBaseByProduct.entries()) {
    const productBatches = activeByProduct.get(pid);
    if (!productBatches || productBatches.length === 0) {
      hasMoreActiveBatchesByProduct[pid] = false;
      expectedBatchedCoverByProduct[pid] = 0;
      continue;
    }

    const sorted =
      productBatches.length === 1
        ? productBatches
        : [...productBatches].sort((a, b) => {
            const dateCmp = (a.purchaseDate || '').localeCompare(b.purchaseDate || '');
            if (dateCmp !== 0) return dateCmp;
            return batchCreatedAtMillis(a.createdAt) - batchCreatedAtMillis(b.createdAt);
          });

    for (const b of sorted) {
      allActiveBatchIds.push(b.id);
    }

    let covered = 0;
    let taken = 0;
    for (const b of sorted) {
      if (covered >= reqBase && taken > 0) break;
      prefixBatchIds.push(b.id);
      covered = roundStockQty(covered + roundStockQty(b.remainingBaseQty));
      taken += 1;
      if (covered >= reqBase) break;
    }

    hasMoreActiveBatchesByProduct[pid] = taken < sorted.length;
    expectedBatchedCoverByProduct[pid] = covered;
  }

  return {
    prefixBatchIds,
    allActiveBatchIds,
    hasMoreActiveBatchesByProduct,
    expectedBatchedCoverByProduct,
  };
}

export async function fetchCandidateActiveBatchIdsWithStats(
  uid: string,
  involvedPids: string[],
  hintBatchIds?: string[]
): Promise<{ batchIds: string[]; queries: number; docsRead: number }> {
  const FIRESTORE_IN_CHUNK_SIZE = 30;
  const batchIdSet = new Set<string>(hintBatchIds || []);
  if (involvedPids.length === 0) {
    return { batchIds: Array.from(batchIdSet), queries: 0, docsRead: 0 };
  }

  let queries = 0;
  let docsRead = 0;
  try {
    const pidChunks: string[][] = [];
    for (let i = 0; i < involvedPids.length; i += FIRESTORE_IN_CHUNK_SIZE) {
      pidChunks.push(involvedPids.slice(i, i + FIRESTORE_IN_CHUNK_SIZE));
    }
    queries = pidChunks.length;
    const batchSnaps = await Promise.all(
      pidChunks.map((chunk) =>
        getDocs(
          query(
            shopCol(uid, 'inventoryBatches'),
            where('ownerUid', '==', uid),
            where('productId', 'in', chunk),
            where('status', '==', 'active')
          )
        )
      )
    );
    for (const batchSnap of batchSnaps) {
      docsRead += batchSnap.docs.length;
      for (const d of batchSnap.docs) {
        const data = d.data() as InventoryBatch;
        if (Number(data.remainingBaseQty) > 0) {
          batchIdSet.add(d.id);
        }
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/inventoryBatches`);
  }
  return { batchIds: Array.from(batchIdSet), queries, docsRead };
}

export async function fetchCandidateActiveBatchIds(
  uid: string,
  involvedPids: string[],
  hintBatchIds?: string[]
): Promise<string[]> {
  const res = await fetchCandidateActiveBatchIdsWithStats(uid, involvedPids, hintBatchIds);
  return res.batchIds;
}
