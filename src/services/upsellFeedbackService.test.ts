import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UPSELL_FEEDBACK_VERSION } from '../../shared/upsellCacheSchema';
import {
  FEEDBACK_BATCH_FLUSH_MS,
  flushPendingFeedbackEvents,
  getPendingFeedbackQueueCount,
  getUpsellFeedbackAdjustment,
  recordUpsellFeedbackEvent,
  resetUpsellFeedbackStore,
  syncFeedbackWithBackend,
} from './upsellFeedbackService';

const SHOP_ID = 'shop_feedback_test_1';

describe('upsellFeedbackService durable queue, batching & sync merge', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetUpsellFeedbackStore(SHOP_ID);
  });

  afterEach(() => {
    vi.useRealTimers();
    resetUpsellFeedbackStore(SHOP_ID);
  });

  it('updates live local feedback immediately while coalescing rapid events into one batch POST and preserving eventIds across retries', async () => {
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
        JSON.stringify({ ok: true, acceptedCount: 3, duplicateCount: 0, revision: 3 }),
        { status: 200 }
      );
    });

    // Trigger rapid sequence: shown -> dismissed -> accepted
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

    // At 10ms: local mirror & live upsell adjustment reflect immediately with ZERO HTTP requests yet
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(3);
    expect(
      getUpsellFeedbackAdjustment({
        shopId: SHOP_ID,
        candidateProductId: 'prod_1',
        candidateCategoryKey: 'skincare',
        anchorCategoryKeys: ['hair'],
      })
    ).toBeGreaterThan(0);

    // Advance past batch window -> ONE single batch HTTP call carries all 3 events
    await vi.advanceTimersByTimeAsync(FEEDBACK_BATCH_FLUSH_MS + 50);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0][0]).toBe('/api/upsell/feedback/batch');
    expect(sentBatches[0]).toHaveLength(3);
    const firstBatchIds = sentBatches[0].map((e) => String(e.eventId || ''));
    expect(new Set(firstBatchIds).size).toBe(3);
    firstBatchIds.forEach((id) => expect(id.length).toBeGreaterThanOrEqual(8));
    expect(getPendingFeedbackQueueCount(SHOP_ID)).toBe(3);

    // Retry flush after transient 503 -> uses SAME eventIds and drains queue on 200
    const flushed = await flushPendingFeedbackEvents({
      shopId: SHOP_ID,
      getIdToken: async () => 'tok_1',
      fetchImpl: fetchMock as unknown as typeof fetch,
      ignoreBackoff: true,
    });
    expect(flushed.flushedCount).toBe(3);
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
    await vi.advanceTimersByTimeAsync(10);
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
});

