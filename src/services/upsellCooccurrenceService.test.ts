import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COOCCURRENCE_CACHE_VERSION } from '../../shared/upsellCacheSchema';

const fsMock = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  getDocCalls: 0,
  runTransactionCalls: 0,
  txUpdateCalls: 0,
  txSetCalls: 0,
  nextTxError: null as (Error & { code?: string }) | null,
  resetCounts() {
    this.getDocCalls = 0;
    this.runTransactionCalls = 0;
    this.txUpdateCalls = 0;
    this.txSetCalls = 0;
    this.nextTxError = null;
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
    if (fsMock.nextTxError) {
      const err = fsMock.nextTxError;
      fsMock.nextTxError = null;
      throw err;
    }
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

function setNavigatorOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online,
  });
}

describe('upsellCooccurrenceService P0-1 persistence optimization & batching safety', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    fsMock.docs.clear();
    fsMock.resetCounts();
    setNavigatorOnline(true);
    resetCooccurrenceStore(SHOP_ID);
  });

  afterEach(() => {
    setNavigatorOnline(true);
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
    expect(saved?.pairCounts).toEqual({
      p_a: { p_b: 2, p_c: 1 },
      p_b: { p_a: 2 },
      p_c: { p_a: 1 },
    });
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

  it('recovers and syncs sales if browser closes hard immediately or before the 90s Firestore timer completes', async () => {
    const serverProcessed = new Set<string>();
    const serverSnapshot = {
      version: COOCCURRENCE_CACHE_VERSION,
      shopId: SHOP_ID,
      revision: 0,
      totalCompletedSales: 0,
      saleCountsByProduct: {} as Record<string, number>,
      pairCounts: {} as Record<string, Record<string, number>>,
      processedSaleIds: [] as string[],
      updatedAt: Date.now(),
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upsell/cooccurrence/update')) {
        const sale = JSON.parse(String(init?.body || '{}')) as {
          saleId: string;
          productIds: string[];
        };
        if (!serverProcessed.has(sale.saleId)) {
          serverProcessed.add(sale.saleId);
          serverSnapshot.revision += 1;
          serverSnapshot.totalCompletedSales += 1;
          serverSnapshot.processedSaleIds.push(sale.saleId);
          for (const pid of sale.productIds) {
            serverSnapshot.saleCountsByProduct[pid] =
              (serverSnapshot.saleCountsByProduct[pid] || 0) + 1;
          }
          const [a, b] = sale.productIds;
          if (a && b) {
            serverSnapshot.pairCounts[a] = { ...(serverSnapshot.pairCounts[a] || {}), [b]: (serverSnapshot.pairCounts[a]?.[b] || 0) + 1 };
            serverSnapshot.pairCounts[b] = { ...(serverSnapshot.pairCounts[b] || {}), [a]: (serverSnapshot.pairCounts[b]?.[a] || 0) + 1 };
          }
        }
        return new Response(
          JSON.stringify({
            ok: true,
            revision: serverSnapshot.revision,
            totalCompletedSales: serverSnapshot.totalCompletedSales,
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, unchanged: false, snapshot: serverSnapshot }),
        { status: 200 }
      );
    });

    // Case A: Hard close at t=0 BEFORE setTimeout(0) / network POST runs (and NO pagehide)
    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'close_sale_1', ['p_a', 'p_b'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).pendingRetryCount).toBe(1);

    // Evict RAM immediately simulating abrupt process kill before 90s or HTTP completion
    evictCooccurrenceMemoryStateForTest(SHOP_ID);
    expect(fetchMock).not.toHaveBeenCalled();

    // Reopen browser and hydrate -> pending update flushes to server AND schedules 90s Firestore save
    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales: [{ saleId: 'close_sale_1', status: 'completed', productIds: ['p_a', 'p_b'] }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).pendingRetryCount).toBe(0);
    expect(serverProcessed.has('close_sale_1')).toBe(true);

    // Hard close AGAIN before 90s Firestore timer fires (POST succeeded, Firestore not yet written)
    expect(fsMock.runTransactionCalls).toBe(0);
    evictCooccurrenceMemoryStateForTest(SHOP_ID);

    // Reopen second time -> revision > lastFirestoreRevisionSaved schedules 90s Firestore write cleanly
    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales: [{ saleId: 'close_sale_1', status: 'completed', productIds: ['p_a', 'p_b'] }],
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 100);

    expect(fsMock.runTransactionCalls).toBe(1);
    const saved = fsMock.docs.get(CACHE_DOC_PATH);
    expect(saved?.totalCompletedSales).toBe(1);
    expect(saved?.processedSaleIds).toEqual(['close_sale_1']);
  });

  it('survives prolonged offline disconnection and automatically retries both backend and 90s Firestore sync on reconnect', async () => {
    let serverRev = 0;
    const fetchMock = vi.fn(async () => {
      serverRev += 1;
      return new Response(
        JSON.stringify({ ok: true, revision: serverRev, totalCompletedSales: serverRev }),
        { status: 200 }
      );
    });

    // Go offline BEFORE sales happen
    setNavigatorOnline(false);

    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'offline_s1', ['p_a', 'p_b'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });
    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'offline_s2', ['p_a', 'p_b'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });

    // Advance 10 minutes (>6 retry windows + 90s timers): queue must NEVER drop sales while offline
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(fsMock.runTransactionCalls).toBe(0);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).pendingRetryCount).toBe(2);

    // Reconnect internet -> 'online' event flushes pending backend queue immediately and schedules 90s Firestore sync
    setNavigatorOnline(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(200);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).pendingRetryCount).toBe(0);
    expect(fsMock.runTransactionCalls).toBe(0);

    // Disconnect AGAIN right before 90s Firestore timer fires -> timer must skip offline without losing revision state
    setNavigatorOnline(false);
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 100);
    expect(fsMock.runTransactionCalls).toBe(0);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).lastFirestoreRevisionSaved).toBe(-1);

    // Reconnect again -> 'online' reschedules 90s Firestore sync cleanly and persists!
    setNavigatorOnline(true);
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 100);

    expect(fsMock.runTransactionCalls).toBe(1);
    expect(fsMock.docs.get(CACHE_DOC_PATH)?.revision).toBe(2);
    expect(fsMock.docs.get(CACHE_DOC_PATH)?.totalCompletedSales).toBe(2);
  });

  it('retries safely when backend fails repeatedly (>5 errors) and when Firestore runTransaction fails transiently', async () => {
    let backendAttempts = 0;
    const fetchMock = vi.fn(async () => {
      backendAttempts += 1;
      // Fail 6 consecutive times (past old MAX_RETRY_ATTEMPTS = 5!) then succeed on 7th
      if (backendAttempts <= 6) {
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      }
      return new Response(
        JSON.stringify({ ok: true, revision: 1, totalCompletedSales: 1 }),
        { status: 200 }
      );
    });

    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'retry_hard_1', ['p_a', 'p_b'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });

    // Advance 5 minutes (through 6 attempts: 0s, 3s, 13s, 43s, 133s, 223s): queued sale MUST still stay queued past old MAX_RETRY_ATTEMPTS = 5!
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(backendAttempts).toBe(6);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).pendingRetryCount).toBe(1);

    // Advance 60s more (to t=313s): 7th attempt runs automatically and succeeds
    await vi.advanceTimersByTimeAsync(60_000);
    expect(backendAttempts).toBe(7);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).pendingRetryCount).toBe(0);

    // Now simulate transient Firestore transaction failure on first 90s flush
    const transientErr = Object.assign(new Error('Firestore unavailable'), { code: 'unavailable' });
    fsMock.nextTxError = transientErr;

    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 100);
    expect(fsMock.runTransactionCalls).toBe(1);
    expect(fsMock.txSetCalls).toBe(0);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).lastFirestoreRevisionSaved).toBe(-1);

    // Next 90s scheduled retry succeeds without data loss
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 100);
    expect(fsMock.runTransactionCalls).toBe(2);
    expect(fsMock.txSetCalls).toBe(1);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).lastFirestoreRevisionSaved).toBe(1);
  });

  it('prevents multi-tab stale overwrites and redundant Firestore writes when another tab updates first', async () => {
    // Shared backend holds Tab A's already-completed sale_A (rev=1, totalCompletedSales=1)
    const serverState = {
      version: COOCCURRENCE_CACHE_VERSION,
      shopId: SHOP_ID,
      revision: 1,
      totalCompletedSales: 1,
      saleCountsByProduct: { p_a: 1, p_b: 1 } as Record<string, number>,
      pairCounts: { p_a: { p_b: 1 }, p_b: { p_a: 1 } } as Record<string, Record<string, number>>,
      processedSaleIds: ['sale_A'],
      updatedAt: Date.now(),
    };

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upsell/cooccurrence/update')) {
        const sale = JSON.parse(String(init?.body || '{}')) as {
          saleId: string;
          productIds: string[];
        };
        if (!serverState.processedSaleIds.includes(sale.saleId)) {
          serverState.revision += 1;
          serverState.totalCompletedSales += 1;
          serverState.processedSaleIds.push(sale.saleId);
          for (const pid of sale.productIds) {
            serverState.saleCountsByProduct[pid] =
              (serverState.saleCountsByProduct[pid] || 0) + 1;
          }
          const [a, b] = sale.productIds;
          if (a && b) {
            serverState.pairCounts[a] = { ...(serverState.pairCounts[a] || {}), [b]: (serverState.pairCounts[a]?.[b] || 0) + 1 };
            serverState.pairCounts[b] = { ...(serverState.pairCounts[b] || {}), [a]: (serverState.pairCounts[b]?.[a] || 0) + 1 };
          }
        }
        return new Response(
          JSON.stringify({
            ok: true,
            revision: serverState.revision,
            totalCompletedSales: serverState.totalCompletedSales,
          }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, unchanged: false, snapshot: structuredClone(serverState) }),
        { status: 200 }
      );
    });

    // Tab B starts cold (hasn't hydrated Tab A's sale_A) and completes sale_B ->
    // POST /update returns revision=2 & totalCompletedSales=2 while Tab B local had 1.
    // Tab B MUST hydrate full snapshot from backend before persisting to Firestore!
    enqueueSaleCooccurrenceUpdate(SHOP_ID, 'sale_B', ['p_a', 'p_c'], async () => 'tok', {
      fetchImpl: fetchMock as unknown as typeof fetch,
      isOwner: true,
    });
    await vi.advanceTimersByTimeAsync(100);

    expect(getCooccurrenceStatsSnapshot(SHOP_ID).totalCompletedSales).toBe(2);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).revision).toBe(2);

    // Simulate Tab A already finishing Firestore write for revision=2 & updating shared localStorage key
    localStorage.setItem(`cm_upsell_fs_rev_v${COOCCURRENCE_CACHE_VERSION}_${SHOP_ID}`, '2');
    fsMock.docs.set(CACHE_DOC_PATH, { ...structuredClone(serverState), ownerUid: SHOP_ID });

    // Tab B's 90s timer fires -> detects Tab A already saved rev=2 in localStorage and skips Firestore transaction!
    await vi.advanceTimersByTimeAsync(FIRESTORE_PERSIST_DEBOUNCE_MS + 100);
    expect(fsMock.runTransactionCalls).toBe(0);
    expect(fsMock.docs.get(CACHE_DOC_PATH)?.processedSaleIds).toEqual(['sale_A', 'sale_B']);
  });

  it('prevents infinite /rebuild loops past 2,000 completed sales while still ingesting new sales and clean resets', async () => {
    vi.useRealTimers();
    const totalSales = 2150;
    const allSales = Array.from({ length: totalSales }, (_, idx) => ({
      saleId: `sale_${String(idx + 1).padStart(4, '0')}`,
      status: 'completed' as const,
      productIds: ['p_main', `p_alt_${(idx % 5) + 1}`],
    }));

    const serverState = {
      version: COOCCURRENCE_CACHE_VERSION,
      shopId: SHOP_ID,
      revision: 50,
      totalCompletedSales: totalSales,
      saleCountsByProduct: { p_main: totalSales } as Record<string, number>,
      pairCounts: { p_main: { p_alt_1: 430 } } as Record<string, Record<string, number>>,
      processedSaleIds: allSales.slice(-2000).map((s) => s.saleId),
      updatedAt: Date.now(),
    };
    fsMock.docs.set(CACHE_DOC_PATH, { ...structuredClone(serverState), ownerUid: SHOP_ID });

    let rebuildCalls = 0;
    const rebuiltBatches: string[][] = [];

    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('/api/upsell/cooccurrence/rebuild')) {
        rebuildCalls += 1;
        const body = JSON.parse(String(init?.body || '{}')) as {
          resetFirst?: boolean;
          sales?: Array<{ saleId: string; productIds: string[] }>;
        };
        const batch = body.sales || [];
        rebuiltBatches.push(batch.map((s) => s.saleId));
        if (body.resetFirst) {
          serverState.totalCompletedSales = 0;
          serverState.processedSaleIds = [];
        }
        for (const s of batch) {
          if (!serverState.processedSaleIds.includes(s.saleId)) {
            serverState.totalCompletedSales += 1;
            serverState.processedSaleIds.push(s.saleId);
            if (serverState.processedSaleIds.length > 2000) {
              serverState.processedSaleIds = serverState.processedSaleIds.slice(-2000);
            }
          }
        }
        serverState.revision += 1;
        return new Response(
          JSON.stringify({ ok: true, revision: serverState.revision }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({ ok: true, unchanged: false, snapshot: structuredClone(serverState) }),
        { status: 200 }
      );
    });

    // 1. Cold boot / reload with 2,150 chronological sales -> 0 rebuild calls!
    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales: allSales,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(rebuildCalls).toBe(0);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).totalCompletedSales).toBe(2150);

    // 2. Simulate brand-new 2,151st sale arriving from another device -> ingests ONLY sale_2151
    evictCooccurrenceMemoryStateForTest(SHOP_ID);
    const salesWith2151 = [
      ...allSales,
      { saleId: 'sale_2151', status: 'completed' as const, productIds: ['p_main', 'p_alt_1'] },
    ];
    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales: salesWith2151,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(rebuildCalls).toBe(1);
    expect(rebuiltBatches[0]).toEqual(['sale_2151']);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).totalCompletedSales).toBe(2151);

    // 3. Explicit edit/cancel reset rebuild still performs full chunked reset rebuild cleanly
    rebuildCalls = 0;
    await syncCooccurrenceWithBackend({
      shopId: SHOP_ID,
      isOwner: true,
      getIdToken: async () => 'tok',
      completedSales: allSales.slice(0, 2100),
      forceResetRebuild: true,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(rebuildCalls).toBeGreaterThan(0);
    expect(getCooccurrenceStatsSnapshot(SHOP_ID).totalCompletedSales).toBe(2100);
  });
});

