import {
  MAX_FEEDBACK_PAIR_KEYS,
  MAX_FEEDBACK_PRODUCTS,
  UPSELL_FEEDBACK_VERSION,
  type UpsellFeedbackCounters,
  type UpsellFeedbackEventInput,
  type UpsellFeedbackEventType,
  type UpsellFeedbackSnapshot,
} from '../../shared/upsellCacheSchema';

const MIRROR_STORAGE_PREFIX = `cm_upsell_feedback_mirror_v${UPSELL_FEEDBACK_VERSION}_`;
const PENDING_QUEUE_PREFIX = `cm_upsell_feedback_pending_v${UPSELL_FEEDBACK_VERSION}_`;
const MAX_PENDING_EVENTS = 300;
const BASE_RETRY_MS = 1500;
const MAX_RETRY_MS = 60_000;
export const FEEDBACK_BATCH_FLUSH_MS = 8000;
export const MAX_FEEDBACK_BATCH_SIZE = 50;

export interface PendingFeedbackItem {
  event: UpsellFeedbackEventInput & { eventId: string };
  attempts: number;
  nextAttemptAt: number;
  queuedAt: number;
}

interface FeedbackRuntimeState {
  snapshot: UpsellFeedbackSnapshot;
  pendingQueue: PendingFeedbackItem[];
  authoritativeLoaded: boolean;
  hydrationInFlight: Promise<void> | null;
  flushInFlight: Promise<void> | null;
  retryTimer: ReturnType<typeof setTimeout> | null;
  lastGetIdToken?: () => Promise<string | null>;
  lastFetchImpl?: typeof fetch;
  detachLifecycleListeners?: (() => void) | null;
}

const runtimeFeedbackStates = new Map<string, FeedbackRuntimeState>();

function createEmptySnapshot(shopId: string): UpsellFeedbackSnapshot {
  return {
    version: UPSELL_FEEDBACK_VERSION,
    shopId,
    revision: 0,
    productStats: {},
    categoryPairStats: {},
    updatedAt: Date.now(),
  };
}

function createEmptyCounters(now = Date.now()): UpsellFeedbackCounters {
  return {
    shown: 0,
    accepted: 0,
    dismissed: 0,
    removedAfterAdd: 0,
    lastUpdatedAt: now,
  };
}

let feedbackEventSequence = 0;

function generateFeedbackEventId(): string {
  feedbackEventSequence = (feedbackEventSequence + 1) % 1_000_000;
  const rand = Math.random().toString(36).slice(2, 10);
  return `fb_${Date.now().toString(36)}_${feedbackEventSequence.toString(36)}_${rand}`;
}

function getMirrorKey(shopId: string): string {
  return `${MIRROR_STORAGE_PREFIX}${shopId}`;
}

function getPendingKey(shopId: string): string {
  return `${PENDING_QUEUE_PREFIX}${shopId}`;
}

function isValidSnapshot(raw: unknown, shopId: string): raw is UpsellFeedbackSnapshot {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const cand = raw as Partial<UpsellFeedbackSnapshot>;
  return (
    cand.version === UPSELL_FEEDBACK_VERSION &&
    cand.shopId === shopId &&
    typeof cand.productStats === 'object' &&
    cand.productStats !== null &&
    typeof cand.categoryPairStats === 'object' &&
    cand.categoryPairStats !== null
  );
}

function cloneSnapshot(snap: UpsellFeedbackSnapshot): UpsellFeedbackSnapshot {
  return {
    version: snap.version,
    shopId: snap.shopId,
    revision: snap.revision,
    updatedAt: snap.updatedAt,
    productStats: Object.fromEntries(
      Object.entries(snap.productStats).map(([k, v]) => [k, { ...v }])
    ),
    categoryPairStats: Object.fromEntries(
      Object.entries(snap.categoryPairStats).map(([k, v]) => [k, { ...v }])
    ),
  };
}

function loadMirror(shopId: string): UpsellFeedbackSnapshot {
  try {
    if (typeof localStorage === 'undefined') return createEmptySnapshot(shopId);
    const raw = localStorage.getItem(getMirrorKey(shopId));
    if (!raw) return createEmptySnapshot(shopId);
    const parsed = JSON.parse(raw) as unknown;
    if (!isValidSnapshot(parsed, shopId)) {
      localStorage.removeItem(getMirrorKey(shopId));
      return createEmptySnapshot(shopId);
    }
    return parsed;
  } catch {
    return createEmptySnapshot(shopId);
  }
}

function saveMirror(shopId: string, snapshot: UpsellFeedbackSnapshot): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(getMirrorKey(shopId), JSON.stringify(snapshot));
  } catch {
    // Never disrupt POS flows
  }
}

function loadPendingQueue(shopId: string): PendingFeedbackItem[] {
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(getPendingKey(shopId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (item): item is PendingFeedbackItem =>
          Boolean(
            item &&
              typeof item === 'object' &&
              item.event &&
              typeof item.event.productId === 'string' &&
              typeof item.event.eventType === 'string' &&
              typeof item.event.eventId === 'string'
          )
      )
      .slice(-MAX_PENDING_EVENTS);
  } catch {
    return [];
  }
}

function savePendingQueue(shopId: string, queue: PendingFeedbackItem[]): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (queue.length === 0) {
      localStorage.removeItem(getPendingKey(shopId));
      return;
    }
    localStorage.setItem(getPendingKey(shopId), JSON.stringify(queue.slice(-MAX_PENDING_EVENTS)));
  } catch {
    // Never disrupt POS flows
  }
}

function getOrCreateState(shopId: string): FeedbackRuntimeState {
  let state = runtimeFeedbackStates.get(shopId);
  if (!state) {
    state = {
      snapshot: loadMirror(shopId),
      pendingQueue: loadPendingQueue(shopId),
      authoritativeLoaded: false,
      hydrationInFlight: null,
      flushInFlight: null,
      retryTimer: null,
      detachLifecycleListeners: null,
    };
    runtimeFeedbackStates.set(shopId, state);
  }
  return state;
}

function ensureLifecycleFlushListeners(shopId: string, state: FeedbackRuntimeState): void {
  if (state.detachLifecycleListeners) return;
  if (typeof window === 'undefined' && typeof document === 'undefined') return;

  const triggerFlush = (ignoreBackoff = false) => {
    const diskQueue = loadPendingQueue(shopId);
    state.pendingQueue = diskQueue;
    if (diskQueue.length === 0 || !state.lastGetIdToken) return;
    void flushPendingFeedbackEvents({
      shopId,
      getIdToken: state.lastGetIdToken,
      fetchImpl: state.lastFetchImpl ?? fetch,
      ignoreBackoff,
    });
  };

  const onVisibilityChange = () => {
    if (typeof document !== 'undefined' && document.visibilityState === 'hidden') {
      triggerFlush(false);
    }
  };

  const onPageHide = () => {
    triggerFlush(false);
  };

  const onOnline = () => {
    triggerFlush(true);
  };

  const onStorage = (ev: StorageEvent) => {
    if (ev.key === getPendingKey(shopId)) {
      state.pendingQueue = loadPendingQueue(shopId);
    } else if (ev.key === getMirrorKey(shopId)) {
      const diskSnap = loadMirror(shopId);
      if (
        diskSnap.revision > state.snapshot.revision ||
        diskSnap.updatedAt > state.snapshot.updatedAt
      ) {
        state.snapshot = diskSnap;
      }
    }
  };

  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('visibilitychange', onVisibilityChange);
  }
  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('online', onOnline);
    window.addEventListener('storage', onStorage);
  }

  state.detachLifecycleListeners = () => {
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
      document.removeEventListener('visibilitychange', onVisibilityChange);
    }
    if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('online', onOnline);
      window.removeEventListener('storage', onStorage);
    }
  };
}

function applyEventToSnapshot(
  snapshot: UpsellFeedbackSnapshot,
  event: UpsellFeedbackEventInput,
  now = Date.now()
): void {
  const productId = (event.productId || '').trim();
  if (!productId) return;

  if (!snapshot.productStats[productId]) {
    snapshot.productStats[productId] = createEmptyCounters(now);
  }
  const pStats = snapshot.productStats[productId];
  if (event.eventType === 'shown') pStats.shown += 1;
  else if (event.eventType === 'accepted') pStats.accepted += 1;
  else if (event.eventType === 'dismissed') pStats.dismissed += 1;
  else if (event.eventType === 'removed_after_add') pStats.removedAfterAdd += 1;
  pStats.lastUpdatedAt = now;

  const pKeys = Object.keys(snapshot.productStats);
  if (pKeys.length > MAX_FEEDBACK_PRODUCTS) {
    const keep = new Set(
      pKeys
        .sort(
          (a, b) =>
            (snapshot.productStats[b]?.lastUpdatedAt || 0) -
            (snapshot.productStats[a]?.lastUpdatedAt || 0)
        )
        .slice(0, MAX_FEEDBACK_PRODUCTS)
    );
    for (const k of pKeys) {
      if (!keep.has(k)) delete snapshot.productStats[k];
    }
  }

  const candCat = (event.categoryKey || '').trim().toLowerCase();
  if (candCat && Array.isArray(event.anchorCategoryKeys)) {
    for (const rawAnchor of event.anchorCategoryKeys) {
      const anchorCat = (rawAnchor || '').trim().toLowerCase();
      if (!anchorCat) continue;
      const pairKey = `${anchorCat}::${candCat}`;
      if (!snapshot.categoryPairStats[pairKey]) {
        snapshot.categoryPairStats[pairKey] = createEmptyCounters(now);
      }
      const cStats = snapshot.categoryPairStats[pairKey];
      if (event.eventType === 'shown') cStats.shown += 1;
      else if (event.eventType === 'accepted') cStats.accepted += 1;
      else if (event.eventType === 'dismissed') cStats.dismissed += 1;
      else if (event.eventType === 'removed_after_add') cStats.removedAfterAdd += 1;
      cStats.lastUpdatedAt = now;
    }
    const cKeys = Object.keys(snapshot.categoryPairStats);
    if (cKeys.length > MAX_FEEDBACK_PAIR_KEYS) {
      const keep = new Set(
        cKeys
          .sort(
            (a, b) =>
              (snapshot.categoryPairStats[b]?.lastUpdatedAt || 0) -
              (snapshot.categoryPairStats[a]?.lastUpdatedAt || 0)
          )
          .slice(0, MAX_FEEDBACK_PAIR_KEYS)
      );
      for (const k of cKeys) {
        if (!keep.has(k)) delete snapshot.categoryPairStats[k];
      }
    }
  }

  snapshot.updatedAt = now;
}

function enqueuePendingFeedback(
  shopId: string,
  state: FeedbackRuntimeState,
  event: UpsellFeedbackEventInput & { eventId: string },
  now = Date.now()
): void {
  const diskQueue = loadPendingQueue(shopId);
  if (diskQueue.some((item) => item.event.eventId === event.eventId)) {
    state.pendingQueue = diskQueue;
    return;
  }
  diskQueue.push({
    event,
    attempts: 0,
    nextAttemptAt: 0,
    queuedAt: now,
  });
  if (diskQueue.length > MAX_PENDING_EVENTS) {
    diskQueue.splice(0, diskQueue.length - MAX_PENDING_EVENTS);
  }
  state.pendingQueue = diskQueue;
  savePendingQueue(shopId, diskQueue);
}

function schedulePendingFlush(params: {
  shopId: string;
  getIdToken?: () => Promise<string | null>;
  fetchImpl: typeof fetch;
  delayMs: number;
}): void {
  const { shopId, getIdToken, fetchImpl, delayMs } = params;
  if (!getIdToken) return;
  const state = getOrCreateState(shopId);
  if (state.retryTimer || loadPendingQueue(shopId).length === 0) return;
  state.retryTimer = setTimeout(() => {
    state.retryTimer = null;
    void flushPendingFeedbackEvents({ shopId, getIdToken, fetchImpl });
  }, Math.max(50, delayMs));
}

export async function flushPendingFeedbackEvents(params: {
  shopId: string;
  getIdToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
  ignoreBackoff?: boolean;
}): Promise<{ flushedCount: number; remainingCount: number }> {
  const { shopId, getIdToken, fetchImpl = fetch, ignoreBackoff = false } = params;
  if (!shopId || !getIdToken) {
    return { flushedCount: 0, remainingCount: 0 };
  }

  const state = getOrCreateState(shopId);
  state.lastGetIdToken = getIdToken;
  state.lastFetchImpl = fetchImpl;
  ensureLifecycleFlushListeners(shopId, state);

  if (state.retryTimer) {
    clearTimeout(state.retryTimer);
    state.retryTimer = null;
  }
  if (state.flushInFlight) {
    await state.flushInFlight;
    const diskRemaining = loadPendingQueue(shopId);
    state.pendingQueue = diskRemaining;
    return { flushedCount: 0, remainingCount: diskRemaining.length };
  }

  const initialQueue = loadPendingQueue(shopId);
  state.pendingQueue = initialQueue;
  if (initialQueue.length === 0) {
    return { flushedCount: 0, remainingCount: 0 };
  }
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return { flushedCount: 0, remainingCount: initialQueue.length };
  }
  if (typeof fetchImpl !== 'function') {
    return { flushedCount: 0, remainingCount: initialQueue.length };
  }

  let flushedCount = 0;

  const removeCommittedIds = (committedIds: Set<string>): PendingFeedbackItem[] => {
    const latestDisk = loadPendingQueue(shopId);
    const remaining = latestDisk.filter((item) => !committedIds.has(item.event.eventId));
    state.pendingQueue = remaining;
    savePendingQueue(shopId, remaining);
    return remaining;
  };

  const markChunkRetry = (chunk: PendingFeedbackItem[]): number => {
    let maxBackoff = BASE_RETRY_MS;
    const retryNow = Date.now();
    const retryUpdates = new Map<string, { attempts: number; nextAttemptAt: number }>();
    for (const item of chunk) {
      const nextAttempts = item.attempts + 1;
      const backoff = Math.min(MAX_RETRY_MS, BASE_RETRY_MS * Math.pow(2, nextAttempts - 1));
      if (backoff > maxBackoff) maxBackoff = backoff;
      retryUpdates.set(item.event.eventId, {
        attempts: nextAttempts,
        nextAttemptAt: retryNow + backoff,
      });
    }
    const latestDisk = loadPendingQueue(shopId);
    const merged = latestDisk.map((item) => {
      const patch = retryUpdates.get(item.event.eventId);
      return patch ? { ...item, ...patch } : item;
    });
    state.pendingQueue = merged;
    savePendingQueue(shopId, merged);
    return maxBackoff;
  };

  const flushSingleLegacyFallback = async (
    token: string
  ): Promise<{ earliestNextDelayMs: number }> => {
    let earliestNextDelayMs = 0;
    while (true) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        break;
      }
      const currentDisk = loadPendingQueue(shopId);
      state.pendingQueue = currentDisk;
      if (currentDisk.length === 0) break;

      const head = currentDisk[0];
      const now = Date.now();
      if (!ignoreBackoff && head.nextAttemptAt > now) {
        earliestNextDelayMs = Math.max(100, head.nextAttemptAt - now);
        break;
      }
      try {
        const res = await fetchImpl('/api/upsell/feedback', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify(head.event),
        });
        if (res.ok || res.status === 400 || res.status === 403 || res.status === 404) {
          removeCommittedIds(new Set([head.event.eventId]));
          if (res.ok) flushedCount += 1;
          continue;
        }
        earliestNextDelayMs = markChunkRetry([head]);
        break;
      } catch {
        earliestNextDelayMs = markChunkRetry([head]);
        break;
      }
    }
    return { earliestNextDelayMs };
  };

  const run = (async () => {
    let token: string | null = null;
    try {
      token = await getIdToken();
    } catch {
      token = null;
    }
    if (!token) {
      if (loadPendingQueue(shopId).length > 0 && !(typeof navigator !== 'undefined' && navigator.onLine === false)) {
        schedulePendingFlush({
          shopId,
          getIdToken,
          fetchImpl,
          delayMs: BASE_RETRY_MS,
        });
      }
      return;
    }

    let earliestNextDelayMs = 0;

    while (true) {
      if (typeof navigator !== 'undefined' && navigator.onLine === false) {
        break;
      }
      const currentQueue = loadPendingQueue(shopId);
      state.pendingQueue = currentQueue;
      if (currentQueue.length === 0) break;

      const now = Date.now();
      const head = currentQueue[0];
      if (!ignoreBackoff && head.nextAttemptAt > now) {
        earliestNextDelayMs = Math.max(100, head.nextAttemptAt - now);
        break;
      }

      const chunk: PendingFeedbackItem[] = [];
      for (const item of currentQueue) {
        if (chunk.length >= MAX_FEEDBACK_BATCH_SIZE) break;
        if (!ignoreBackoff && item.nextAttemptAt > now) break;
        chunk.push(item);
      }
      if (chunk.length === 0) break;

      try {
        const res = await fetchImpl('/api/upsell/feedback/batch', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ events: chunk.map((item) => item.event) }),
        });

        if (res.status === 404) {
          // Graceful backward compatibility if batch route is unavailable
          const fallbackRes = await flushSingleLegacyFallback(token);
          earliestNextDelayMs = fallbackRes.earliestNextDelayMs;
          break;
        }

        // Remove only the committed eventIds on 2xx success or permanent payload/authorization rejection
        if (res.ok || res.status === 400 || res.status === 403) {
          removeCommittedIds(new Set(chunk.map((item) => item.event.eventId)));
          if (res.ok) flushedCount += chunk.length;
          continue;
        }

        // Transient error (401, 429, 5xx) -> keep in queue with backoff
        earliestNextDelayMs = markChunkRetry(chunk);
        break;
      } catch {
        earliestNextDelayMs = markChunkRetry(chunk);
        break;
      }
    }

    const remainingNow = loadPendingQueue(shopId);
    state.pendingQueue = remainingNow;
    if (
      earliestNextDelayMs > 0 &&
      remainingNow.length > 0 &&
      !(typeof navigator !== 'undefined' && navigator.onLine === false)
    ) {
      schedulePendingFlush({
        shopId,
        getIdToken,
        fetchImpl,
        delayMs: earliestNextDelayMs,
      });
    }
  })();

  state.flushInFlight = run;
  try {
    await run;
  } finally {
    if (state.flushInFlight === run) {
      state.flushInFlight = null;
    }
  }

  const finalQueue = loadPendingQueue(shopId);
  state.pendingQueue = finalQueue;
  return { flushedCount, remainingCount: finalQueue.length };
}

export function getPendingFeedbackQueueCount(shopId: string): number {
  if (!shopId) return 0;
  const state = getOrCreateState(shopId);
  const diskQueue = loadPendingQueue(shopId);
  state.pendingQueue = diskQueue;
  return diskQueue.length;
}

/**
 * Records POS upsell feedback signals (never blocking Sales Entry or checkout),
 * synchronously persisting unsent events to localStorage and batching HTTP uploads over 8s.
 */
export function recordUpsellFeedbackEvent(params: {
  shopId: string;
  productId: string;
  eventType: UpsellFeedbackEventType;
  eventId?: string;
  categoryKey?: string;
  anchorCategoryKeys?: string[];
  getIdToken?: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}): void {
  const {
    shopId,
    productId,
    eventType,
    eventId,
    categoryKey,
    anchorCategoryKeys,
    getIdToken,
    fetchImpl = fetch,
  } = params;
  if (!shopId || !productId) return;

  const resolvedEventId =
    typeof eventId === 'string' && eventId.trim().length >= 8
      ? eventId.trim()
      : generateFeedbackEventId();

  const event: UpsellFeedbackEventInput & { eventId: string } = {
    eventId: resolvedEventId,
    productId,
    eventType,
    categoryKey,
    anchorCategoryKeys,
  };

  try {
    const state = getOrCreateState(shopId);
    applyEventToSnapshot(state.snapshot, event);
    saveMirror(shopId, state.snapshot);
    enqueuePendingFeedback(shopId, state, event);

    if (!getIdToken) return;
    state.lastGetIdToken = getIdToken;
    state.lastFetchImpl = fetchImpl;
    ensureLifecycleFlushListeners(shopId, state);

    if (state.pendingQueue.length >= MAX_FEEDBACK_BATCH_SIZE) {
      void flushPendingFeedbackEvents({
        shopId,
        getIdToken,
        fetchImpl,
      });
      return;
    }

    schedulePendingFlush({
      shopId,
      getIdToken,
      fetchImpl,
      delayMs: FEEDBACK_BATCH_FLUSH_MS,
    });
  } catch {
    // Never block POS UI
  }
}

/**
 * Synchronous feedback recording helper for unit tests or immediate local updates.
 */
export function recordUpsellFeedbackSync(
  shopId: string,
  event: UpsellFeedbackEventInput
): void {
  if (!shopId || !event.productId) return;
  const state = getOrCreateState(shopId);
  applyEventToSnapshot(state.snapshot, event);
  saveMirror(shopId, state.snapshot);
}

export async function syncFeedbackWithBackend(params: {
  shopId: string;
  getIdToken: () => Promise<string | null>;
  fetchImpl?: typeof fetch;
}): Promise<void> {
  const { shopId, getIdToken, fetchImpl = fetch } = params;
  if (!shopId || !getIdToken) return;

  const state = getOrCreateState(shopId);
  state.lastGetIdToken = getIdToken;
  state.lastFetchImpl = fetchImpl;
  ensureLifecycleFlushListeners(shopId, state);

  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  if (state.hydrationInFlight) return state.hydrationInFlight;

  const run = (async () => {
    try {
      // Attempt to flush any queued offline/retry events first
      await flushPendingFeedbackEvents({
        shopId,
        getIdToken,
        fetchImpl,
        ignoreBackoff: true,
      });

      const token = await getIdToken();
      if (!token) return;
      const sinceQuery =
        state.authoritativeLoaded && state.snapshot.revision > 0
          ? `?sinceRevision=${encodeURIComponent(String(state.snapshot.revision))}`
          : '';
      const res = await fetchImpl(`/api/upsell/feedback${sinceQuery}`, {
        method: 'GET',
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) return;
      const body = (await res.json()) as {
        ok?: boolean;
        unchanged?: boolean;
        snapshot?: UpsellFeedbackSnapshot;
      };
      if (body?.ok && !body.unchanged && body.snapshot && isValidSnapshot(body.snapshot, shopId)) {
        const merged = cloneSnapshot(body.snapshot);
        // Preserve any still-unflushed local events on top of backend snapshot
        const remainingPending = loadPendingQueue(shopId);
        state.pendingQueue = remainingPending;
        for (const pending of remainingPending) {
          applyEventToSnapshot(merged, pending.event, pending.queuedAt);
        }
        state.snapshot = merged;
        state.authoritativeLoaded = true;
        saveMirror(shopId, state.snapshot);
      } else if (body?.ok && body.unchanged) {
        state.authoritativeLoaded = true;
      }
    } catch {
      // Safe fallback to local mirror
    }
  })();

  state.hydrationInFlight = run;
  try {
    await run;
  } finally {
    if (state.hydrationInFlight === run) {
      state.hydrationInFlight = null;
    }
  }
}

function computeDampenedCounterAdjustment(stats?: UpsellFeedbackCounters): number {
  if (!stats) return 0;
  const positive = stats.accepted;
  const negative = stats.dismissed + stats.removedAfterAdd * 1.25;
  const totalInteractions = positive + negative;
  if (totalInteractions <= 0) return 0;

  // Bayesian smoothed acceptance rate with neutral prior around 0.40 & sample dampening
  const priorPositive = 2;
  const priorTotal = 5;
  const posteriorRate = (positive + priorPositive) / (totalInteractions + priorTotal);
  const neutralRate = priorPositive / priorTotal; // 0.40
  const confidenceRamp = totalInteractions / (totalInteractions + 4);
  const rawShift = (posteriorRate - neutralRate) * 0.45 * confidenceRamp;
  return Math.max(-0.18, Math.min(0.22, rawShift));
}

/**
 * Returns a gentle, bounded Bayesian feedback adjustment in [-0.18, +0.22]
 * that softly rewards accepted items/pairs and gently dampens repeatedly dismissed ones
 * without ever overfitting or permanently banning any product or category.
 */
export function getUpsellFeedbackAdjustment(params: {
  shopId: string;
  candidateProductId: string;
  candidateCategoryKey?: string;
  anchorCategoryKeys?: string[];
}): number {
  const { shopId, candidateProductId, candidateCategoryKey, anchorCategoryKeys = [] } = params;
  if (!shopId || !candidateProductId) return 0;

  const state = getOrCreateState(shopId);
  const prodAdj = computeDampenedCounterAdjustment(
    state.snapshot.productStats[candidateProductId]
  );

  let catAdjSum = 0;
  let catMatches = 0;
  if (candidateCategoryKey && anchorCategoryKeys.length > 0) {
    for (const anchorCat of anchorCategoryKeys) {
      if (!anchorCat) continue;
      const pairStats = state.snapshot.categoryPairStats[`${anchorCat}::${candidateCategoryKey}`];
      if (pairStats) {
        catAdjSum += computeDampenedCounterAdjustment(pairStats);
        catMatches += 1;
      }
    }
  }

  const catAdj = catMatches > 0 ? (catAdjSum / catMatches) * 0.5 : 0;
  return Math.max(-0.18, Math.min(0.22, Math.round((prodAdj + catAdj) * 1000) / 1000));
}

export function evictFeedbackMemoryStateForTest(shopId: string): void {
  const existing = runtimeFeedbackStates.get(shopId);
  if (existing) {
    if (existing.retryTimer) {
      clearTimeout(existing.retryTimer);
    }
    if (existing.detachLifecycleListeners) {
      existing.detachLifecycleListeners();
    }
    runtimeFeedbackStates.delete(shopId);
  }
}

export function resetUpsellFeedbackStore(shopId?: string): void {
  if (shopId) {
    const existing = runtimeFeedbackStates.get(shopId);
    if (existing?.retryTimer) {
      clearTimeout(existing.retryTimer);
    }
    if (existing?.detachLifecycleListeners) {
      existing.detachLifecycleListeners();
    }
    runtimeFeedbackStates.delete(shopId);
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.removeItem(getMirrorKey(shopId));
        localStorage.removeItem(getPendingKey(shopId));
      }
    } catch {
      // Ignore storage errors
    }
    return;
  }
  for (const existing of runtimeFeedbackStates.values()) {
    if (existing.retryTimer) {
      clearTimeout(existing.retryTimer);
    }
    if (existing.detachLifecycleListeners) {
      existing.detachLifecycleListeners();
    }
  }
  runtimeFeedbackStates.clear();
}
