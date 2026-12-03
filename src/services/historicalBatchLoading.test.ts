import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryBatch } from '../types/shop';

type WhereConstraint = {
  __type: 'where';
  field: string;
  op: string;
  value: unknown;
};

const fsMock = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  getDocsLog: [] as Array<{ path: string; constraints: WhereConstraint[]; returnedCount: number }>,
  reset() {
    this.docs.clear();
    this.getDocsLog = [];
  },
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_hist_1', email: 'owner@caremart.pk' } },
  db: { __mockDb: true },
  getStaffProvisionAuth: () => ({}),
  OperationType: {
    CREATE: 'create',
    UPDATE: 'update',
    DELETE: 'delete',
    LIST: 'list',
    GET: 'get',
    WRITE: 'write',
  },
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

vi.mock('./backgroundTaskQueue', () => ({
  enqueueSheetsBackgroundTask: vi.fn(),
}));

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(),
}));

vi.mock('./upsellCooccurrenceService', () => ({
  enqueueSaleCooccurrenceUpdate: vi.fn(),
  enqueueCooccurrenceMutationReconcile: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  }),
  doc: (_parentOrDb: unknown, ...segments: string[]) => ({
    __type: 'doc',
    path: segments.join('/'),
    id: segments[segments.length - 1] || '',
  }),
  where: (field: string, op: string, value: unknown): WhereConstraint => ({
    __type: 'where',
    field,
    op,
    value,
  }),
  limit: () => ({ __type: 'limit' }),
  query: (col: { path: string }, ...constraints: WhereConstraint[]) => ({
    path: col.path,
    constraints,
  }),
  serverTimestamp: () => ({ __ts: true }),
  deleteField: () => ({}),
  getDoc: async () => ({ exists: () => false, data: () => undefined }),
  getDocs: async (q: { path: string; constraints?: WhereConstraint[] }) => {
    const constraints = (q.constraints || []).filter((c) => c.__type === 'where');
    const prefix = `${q.path}/`;
    const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
    for (const [docPath, data] of fsMock.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const rest = docPath.slice(prefix.length);
      if (rest.includes('/')) continue;
      const matches = constraints.every((c) =>
        c.op === '==' ? data[c.field] === c.value : true
      );
      if (matches) {
        matched.push({ id: rest, data: () => structuredClone(data) });
      }
    }
    fsMock.getDocsLog.push({
      path: q.path,
      constraints,
      returnedCount: matched.length,
    });
    return { empty: matched.length === 0, docs: matched };
  },
  setDoc: async () => undefined,
  updateDoc: async () => undefined,
  deleteDoc: async () => undefined,
  runTransaction: async () => undefined,
  writeBatch: () => ({ set: vi.fn(), update: vi.fn(), delete: vi.fn(), commit: async () => undefined }),
}));

import { fetchHistoricalInventoryBatches, mergeInventoryBatches } from './shopService';

const UID = 'owner_hist_1';

function makeBatch(
  id: string,
  status: InventoryBatch['status'],
  purchaseDate: string,
  remainingBaseQty: number
): InventoryBatch {
  return {
    id,
    ownerUid: UID,
    productId: 'prod_1',
    productName: 'Pampers Large',
    purchaseId: `po_${id}`,
    purchaseNumber: `PO-${id}`,
    purchaseDate,
    supplierId: 'sup_1',
    supplierName: 'Main Distributor',
    initialBaseQty: 20,
    remainingBaseQty,
    unitCostInBase: 500,
    expiryDate: '',
    status,
  };
}

describe('Historical inventory batch on-demand loading & merge integrity', () => {
  beforeEach(() => {
    fsMock.reset();
  });

  it('fetchHistoricalInventoryBatches queries only exhausted and cancelled lots via existing index and skips active lots', async () => {
    const activeBatch = makeBatch('b_act', 'active', '2026-03-10', 12);
    const exhaustedBatch = makeBatch('b_exh', 'exhausted', '2026-01-05', 0);
    const cancelledBatch = makeBatch('b_can', 'cancelled', '2026-02-15', 0);

    fsMock.docs.set(`shops/${UID}/inventoryBatches/b_act`, activeBatch as unknown as Record<string, unknown>);
    fsMock.docs.set(`shops/${UID}/inventoryBatches/b_exh`, exhaustedBatch as unknown as Record<string, unknown>);
    fsMock.docs.set(`shops/${UID}/inventoryBatches/b_can`, cancelledBatch as unknown as Record<string, unknown>);

    const historical = await fetchHistoricalInventoryBatches(UID);

    expect(historical.map((b) => b.id)).toEqual(['b_can', 'b_exh']);
    expect(historical.some((b) => b.id === 'b_act')).toBe(false);

    expect(fsMock.getDocsLog).toHaveLength(2);
    expect(fsMock.getDocsLog.map((q) => q.constraints)).toEqual(
      expect.arrayContaining([
        expect.arrayContaining([
          { __type: 'where', field: 'ownerUid', op: '==', value: UID },
          { __type: 'where', field: 'status', op: '==', value: 'exhausted' },
        ]),
        expect.arrayContaining([
          { __type: 'where', field: 'ownerUid', op: '==', value: UID },
          { __type: 'where', field: 'status', op: '==', value: 'cancelled' },
        ]),
      ])
    );
  });

  it('mergeInventoryBatches deduplicates overlapping IDs in favor of live active batch state and sorts FIFO chronological order', () => {
    const staleHistorical = makeBatch('b_1', 'exhausted', '2026-01-01', 0);
    const cancelled = makeBatch('b_2', 'cancelled', '2026-01-15', 0);
    const liveReopened = makeBatch('b_1', 'active', '2026-01-01', 4);
    const liveNew = makeBatch('b_3', 'active', '2026-02-01', 10);

    const merged = mergeInventoryBatches([liveNew, liveReopened], [cancelled, staleHistorical]);

    expect(merged.map((b) => `${b.id}:${b.status}:${b.remainingBaseQty}`)).toEqual([
      'b_1:active:4',
      'b_2:cancelled:0',
      'b_3:active:10',
    ]);
  });
});
