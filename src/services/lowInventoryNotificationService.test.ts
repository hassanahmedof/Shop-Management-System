// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscordLowInventoryNotificationPayload } from '../../shared/discordSchema';
import type { Product, Supplier } from '../types/shop';
import {
  __resetDiscordQueueMemoryForTest,
  flushDiscordNotificationQueue,
  getDiscordQueueJobs,
  getDiscordQueueStats,
  retryFailedDiscordNotifications,
} from './discordNotificationService';
import {
  __resetLowInventoryMonitorForTest,
  computeLowInventoryDedupeId,
  computeReliableSuggestedOrderQty,
  evaluateLowInventoryStateTransitions,
  flushPendingLowInventoryNotifications,
  scheduleLowInventoryEvaluation,
  seedLowInventoryBaseline,
} from './lowInventoryNotificationService';

const authState = vi.hoisted(() => ({
  currentUser: {
    uid: 'shop_owner_1',
    getIdToken: vi.fn(async () => 'owner-id-token'),
  } as { uid: string; getIdToken: ReturnType<typeof vi.fn> } | null,
}));

vi.mock('../lib/firebase', () => ({
  auth: {
    get currentUser() {
      return authState.currentUser;
    },
  },
}));

vi.mock('firebase/auth', () => ({
  onAuthStateChanged: () => () => {},
}));

function makeSupplier(overrides: Partial<Supplier> = {}): Supplier {
  return {
    id: overrides.id ?? 'sup_1',
    ownerUid: 'shop_owner_1',
    name: overrides.name ?? 'Al-Noor Distributors',
    phone: overrides.phone ?? '0300-1234567',
    address: overrides.address ?? 'Main Market, Lahore',
    email: overrides.email ?? 'orders@alnoor.pk',
    totalPurchased: 0,
    totalPaid: 0,
    outstandingBalance: 0,
    notes: '',
    ...overrides,
  };
}

function makeProduct(
  overrides: Partial<Product> & { sku?: string } = {}
): Product & { sku?: string } {
  return {
    id: overrides.id ?? 'prod_1',
    ownerUid: 'shop_owner_1',
    name: overrides.name ?? 'Pampers Active Baby Medium',
    categoryId: 'cat_baby',
    categoryName: 'Baby Care',
    brandId: 'brand_pampers',
    brandName: overrides.brandName ?? 'Pampers',
    purchasePrice: 800,
    salePrice: 950,
    wholesalePrice: 900,
    currentStock: overrides.currentStock ?? 20,
    minStockLevel: overrides.minStockLevel ?? 5,
    maxStockLevel: overrides.maxStockLevel ?? 50,
    unit: overrides.unit ?? 'Pack',
    baseUnit: overrides.baseUnit ?? 'Pack',
    supplierId: overrides.supplierId ?? 'sup_1',
    supplierName: overrides.supplierName ?? 'Al-Noor Distributors',
    expiryDate: '',
    profitMarginPct: 15.79,
    isActive: overrides.isActive ?? true,
    ...(overrides.sku ? { sku: overrides.sku } : {}),
    ...overrides,
  };
}

describe('lowInventoryNotificationService + discordNotificationService integration', () => {
  let fetchMock: ReturnType<typeof vi.fn>;
  let postedPayloads: DiscordLowInventoryNotificationPayload[];

  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    __resetLowInventoryMonitorForTest();
    __resetDiscordQueueMemoryForTest();
    authState.currentUser = {
      uid: 'shop_owner_1',
      getIdToken: vi.fn(async () => 'owner-id-token'),
    };
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => true,
    });

    postedPayloads = [];
    fetchMock = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      if (init?.body && typeof init.body === 'string') {
        postedPayloads.push(JSON.parse(init.body) as DiscordLowInventoryNotificationPayload);
      }
      return new Response(
        JSON.stringify({ ok: true, sent: true, statusCode: 200, messageId: 'msg_123' }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });
    vi.stubGlobal('fetch', fetchMock);
  });

  afterEach(() => {
    __resetLowInventoryMonitorForTest();
    __resetDiscordQueueMemoryForTest();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it('combines multiple products reaching/falling below minStockLevel into ONE Discord notification with full product, supplier, contact, and replenishment details', async () => {
    const sup1 = makeSupplier({
      id: 'sup_1',
      name: 'Al-Noor Distributors',
      phone: '0300-1112233',
      email: 'restock@alnoor.pk',
      address: 'Shahrah-e-Quaid, Lahore',
    });
    const sup2 = makeSupplier({
      id: 'sup_2',
      name: 'Karachi Hygiene Co',
      phone: '0321-9988776',
      email: undefined,
      address: '',
    });

    const p1 = makeProduct({
      id: 'prod_1',
      name: 'Pampers Baby Dry L',
      brandName: 'Pampers',
      sku: 'PAM-BD-L',
      currentStock: 12,
      minStockLevel: 5,
      maxStockLevel: 30,
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Al-Noor Distributors',
    });
    const p2 = makeProduct({
      id: 'prod_2',
      name: 'Always Ultra Thin',
      brandName: 'Always',
      currentStock: 8,
      minStockLevel: 4,
      maxStockLevel: 0, // No reliable target stock
      baseUnit: 'Box',
      supplierId: 'sup_2',
      supplierName: 'Karachi Hygiene Co',
    });
    const p3 = makeProduct({
      id: 'prod_3',
      name: 'Healthy Item',
      currentStock: 25,
      minStockLevel: 5,
      maxStockLevel: 50,
    });

    // Establish initial baseline (simulates initial Firestore settlement)
    scheduleLowInventoryEvaluation('shop_owner_1', [p1, p2, p3], [sup1, sup2], {
      debounceMs: 500,
    });
    await vi.advanceTimersByTimeAsync(10);
    expect(fetchMock).not.toHaveBeenCalled();

    // Two products cross below minimum in quick succession (e.g., multi-item sale + stock adjustment)
    const p1Low = { ...p1, currentStock: 5 }; // reached minStockLevel exactly
    scheduleLowInventoryEvaluation('shop_owner_1', [p1Low, p2, p3], [sup1, sup2], {
      debounceMs: 500,
    });
    await vi.advanceTimersByTimeAsync(100);

    const p2Low = { ...p2, currentStock: 0 }; // fell out of stock
    scheduleLowInventoryEvaluation('shop_owner_1', [p1Low, p2Low, p3], [sup1, sup2], {
      debounceMs: 500,
    });

    // Critical performance check: nothing posted synchronously before debounce/async drain
    expect(fetchMock).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(600);

    // Must be ONE combined notification, NOT two separate calls
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(postedPayloads).toHaveLength(1);

    const sent = postedPayloads[0];
    expect(sent.type).toBe('low_inventory');
    expect(sent.totalAffectedCount).toBe(2);
    expect(sent.items).toHaveLength(2);

    // Urgent out-of-stock p2 sorted first, then p1
    const itemOut = sent.items.find((i) => i.productId === 'prod_2')!;
    const itemLow = sent.items.find((i) => i.productId === 'prod_1')!;

    expect(itemLow).toMatchObject({
      productId: 'prod_1',
      productName: 'Pampers Baby Dry L',
      brandName: 'Pampers',
      sku: 'PAM-BD-L',
      currentStock: 5,
      minStockLevel: 5,
      maxStockLevel: 30,
      unit: 'Pack',
      suggestedOrderQty: 25, // 30 - 5
      supplierName: 'Al-Noor Distributors',
      supplierPhone: '0300-1112233',
      supplierEmail: 'restock@alnoor.pk',
      supplierAddress: 'Shahrah-e-Quaid, Lahore',
    });
    expect(itemLow.replenishmentMessage).toContain('Al-Noor Distributors');
    expect(itemLow.replenishmentMessage).toContain('Pampers Baby Dry L');
    expect(itemLow.replenishmentMessage).toContain('SKU: PAM-BD-L');
    expect(itemLow.replenishmentMessage).toContain('25 Pack');

    // p2 has no SKU and no reliable target stock (maxStockLevel === 0)
    expect(itemOut.sku).toBeUndefined();
    expect(itemOut.suggestedOrderQty).toBeUndefined();
    expect(itemOut.supplierName).toBe('Karachi Hygiene Co');
    expect(itemOut.supplierPhone).toBe('0321-9988776');
    expect(itemOut.replenishmentMessage).toContain('Please confirm restock qty');
    expect(itemOut.replenishmentMessage).not.toContain('Order qty:');
  });

  it('computes suggestedOrderQty strictly when maxStockLevel is reliable', () => {
    expect(
      computeReliableSuggestedOrderQty(
        makeProduct({ currentStock: 3, minStockLevel: 5, maxStockLevel: 20 })
      )
    ).toBe(17);
    expect(
      computeReliableSuggestedOrderQty(
        makeProduct({ currentStock: -2, minStockLevel: 5, maxStockLevel: 20 })
      )
    ).toBe(20);
    // Unreliable targets -> undefined
    expect(
      computeReliableSuggestedOrderQty(
        makeProduct({ currentStock: 3, minStockLevel: 5, maxStockLevel: 0 })
      )
    ).toBeUndefined();
    expect(
      computeReliableSuggestedOrderQty(
        makeProduct({ currentStock: 3, minStockLevel: 5, maxStockLevel: 5 })
      )
    ).toBeUndefined();
    expect(
      computeReliableSuggestedOrderQty(
        makeProduct({ currentStock: 10, minStockLevel: 12, maxStockLevel: 8 })
      )
    ).toBeUndefined();
  });

  it('prevents duplicates across subsequent sales, reloads, and syncs, and allows a new alert only after replenishment above minimum', async () => {
    const sup = makeSupplier();
    const initial = makeProduct({
      id: 'prod_cycle',
      currentStock: 10,
      minStockLevel: 5,
      maxStockLevel: 30,
    });

    seedLowInventoryBaseline('shop_owner_1', [initial]);

    // 1. Sale drops stock 10 -> 4 (triggers alert episode 1)
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...initial, currentStock: 4 }], [sup], {
      debounceMs: 200,
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(postedPayloads).toHaveLength(1);
    const firstDedupeId = postedPayloads[0].dedupeId;

    // 2. Subsequent sale drops stock 4 -> 2 -> MUST NOT re-notify
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...initial, currentStock: 2 }], [sup], {
      debounceMs: 200,
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(postedPayloads).toHaveLength(1);

    // 3. Simulated browser reload / memory reset (localStorage persisted) -> MUST NOT re-notify
    __resetLowInventoryMonitorForTest();
    __resetDiscordQueueMemoryForTest();
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...initial, currentStock: 2 }], [sup], {
      debounceMs: 200,
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(postedPayloads).toHaveLength(1);

    // 4. Replenishment purchase brings stock 2 -> 25 (> minStockLevel 5) -> resets episode, no alert
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...initial, currentStock: 25 }], [sup], {
      debounceMs: 200,
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(postedPayloads).toHaveLength(1);

    // 5. Later sales drop stock 25 -> 5 (<= minStockLevel 5) -> MUST send NEW notification!
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...initial, currentStock: 5 }], [sup], {
      debounceMs: 200,
    });
    await vi.advanceTimersByTimeAsync(300);
    expect(postedPayloads).toHaveLength(2);
    expect(postedPayloads[1].dedupeId).not.toBe(firstDedupeId);
  });

  it('cancels buffered alert if sale cancellation / purchase replenishes product before debounce flush', async () => {
    const sup = makeSupplier();
    const p = makeProduct({ id: 'prod_fast_undo', currentStock: 10, minStockLevel: 5 });
    seedLowInventoryBaseline('shop_owner_1', [p]);

    // Drops below min
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...p, currentStock: 3 }], [sup], {
      debounceMs: 500,
    });
    await vi.advanceTimersByTimeAsync(50);

    // Quickly undone/cancelled back above min before debounce fires
    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...p, currentStock: 10 }], [sup], {
      debounceMs: 500,
    });
    await vi.advanceTimersByTimeAsync(600);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(postedPayloads).toHaveLength(0);
  });

  it('monitors offline/closed-tab staff sync reconciliation, purchase reversals, stock adjustments, and ignores inactive or zero-min products', async () => {
    const sup = makeSupplier();
    const pSale = makeProduct({ id: 'p_sale', currentStock: 12, minStockLevel: 5 });
    const pStaffOffline = makeProduct({ id: 'p_staff', currentStock: 9, minStockLevel: 4 });
    const pInactive = makeProduct({
      id: 'p_inactive',
      currentStock: 10,
      minStockLevel: 5,
      isActive: true,
    });
    const pNoMin = makeProduct({ id: 'p_nomin', currentStock: 5, minStockLevel: 0 });

    seedLowInventoryBaseline('shop_owner_1', [pSale, pStaffOffline, pInactive, pNoMin]);

    // Closed tab simulation: reset memory, then reopen and reconcile synced staff sale + adjustment + inactive
    __resetLowInventoryMonitorForTest();
    scheduleLowInventoryEvaluation(
      'shop_owner_1',
      [
        { ...pSale, currentStock: 3 }, // stock adjustment / sale
        { ...pStaffOffline, currentStock: 4 }, // offline staff sale reconciled to owner ledger
        { ...pInactive, currentStock: 0, isActive: false }, // deactivated -> ignored
        { ...pNoMin, currentStock: 0 }, // minStockLevel === 0 -> ignored
      ],
      [sup],
      { debounceMs: 250 }
    );
    await vi.advanceTimersByTimeAsync(350);

    expect(postedPayloads).toHaveLength(1);
    const ids = postedPayloads[0].items.map((i) => i.productId).sort();
    expect(ids).toEqual(['p_sale', 'p_staff']);
  });

  it('handles Discord webhook failures (500/429/offline/503) via existing retry queue without losing or duplicating alerts', async () => {
    const sup = makeSupplier();
    const p = makeProduct({ id: 'prod_retry', currentStock: 10, minStockLevel: 5 });
    seedLowInventoryBaseline('shop_owner_1', [p]);

    let callCount = 0;
    fetchMock.mockImplementation(async (_url: RequestInfo | URL, init?: RequestInit) => {
      callCount += 1;
      if (callCount === 1) {
        return new Response(
          JSON.stringify({ ok: false, sent: false, code: 'DISCORD_RATE_LIMITED', retryable: true, retryAfterMs: 1200 }),
          { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }
        );
      }
      if (callCount === 2) {
        throw new Error('Temporary network outage');
      }
      if (init?.body && typeof init.body === 'string') {
        postedPayloads.push(JSON.parse(init.body) as DiscordLowInventoryNotificationPayload);
      }
      return new Response(JSON.stringify({ ok: true, sent: true, statusCode: 200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...p, currentStock: 2 }], [sup], {
      debounceMs: 150,
    });
    await vi.advanceTimersByTimeAsync(250);

    // Attempt 1 hit 429 -> stays pending in queue
    expect(callCount).toBe(1);
    expect(getDiscordQueueStats('shop_owner_1').pending).toBe(1);

    // Attempt 2 hits network error -> still pending, rescheduled
    await vi.advanceTimersByTimeAsync(3600);
    expect(callCount).toBe(2);
    expect(getDiscordQueueStats('shop_owner_1').pending).toBe(1);

    // Attempt 3 succeeds after backoff
    await vi.advanceTimersByTimeAsync(11_000);
    expect(callCount).toBe(3);
    expect(postedPayloads).toHaveLength(1);
    expect(getDiscordQueueStats('shop_owner_1').completed).toBe(1);
    expect(getDiscordQueueStats('shop_owner_1').pending).toBe(0);

    // Flushing queue again must NOT re-send delivered alert
    await flushDiscordNotificationQueue();
    expect(callCount).toBe(3);
  });

  it('queues offline alerts locally and delivers once on network recovery, plus supports manual retry after 503 missing webhook', async () => {
    const sup = makeSupplier();
    const p1 = makeProduct({ id: 'prod_offline', currentStock: 10, minStockLevel: 5 });
    seedLowInventoryBaseline('shop_owner_1', [p1]);

    // Simulate offline when product crosses low
    let online = false;
    Object.defineProperty(window.navigator, 'onLine', {
      configurable: true,
      get: () => online,
    });

    scheduleLowInventoryEvaluation('shop_owner_1', [{ ...p1, currentStock: 1 }], [sup], {
      debounceMs: 100,
    });
    await vi.advanceTimersByTimeAsync(200);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(getDiscordQueueJobs('shop_owner_1')).toHaveLength(1);
    expect(getDiscordQueueJobs('shop_owner_1')[0].status).toBe('pending');

    // Webhook initially not configured on server (503) when coming online
    fetchMock.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          sent: false,
          skipped: true,
          code: 'DISCORD_WEBHOOK_NOT_CONFIGURED',
          error: 'DISCORD_WEBHOOK_URL is not configured.',
        }),
        { status: 503, headers: { 'Content-Type': 'application/json' } }
      )
    );
    online = true;
    window.dispatchEvent(new Event('online'));
    await vi.advanceTimersByTimeAsync(50);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(getDiscordQueueStats('shop_owner_1').failed).toBe(1);

    // Owner configures webhook and retries failed notifications -> succeeds once
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, sent: true, statusCode: 200 }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    );
    await retryFailedDiscordNotifications('shop_owner_1');
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(getDiscordQueueStats('shop_owner_1').completed).toBe(1);
  });

  it('produces identical deterministic dedupeId across devices for concurrent identical episodes and flushes on pagehide', async () => {
    const d1 = computeLowInventoryDedupeId([
      { productId: 'b', episodeSeq: 2 },
      { productId: 'a', episodeSeq: 1 },
    ]);
    const d2 = computeLowInventoryDedupeId([
      { productId: 'a', episodeSeq: 1 },
      { productId: 'b', episodeSeq: 2 },
    ]);
    expect(d1).toBe(d2);
    expect(d1.length).toBeLessThan(60);

    // New product added while already initialized triggers on pagehide even before debounce expires
    const sup = makeSupplier();
    seedLowInventoryBaseline('shop_owner_1', []);
    const pNewLow = makeProduct({ id: 'prod_new_low', currentStock: 2, minStockLevel: 5 });
    scheduleLowInventoryEvaluation('shop_owner_1', [pNewLow], [sup], { debounceMs: 5000 });

    flushPendingLowInventoryNotifications('shop_owner_1');
    await vi.advanceTimersByTimeAsync(20);
    expect(postedPayloads).toHaveLength(1);
    expect(postedPayloads[0].items[0].productId).toBe('prod_new_low');

    // Re-evaluating directly shows episodeSeq recorded in persisted state
    const secondPass = evaluateLowInventoryStateTransitions('shop_owner_1', [pNewLow]);
    expect(secondPass).toEqual([]);
  });
});
