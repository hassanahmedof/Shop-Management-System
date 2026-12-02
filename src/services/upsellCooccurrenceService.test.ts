import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COOCCURRENCE_CACHE_VERSION } from '../../shared/upsellCacheSchema';

const fsMock = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  getDocCalls: 0,
  runTransactionCalls: 0,
  txUpdateCalls: 0,
  txSetCalls: 0,
  resetCounts() {
    this.getDocCalls = 0;
    this.runTransactionCalls = 0;
    this.txUpdateCalls = 0;
    this.txSetCalls = 0;
  },
}));

vi.mock('../lib/firebase', () => ({
  db: { type: 'firestore-mock' },
}));

vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, ...segments: string[]) => ({
    __type: 'doc',
    path: segments.join('/'),
  }),
  serverTimestamp: () => ({ __ts: true }),
  getDoc: async (ref: { path: string }) => {
    fsMock.getDocCalls += 1;
    const data = fsMock.docs.get(ref.path);
    return {
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  },
  runTransaction: async (
    _db: unknown,
    fn: (tx: {
      get: (ref: { path: string }) => Promise<{ exists: () => boolean; data: () => Record<string, unknown> | undefined }>;
      update: (ref: { path: string }, patch: Record<string, unknown>) => void;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
    }) => Promise<void>
  ) => {
    fsMock.runTransactionCalls += 1;
    const tx = {
      get: async (ref: { path: string }) => {
        const data = fsMock.docs.get(ref.path);
        return {
          exists: () => Boolean(data),
          data: () => (data ? structuredClone(data) : undefined),
        };
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        fsMock.txUpdateCalls += 1;
        const cur = fsMock.docs.get(ref.path) || {};
        fsMock.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
      },
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        fsMock.txSetCalls += 1;
        fsMock.docs.set(ref.path, structuredClone(data));
      },
    };
    await fn(tx);
  },
}));

import {
  FIRESTORE_PERSIST_DEBOUNCE_MS,
  enqueueSaleCooccurrenceUpdate,
  evictCooccurrenceMemoryStateForTest,
  getCooccurrenceStatsSnapshot,
  getHistoricalCooccurrenceCandidates,
  resetCooccurrenceStore,
  syncCooccurrenceWithBackend,
} from './upsellCooccurrenceService';

const SHOP_ID = 'shop_coocc_p0_1';
const CACHE_DOC_PATH = `shops/${SHOP_ID}/upsellCache/cooccurrence_v${COOCCURRENCE_CACHE_VERSION}`;

describe('upsellCooccurrenceService P0-1 persistence optimization', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    fsMock.docs.clear();
    fsMock.resetCounts();
    resetCooccurrenceStore(SHOP_ID);
  });

  afterEach(() => {
    resetCooccurrenceStore(SHOP_ID);
    vi.useRealTimers();
  });

  it('uses a 60-120s Firestore debounce and batches rapid sales into one transaction', async () => {
    expect(FIRESTORE_PERSIST_DEBOUNCE_MS).toBeGreaterThanOrEqual(60_000);
    expect(FIRESTORE_PERSIST_DEBOUNCE_MS).toBeLessThanOrEqual(120_000);

    let serverRev = 0;
    const fetchMock = vi.fn(async () => {
      serverRev += 1;
      return new Response(
        JSON.stringify({
          ok: true,
          version: COOCCURRENCE_CACHE_VERSION,
          revision: serverRev,
          totalCompletedSales: serverRev,
          ingestedCount: 1,
          skippedDuplicateCount: 0,
        }),
        { status: 200 }
      );
    });

    // Three rapid sales in quick succession
    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'sale_1', ['p_a', 'p_b'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });
    await vi.advanceTimersByTimeAsync(100);

    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'sale_2', ['p_a', 'p_b'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });
    await vi.advanceTimersByTimeAsync(100);

    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'sale_3', ['p_a', 'p_c'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });
    await vi.advanceTimersByTimeAsync(1000);

    // Must NOT persist after 1.2s anymore
    expect(fsMock.runTransactionCalls).toBe(0);

    // Advance past 90s batching window -> exactly ONE Firestore transaction
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS);
    expect(fsMock.runTransactionCalls).toBe(1);
    expect(fsMock.txSetCalls + fsMock.txUpdateCalls).toBe(1);

    const saved = fsMock.docs.get(CACHE_DOC_PATH);
    expect(saved?.revision).toBe(3);
    expect(saved?.totalCompletedSales).toBe(3);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).lastFirestoreRevisionSaved).toBe(3);

    // Verify upsell accuracy remains intact
    const candidates = getHistoricalCooccurrenceCandidates(SHOP_ID, [
      { productId: 'p_a', quantity: 1 },
    ]);
    expect(candidates[0]?.productId).toBe('p_b');
    expect(candidates[0]?.pairCount).toBe(2);
  });

  it('fires ZERO Firestore transactions or reads on owner page refresh when nothing changed', async () => {
    const serverSnapshot = {
      version: COOCCURRENCE_CACHE_VERSION,
      shopId: SHOP_ID,
      revision: 5,
      totalCompletedSales: 2,
      saleCountsByProduct: { p_a: 2, p_b: 2 },
      pairCounts: { p_a: { p_b: 2 }, p_b: { p_a: 2 } },
      processedSaleIds: ['s1', 's2'],
      updatedAt: Date.now(),
    };
    const completedSales = [
      { saleId: 's1', status: 'completed' as const, productIds: ['p_a', 'p_b'] },
      { saleId: 's2', status: 'completed' as const, productIds: ['p_a', 'p_b'] },
    ];

    // Seed initial revision=5 saved in Firestore + local browser persistence
    fsMock.docs.set(CACHE_DOC_PATH, { ...serverSnapshot, ownerUid: SHOP_ID });

    const fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ ok: true, unchanged: false, recovered: false, snapshot: serverSnapshot }),
        { status: 200 }
      )
    );

    // First load on fresh browser (empty localStorage): checks Firestore once (getDoc), sees matching rev=5, skips runTransaction!
    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 1000);
    expect(fsMock.getDocCalls).toBe(1);
    expect(fsMock.runTransactionCalls).toBe(0);
    expect(fsMock.txUpdateCalls).toBe(0);

    // Simulate full browser reload (evict RAM, keep localStorage) with 0 new sales
    fsMock.resetCounts();
    evictCooccurrenceMemoryStateForTest(SHOP_ID);

    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 1000);

    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.runTransactionCalls).toBe(0);
    expect(fsMock.txUpdateCalls).toBe(0);
  });
});
