import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPSELL_FEEDBACK_VERSION } from '../../shared/upsellCacheSchema';
import {
  FEEDBACK_BATCH_FLUSH_MS,
  evictFeedbackMemoryStateForTest,
  flushPendingFeedbackEvents,
  getPendingFeedbackQueueCount,
  getUpsellFeedbackAdjustment,
  recordUpsellFeedbackEvent,
  resetUpsellFeedbackStore,
  syncFeedbackWithBackend,
} from './upsellFeedbackService';

const SHOP_ID = 'shop_feedback_test_1';
const VALID_EVENT_ID_RE = /^[a-zA-Z0-9_.:-]{8,128}$/;

function setNavigatorOnline(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online,
  });
}

describe('upsellFeedbackService durable queue, batching & sync merge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    setNavigatorOnline(true);
    resetUpsellFeedbackStore(SHOP_ID);
  });

  afterEach(() => {
    setNavigatorOnline(true);
    vi.useRealTimers();
    resetUpsellFeedbackStore(SHOP_ID);
  });

  it('updates live local feedback immediately while coalescing rapid events (shown, accepted, dismissed, removed_after_add) into one batch POST and preserving eventIds across retries', async () => {
    let calls = 0;
    const sentBatches: Array<Array<Record<string, unknown>>> = [];
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (init?.body) {
        const parsed = JSON.parse(String(init.body)) as {
          events?: Array<Record<string, unknown>>;
        };
        if (Array.isArray(parsed.events)) {
          sentBatches.push(parsed.events);
        }
      }
      if (calls === 1) {
        return new Response(JSON.stringify({ ok: false, error: 'temporary' }), { status: 503 });
      }
      return new Response(
        JSON.stringify({ ok: true, acceptedCount: 4, duplicateCount: 0, revision: 4 }),
        { status: 200 }
      );
    });

    // Trigger rapid sequence covering all 4 feedback actions within 8s window
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_1',
      eventType: 'shown',
      categoryKey: 'skincare',
      anchorCategoryKeys: ['hair'],
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_2',
      eventType: 'dismissed',
      categoryKey: 'snacks',
      anchorCategoryKeys: ['hair'],
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_1',
      eventType: 'accepted',
      categoryKey: 'skincare',
      anchorCategoryKeys: ['hair'],
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_3',
      eventType: 'removed_after_add',
      categoryKey: 'drinks',
      anchorCategoryKeys: ['snacks'],
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Synchronously at t=0ms: local mirror & live upsell adjustment reflect immediately with ZERO HTTP requests yet
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(4);
    expect(
      getUpsellFeedbackAdjustment({
        shopId: SHOP_ID,
        candidateProductId: 'prod_1',
        candidateCategoryKey: 'skincare',
        anchorCategoryKeys: ['hair'],
      })
    ).toBeGreaterThan(0);

    // Advance past 8s batch window -> ONE single batch HTTP call carries all 4 events
    await vi.advanceTimersByTimeAsync(FEEDBACK_BATCH_FLUSH_MS + 50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/upsell/feedback/batch');
    expect(sentBatches[0]).toHaveLength(4);
    expect(sentBatches[0].map((e) => e.eventType)).toEqual([
      'shown',
      'dismissed',
      'accepted',
      'removed_after_add',
    ]);
    const firstBatchIds = sentBatches[0].map((e) => String(e.eventId || ''));
    expect(new Set(firstBatchIds).size).toBe(4);
    firstBatchIds.forEach((id) => expect(id).toMatch(VALID_EVENT_ID_RE));
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(4);

    // Retry flush after transient 503 -> uses SAME eventIds and drains queue on 200
    const flushed = await flushPendingFeedbackEvents({
      shopId: SHOP_ID,
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
      ignoreBackoff: true,
    });
    expect(flushed.flushedCount).toBe(4);
    expect(flushed.remainingCount).toBe(0);
    expect(sentBatches[1].map((e) => e.eventId)).toEqual(firstBatchIds);
  });

  it('flushes queued feedback immediately when document visibility becomes hidden', async () => {
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, acceptedCount: 1, duplicateCount: 0 }), {
        status: 200,
      })
    );

    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_vis_1',
      eventType: 'shown',
      getIdToken: async () => 'tok_vis',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(1);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'hidden',
    });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    await Promise.resolve();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(0);

    Object.defineProperty(document, 'visibilityState', {
      configurable: true,
      value: 'visible',
    });
  });

  it('preserves pending local feedback events on top of backend snapshot when POST cannot flush yet', async () => {
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_local_pending',
      eventType: 'accepted',
      categoryKey: 'snacks',
      anchorCategoryKeys: ['beverages'],
    });
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(1);

    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') {
        return new Response(JSON.stringify({ ok: false }), { status: 503 });
      }
      if (url.startsWith('/api/upsell/feedback')) {
        return new Response(
          JSON.stringify({
            ok: true,
            unchanged: false,
            snapshot: {
              version: UPSELL_FEEDBACK_VERSION,
              shopId: SHOP_ID,
              revision: 4,
              productStats: {},
              categoryPairStats: {},
              updatedAt: Date.now(),
            },
          }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    await syncFeedbackWithBackend({
      shopId: SHOP_ID,
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Pending local accepted event was NOT clobbered by empty server snapshot
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(1);
    const adj = getUpsellFeedbackAdjustment({
      shopId: SHOP_ID,
      candidateProductId: 'prod_local_pending',
      candidateCategoryKey: 'snacks',
      anchorCategoryKeys: ['beverages'],
    });
    expect(adj).toBeGreaterThan(0);
  });

  it('recovers and syncs feedback queued right before an abrupt hard close (without pagehide) before the 8s timer finishes', async () => {
    const receivedIds: string[] = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/upsell/feedback/batch' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body || '{}')) as {
          events?: Array<{ eventId: string }>;
        };
        for (const ev of parsed.events || []) {
          receivedIds.push(ev.eventId);
        }
        return new Response(
          JSON.stringify({ ok: true, acceptedCount: parsed.events?.length || 0, duplicateCount: 0 }),
          { status: 200 }
        );
      }
      return new Response(
        JSON.stringify({
          ok: true,
          unchanged: false,
          snapshot: {
            version: UPSELL_FEEDBACK_VERSION,
            shopId: SHOP_ID,
            revision: 2,
            productStats: {},
            categoryPairStats: {},
            updatedAt: Date.now(),
          },
        }),
        { status: 200 }
      );
    });

    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_hard_close_1',
      eventType: 'shown',
      getIdToken: async () => 'tok_close',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_hard_close_1',
      eventType: 'accepted',
      getIdToken: async () => 'tok_close',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // Immediate hard close at t=0ms BEFORE 8s timer or pagehide fires
    expect(fetchMock).not.toHaveBeenCalled();
    evictFeedbackMemoryStateForTest(SHOP_ID);
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(2);

    // Reopen browser and sync -> both events recovered and flushed cleanly
    await syncFeedbackWithBackend({
      shopId: SHOP_ID,
      getIdToken: async () => 'tok_close',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    expect(receivedIds).toHaveLength(2);
    expect(new Set(receivedIds).size).toBe(2);
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(0);
  });

  it('queues feedback while offline, skips network during disconnect, and auto-flushes on online reconnect (including after offline reopen)', async () => {
    const flushedEvents: Array<{ productId: string; eventType: string }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/upsell/feedback/batch' && init?.method === 'POST') {
        const parsed = JSON.parse(String(init.body || '{}')) as {
          events?: Array<{ productId: string; eventType: string }>;
        };
        flushedEvents.push(...(parsed.events || []));
        return new Response(
          JSON.stringify({ ok: true, acceptedCount: parsed.events?.length || 0, duplicateCount: 0 }),
          { status: 200 }
        );
      }
      return new Response('{}', { status: 200 });
    });

    setNavigatorOnline(false);

    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_offline_1',
      eventType: 'shown',
      getIdToken: async () => 'tok_off',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // 8s batch timer fires while offline -> zero failed fetches, queue remains intact
    await vi.advanceTimersByTimeAsync(FEEDBACK_BATCH_FLUSH_MS + 100);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(1);

    // Simulate closing and reopening browser while STILL offline
    evictFeedbackMemoryStateForTest(SHOP_ID);
    await syncFeedbackWithBackend({
      shopId: SHOP_ID,
      getIdToken: async () => 'tok_off',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    expect(fetchMock).not.toHaveBeenCalled();

    // Internet reconnects -> 'online' listener auto-flushes queued feedback cleanly
    setNavigatorOnline(true);
    window.dispatchEvent(new Event('online'));
    await Promise.resolve();
    await Promise.resolve();
    await vi.advanceTimersByTimeAsync(50);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(flushedEvents).toEqual([
      expect.objectContaining({ productId: 'prod_offline_1', eventType: 'shown' }),
    ]);
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(0);
  });

  it('does not overwrite concurrent events added in shared localStorage by another tab while an 8s batch POST is in flight', async () => {
    let releaseFirstPost!: () => void;
    const firstPostGate = new Promise<void>((resolve) => {
      releaseFirstPost = resolve;
    });

    const uploadedIds: string[] = [];
    let callIdx = 0;
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      callIdx += 1;
      const parsed = JSON.parse(String(init?.body || '{}')) as {
        events?: Array<{ eventId: string }>;
      };
      if (callIdx === 1) {
        await firstPostGate;
      }
      for (const ev of parsed.events || []) {
        uploadedIds.push(ev.eventId);
      }
      return new Response(
        JSON.stringify({ ok: true, acceptedCount: parsed.events?.length || 0, duplicateCount: 0 }),
        { status: 200 }
      );
    });

    // Tab A queues event A and enters 8s flush (held in flight before resolving)
    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_tab_a',
      eventType: 'shown',
      eventId: 'evt_tab_a_0001',
      getIdToken: async () => 'tok_tab',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    const flushPromise = flushPendingFeedbackEvents({
      shopId: SHOP_ID,
      getIdToken: async () => 'tok_tab',
      fetchImpl: fetchMock as unknown as typeof fetch,
    });
    await Promise.resolve();

    // Simulate Tab B concurrently writing event B directly to shared localStorage while Tab A's POST is in-flight
    const pendingKey = `cm_upsell_feedback_pending_v${UPSELL_FEEDBACK_VERSION}_${SHOP_ID}`;
    const currentDisk = JSON.parse(localStorage.getItem(pendingKey) || '[]') as Array<Record<string, unknown>>;
    currentDisk.push({
      event: {
        eventId: 'evt_tab_b_0002',
        productId: 'prod_tab_b',
        eventType: 'accepted',
      },
      attempts: 0,
      nextAttemptAt: 0,
      queuedAt: Date.now(),
    });
    localStorage.setItem(pendingKey, JSON.stringify(currentDisk));

    // Resolve Tab A's POST -> Tab A removes ONLY evt_tab_a_0001 and preserves Tab B's evt_tab_b_0002,
    // then processes Tab B's preserved event cleanly on the next batch without overwriting or dropping it
    releaseFirstPost();
    await flushPromise;

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(uploadedIds).toEqual(['evt_tab_a_0001', 'evt_tab_b_0002']);
    expect(new Set(uploadedIds).size).toBe(2);
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(0);
  });

  it('retries automatically when auth token lookup transiently returns null before succeeding', async () => {
    let tokenAttempts = 0;
    const getIdTokenMock = vi.fn(async () => {
      tokenAttempts += 1;
      return tokenAttempts === 1 ? null : 'tok_recovered';
    });
    const fetchMock = vi.fn(async () =>
      new Response(JSON.stringify({ ok: true, acceptedCount: 1, duplicateCount: 0 }), {
        status: 200,
      })
    );

    recordUpsellFeedbackEvent({
      shopId: SHOP_ID,
      productId: 'prod_auth_retry',
      eventType: 'accepted',
      getIdToken: getIdTokenMock,
      fetchImpl: fetchMock as unknown as typeof fetch,
    });

    // At 8s: token lookup returns null -> queued item preserved and retry scheduled (1500ms)
    await vi.advanceTimersByTimeAsync(FEEDBACK_BATCH_FLUSH_MS + 100);
    expect(tokenAttempts).toBe(1);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(1);

    // Retry fires -> token succeeds -> batch uploaded and cleared
    await vi.advanceTimersByTimeAsync(1600);
    expect(tokenAttempts).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(0);
  });
});


