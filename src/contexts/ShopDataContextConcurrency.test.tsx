import { act, render, waitFor } from '@testing-library/react';
import { getDocs } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { StockAdjustment, SupplierCredit, WebsiteOrderItem } from '../types/shop';
import { computeDashboardSummary } from '../utils/analytics';

const state = vi.hoisted(() => ({
  authValue: {
    user: { uid: 'owner_a' } as { uid: string } | null,
    sessionRole: 'owner' as 'owner' | 'sales_staff' | null,
    shopId: 'shop_A' as string | null,
    initializingShop: false,
    shopReady: true,
    staffProfile: null,
  },
  snapshotSubs: [] as Array<{
    path: string;
    constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
    onNext: (snap: {
      empty: boolean;
      exists?: () => boolean;
      metadata: { fromCache: boolean };
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
      data?: () => Record<string, unknown>;
    }) => void;
    onError?: (error: unknown) => void;
    unsub: ReturnType<typeof vi.fn>;
  }>,
  fetchAllStockAdjustmentsImpl: vi.fn<
    (shopId: string) => Promise<StockAdjustment[]>
  >(async () => []),
  fetchDateRangeImpl: vi.fn<
    (shopId: string, colName: string) => Promise<Array<{ id: string }>>
  >(async () => []),
  invalidateStockAdjustmentsCacheMock: vi.fn(),
  resetShopInitializationCacheMock: vi.fn(),
}));

vi.mock('./AuthContext', () => ({
  useAuth: () => state.authValue,
}));

vi.mock('../lib/firebase', () => ({
  db: { __mockDb: true },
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

vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  }),
  doc: (_db: unknown, ...segments: string[]) => ({
    __type: 'doc',
    path: segments.join('/'),
  }),
  where: (field: string, op: string, value: unknown) => ({ __type: 'where', field, op, value }),
  orderBy: (field: string, dir = 'asc') => ({ __type: 'orderBy', field, dir }),
  limit: (countVal: number) => ({ __type: 'limit', count: countVal }),
  query: (
    ref: { path: string },
    ...constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>
  ) => ({
    __type: 'query',
    path: ref.path,
    constraints,
  }),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => ({}) })),
  getDocs: vi.fn(async () => ({ empty: true, docs: [] })),
  onSnapshot: vi.fn(
    (
      target: {
        path: string;
        constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
      },
      onNext: (snap: {
        empty: boolean;
        exists?: () => boolean;
        metadata: { fromCache: boolean };
        docs: Array<{ id: string; data: () => Record<string, unknown> }>;
        data?: () => Record<string, unknown>;
      }) => void,
      onError?: (error: unknown) => void
    ) => {
      const unsub = vi.fn();
      state.snapshotSubs.push({
        path: target.path,
        constraints: target.constraints || [],
        onNext,
        onError,
        unsub,
      });
      return unsub;
    }
  ),
}));

vi.mock('../services/offlineSyncService', () => ({
  isNetworkOrOfflineError: () => false,
  loadCachedOwnerCatalog: () => null,
  loadCachedStaffCatalog: () => [],
  loadCachedStaffSales: () => [],
  saveCachedOwnerCatalog: vi.fn(),
  saveCachedStaffCatalog: vi.fn(),
  saveCachedStaffSales: vi.fn(),
}));

vi.mock('../services/shopBase', () => ({
  ensureProductsActiveStatus: vi.fn(async () => 0),
}));

vi.mock('../services/shopInitService', () => ({
  recordBackupSnapshot: vi.fn(async () => undefined),
  resetShopInitializationCache: (uid?: string, shopId?: string) =>
    state.resetShopInitializationCacheMock(uid, shopId),
}));

vi.mock('../services/catalogBackfillService', () => ({
  ensureDefaultBrands: vi.fn(async () => false),
  ensureDefaultCategories: vi.fn(async () => false),
  ensureDefaultProductTemplates: vi.fn(async () => false),
}));

vi.mock('../services/staffService', () => ({
  ensureUsernameStaffLookupIndexes: vi.fn(async () => 0),
  reconcileStaffSaleToOwnerLedger: vi.fn(async () => undefined),
}));

vi.mock('../services/catalogIntelligenceService', () => ({
  scheduleCatalogIntelligenceBuild: vi.fn(),
}));

vi.mock('../services/productSearchService', () => ({
  reconcileSearchableProducts: vi.fn(async () => ({ signature: 's', total: 0 })),
  reconcileSearchableStaffCatalog: vi.fn(async () => ({ signature: 's', total: 0 })),
}));

vi.mock('../services/upsellCooccurrenceService', () => ({
  isSaleHandledIncrementally: () => true,
  syncCooccurrenceWithBackend: vi.fn(async () => undefined),
}));

vi.mock('../services/lowInventoryNotificationService', () => ({
  flushPendingLowInventoryNotifications: vi.fn(async () => undefined),
  scheduleLowInventoryEvaluation: vi.fn(),
}));

vi.mock('../services/upsellFeedbackService', () => ({
  syncFeedbackWithBackend: vi.fn(async () => undefined),
}));

vi.mock('../services/websiteOrderService', () => ({
  syncStorefrontMeta: vi.fn(async () => undefined),
}));

vi.mock('../services/catalogProjectionService', () => ({
  computeAllowedStaffUidsFromList: () => [],
  computePendingReservationsFromOrders: () => ({}),
  flushPendingCatalogProjectionRetries: vi.fn(async () => undefined),
  probeStorefrontCatalogEnabled: vi.fn(async () => false),
  setCachedCatalogProjectionContext: vi.fn(),
  syncCatalogProjectionsForStaffChange: vi.fn(async () => undefined),
}));

vi.mock('../services/historyPaginationService', async () => {
  const actual = await vi.importActual<typeof import('../services/historyPaginationService')>(
    '../services/historyPaginationService'
  );
  return {
    ...actual,
    fetchAllStockAdjustmentsForExport: (shopId: string) =>
      state.fetchAllStockAdjustmentsImpl(shopId),
    invalidateStockAdjustmentsCache: (shopId?: string) =>
      state.invalidateStockAdjustmentsCacheMock(shopId),
  };
});

vi.mock('../services/ledgerQueryService', async () => {
  const actual = await vi.importActual<typeof import('../services/ledgerQueryService')>(
    '../services/ledgerQueryService'
  );
  return {
    ...actual,
    fetchShopLifetimeKPIs: vi.fn(async () => null),
    fetchDateRangeCollection: (shopId: string, colName: string) =>
      state.fetchDateRangeImpl(shopId, colName),
    fetchSupplierCreditsInRangeByStatus: vi.fn(async () => []),
    verifyCollectionDateCompleteness: vi.fn(async () => ({
      allComplete: true,
      checkedAt: '2026-12-01T00:00:00Z',
      collections: {
        sales: { allCount: 0, datedCount: 0, missingCount: 0 },
        saleItems: { allCount: 0, datedCount: 0, missingCount: 0 },
        purchases: { allCount: 0, datedCount: 0, missingCount: 0 },
        purchaseItems: { allCount: 0, datedCount: 0, missingCount: 0 },
        expenses: { allCount: 0, datedCount: 0, missingCount: 0 },
        stockMovements: { allCount: 0, datedCount: 0, missingCount: 0 },
      },
    })),
  };
});

import { ShopDataProvider, useShopData } from './ShopDataContext';

let latestShopData: ReturnType<typeof useShopData> | null = null;

function Harness() {
  latestShopData = useShopData();
  return <div data-testid="count">{latestShopData.stockAdjustments.length}</div>;
}

function makeAdjustment(shopId: string, id: string, date = '2026-11-01'): StockAdjustment {
  return {
    id,
    ownerUid: shopId,
    productId: 'p1',
    productName: 'Test Item',
    adjustmentType: 'damaged',
    quantity: 1,
    previousStock: 10,
    newStock: 9,
    totalCost: 50,
    adjustmentDate: date,
    reason: 'Damaged',
    notes: '',
  };
}

function emitLiveStockAdjustments(shopId: string, rows: StockAdjustment[]) {
  const sub = [...state.snapshotSubs]
    .reverse()
    .find((s) => s.path === `shops/${shopId}/stockAdjustments`);
  if (!sub) throw new Error(`Missing stockAdjustments listener for ${shopId}`);
  sub.onNext({
    empty: rows.length === 0,
    metadata: { fromCache: false },
    docs: rows.map((r) => ({
      id: r.id,
      data: () => r as unknown as Record<string, unknown>,
    })),
  });
}

describe('ShopDataContext shop-switch concurrency & supplierCredits completeness', () => {
  beforeEach(() => {
    latestShopData = null;
    state.snapshotSubs = [];
    state.authValue = {
      user: { uid: 'owner_a' },
      sessionRole: 'owner',
      shopId: 'shop_A',
      initializingShop: false,
      shopReady: true,
      staffProfile: null,
    };
    state.fetchAllStockAdjustmentsImpl.mockReset();
    state.fetchAllStockAdjustmentsImpl.mockResolvedValue([]);
    state.fetchDateRangeImpl.mockReset();
    state.fetchDateRangeImpl.mockResolvedValue([]);
    state.invalidateStockAdjustmentsCacheMock.mockClear();
    state.resetShopInitializationCacheMock.mockClear();
  });

  it('drops late shop_A stockAdjustments & date-range results after switching to shop_B while allowing shop_B loads cleanly', async () => {
    const { rerender } = render(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(
        state.snapshotSubs.some((s) => s.path === 'shops/shop_A/stockAdjustments')
      ).toBe(true);
    });

    // Simulate 100 live adjustments on shop_A so stockAdjustmentsHasMore becomes true
    const fullPageA = Array.from({ length: 100 }, (_, i) =>
      makeAdjustment('shop_A', `adj_live_A_${i}`)
    );
    await act(async () => {
      emitLiveStockAdjustments('shop_A', fullPageA);
    });

    // Defer shop_A full adjustment load & range load
    let resolveStaleAdj!: (rows: StockAdjustment[]) => void;
    const staleAdjPromise = new Promise<StockAdjustment[]>((res) => {
      resolveStaleAdj = res;
    });
    let resolveStaleRange!: (rows: Array<{ id: string }>) => void;
    const staleRangePromise = new Promise<Array<{ id: string }>>((res) => {
      resolveStaleRange = res;
    });

    state.fetchAllStockAdjustmentsImpl.mockImplementation((targetShopId: string) => {
      if (targetShopId === 'shop_A') return staleAdjPromise;
      return Promise.resolve([
        makeAdjustment('shop_B', 'adj_live_B_0'),
        makeAdjustment('shop_B', 'adj_hist_B_1', '2024-01-01'),
      ]);
    });
    state.fetchDateRangeImpl.mockImplementation((targetShopId: string) => {
      if (targetShopId === 'shop_A') return staleRangePromise;
      return Promise.resolve([{ id: 'sale_hist_B' }]);
    });

    let pendingAdjCall!: Promise<void>;
    let pendingRangeCall!: Promise<void>;
    await act(async () => {
      pendingAdjCall = latestShopData!.ensureAllStockAdjustmentsLoaded();
      pendingRangeCall = latestShopData!.ensureDateRangeLoaded('2024-01-01', '2024-01-31', ['sales']);
    });

    // Switch active shop from shop_A -> shop_B before shop_A promises settle
    state.authValue = {
      user: { uid: 'owner_b' },
      sessionRole: 'owner',
      shopId: 'shop_B',
      initializingShop: false,
      shopReady: true,
      staffProfile: null,
    };
    rerender(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(
        state.snapshotSubs.some((s) => s.path === 'shops/shop_B/stockAdjustments')
      ).toBe(true);
    });

    // Now resolve stale shop_A responses AFTER switching to shop_B
    await act(async () => {
      resolveStaleAdj([makeAdjustment('shop_A', 'adj_stale_A', '2024-02-01')]);
      resolveStaleRange([{ id: 'sale_stale_A' }]);
      await pendingAdjCall;
      await pendingRangeCall;
    });

    // Stale shop_A records must NEVER enter shop_B state
    expect(latestShopData?.stockAdjustments.some((a) => a.id === 'adj_stale_A')).toBe(false);
    expect(latestShopData?.sales.some((s) => s.id === 'sale_stale_A')).toBe(false);

    // shop_B normal loads work cleanly afterwards
    const fullPageB = Array.from({ length: 100 }, (_, i) =>
      makeAdjustment('shop_B', `adj_live_B_${i}`)
    );
    await act(async () => {
      emitLiveStockAdjustments('shop_B', fullPageB);
    });

    await act(async () => {
      await latestShopData!.ensureAllStockAdjustmentsLoaded();
      await latestShopData!.ensureDateRangeLoaded('2024-01-01', '2024-01-31', ['sales']);
    });

    expect(latestShopData?.stockAdjustments.some((a) => a.id === 'adj_hist_B_1')).toBe(true);
    expect(latestShopData?.stockAdjustments.some((a) => a.id === 'adj_stale_A')).toBe(false);
    expect(latestShopData?.sales.some((s) => s.id === 'sale_hist_B')).toBe(true);
    expect(latestShopData?.sales.some((s) => s.id === 'sale_stale_A')).toBe(false);
  });

  it('keeps supplierCredits listener bounded to open statuses without limit() or date cutoffs so older open credits stay in availableSupplierCredits', async () => {
    render(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(
        state.snapshotSubs.some((s) => s.path === 'shops/shop_A/supplierCredits')
      ).toBe(true);
    });

    const creditSub = state.snapshotSubs.find(
      (s) => s.path === 'shops/shop_A/supplierCredits'
    )!;
    const whereStatus = creditSub.constraints.find(
      (c) => c.__type === 'where' && c.field === 'status'
    );
    const whereDate = creditSub.constraints.find(
      (c) => c.__type === 'where' && c.field === 'creditDate'
    );
    const limitConstraint = creditSub.constraints.find((c) => c.__type === 'limit');

    expect(whereStatus).toMatchObject({ op: 'in', value: ['available', 'partial'] });
    expect(whereDate).toBeUndefined();
    expect(limitConstraint).toBeUndefined();

    // Emit open credits older than 90 days alongside partial credit
    const oldOpenCredits: SupplierCredit[] = [
      {
        id: 'sc_old_avail',
        ownerUid: 'shop_A',
        creditNumber: 'SC-1',
        creditDate: '2024-03-01',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        sourceReturnId: 'pr_1',
        sourceReturnNumber: 'PR-1',
        sourcePurchaseId: 'po_1',
        sourcePurchaseNumber: 'PO-1',
        originalAmount: 400,
        usedAmount: 0,
        remainingAmount: 400,
        status: 'available',
        appliedPurchaseIds: [],
        notes: '',
      },
      {
        id: 'sc_old_partial',
        ownerUid: 'shop_A',
        creditNumber: 'SC-2',
        creditDate: '2024-06-15',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        sourceReturnId: 'pr_2',
        sourceReturnNumber: 'PR-2',
        sourcePurchaseId: 'po_2',
        sourcePurchaseNumber: 'PO-2',
        originalAmount: 300,
        usedAmount: 150,
        remainingAmount: 150,
        status: 'partial',
        appliedPurchaseIds: ['po_3'],
        notes: '',
      },
    ];

    await act(async () => {
      creditSub.onNext({
        empty: false,
        metadata: { fromCache: false },
        docs: oldOpenCredits.map((c) => ({
          id: c.id,
          data: () => c as unknown as Record<string, unknown>,
        })),
      });
    });

    expect(latestShopData?.supplierCredits).toHaveLength(2);
    const summary = computeDashboardSummary([], [], [], [], [], null, {
      supplierCredits: latestShopData!.supplierCredits,
    });
    expect(summary.availableSupplierCredits).toBe(550);
  });

  it('resets shop initialization cache when stockAdjustments listener or export hits permission-denied', async () => {
    render(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(
        state.snapshotSubs.some((s) => s.path === 'shops/shop_A/stockAdjustments')
      ).toBe(true);
    });

    const adjSub = state.snapshotSubs.find(
      (s) => s.path === 'shops/shop_A/stockAdjustments'
    )!;
    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied',
    });

    expect(() => adjSub.onError?.(permErr)).toThrow(/Missing or insufficient permissions/i);
    expect(state.resetShopInitializationCacheMock).toHaveBeenCalledWith('owner_a', 'shop_A');

    // Also verify ensureAllStockAdjustmentsLoaded permission-denied invalidates cache
    state.resetShopInitializationCacheMock.mockClear();
    const fullPageA = Array.from({ length: 100 }, (_, i) =>
      makeAdjustment('shop_A', `adj_live_${i}`)
    );
    await act(async () => {
      emitLiveStockAdjustments('shop_A', fullPageA);
    });
    state.fetchAllStockAdjustmentsImpl.mockRejectedValueOnce(permErr);

    await expect(latestShopData!.ensureAllStockAdjustmentsLoaded()).rejects.toThrow(
      /Missing or insufficient permissions/i
    );
    expect(state.resetShopInitializationCacheMock).toHaveBeenCalledWith('owner_a', 'shop_A');
  });

  it('loads websiteOrders items on demand with inflight dedupe and caching instead of attaching subcollection onSnapshot listeners', async () => {
    const getDocsMock = vi.mocked(getDocs);
    getDocsMock.mockClear();

    render(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(
        state.snapshotSubs.some((s) => s.path === 'shops/shop_A/websiteOrders')
      ).toBe(true);
    });

    const ordersSub = state.snapshotSubs.find(
      (s) => s.path === 'shops/shop_A/websiteOrders'
    )!;
    const legacyItem: WebsiteOrderItem = {
      id: 'legacy_1',
      ownerUid: 'shop_A',
      shopId: 'shop_A',
      orderId: 'wo_legacy',
      productId: 'p_1',
      productName: 'Legacy Baby Lotion',
      unitName: 'Bottle',
      conversionFactor: 1,
      quantity: 2,
      baseQuantity: 2,
      unitPrice: 250,
      lineTotal: 500,
    };

    await act(async () => {
      ordersSub.onNext({
        empty: false,
        metadata: { fromCache: false },
        docs: [
          {
            id: 'wo_pending',
            data: () => ({
              ownerUid: 'shop_A',
              shopId: 'shop_A',
              orderNumber: 'WEB-1001',
              customerName: 'Ayesha',
              customerPhone: '03001234567',
              customerAddress: 'Lahore',
              paymentMethod: 'Cash on Delivery',
              subtotal: 600,
              deliveryFee: 0,
              totalAmount: 600,
              itemCount: 1,
              totalQuantity: 2,
              status: 'Pending Confirmation',
            }),
          },
          {
            id: 'wo_legacy',
            data: () => ({
              ownerUid: 'shop_A',
              shopId: 'shop_A',
              orderNumber: 'WEB-1000',
              customerName: 'Bilal',
              customerPhone: '03219876543',
              customerAddress: 'Karachi',
              paymentMethod: 'Cash on Delivery',
              subtotal: 500,
              deliveryFee: 0,
              totalAmount: 500,
              itemCount: 1,
              totalQuantity: 2,
              status: 'Confirmed',
              items: [legacyItem],
            }),
          },
        ],
      });
    });

    // Zero live subcollection onSnapshot listeners should be attached for websiteOrders/*/items
    expect(
      state.snapshotSubs.some((s) => s.path.includes('/websiteOrders/') && s.path.endsWith('/items'))
    ).toBe(false);

    // Legacy inline items remain immediately available
    const legacyOrder = latestShopData!.websiteOrders.find((o) => o.id === 'wo_legacy');
    expect(legacyOrder?.itemsLoaded).toBe(true);
    expect(legacyOrder?.items).toEqual([legacyItem]);

    // Concurrent on-demand loads for wo_pending deduplicate to a single getDocs call
    let resolveItems!: (snap: { empty: boolean; docs: Array<{ id: string; data: () => Record<string, unknown> }> }) => void;
    getDocsMock.mockImplementationOnce(
      () =>
        new Promise((res) => {
          resolveItems = res as typeof resolveItems;
        }) as ReturnType<typeof getDocs>
    );

    const p1 = latestShopData!.loadWebsiteOrderItems('wo_pending');
    const p2 = latestShopData!.loadWebsiteOrderItems('wo_pending');
    expect(getDocsMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveItems({
        empty: false,
        docs: [
          {
            id: 'woi_1',
            data: () => ({
              ownerUid: 'shop_A',
              shopId: 'shop_A',
              orderId: 'wo_pending',
              productId: 'p_2',
              productName: 'Pampers Active',
              unitName: 'Pack',
              conversionFactor: 1,
              quantity: 2,
              baseQuantity: 2,
              unitPrice: 300,
              lineTotal: 600,
            }),
          },
        ],
      });
    });

    const [res1, res2] = await Promise.all([p1, p2]);
    expect(res1).toHaveLength(1);
    expect(res2).toEqual(res1);

    await waitFor(() => {
      const pendingOrder = latestShopData!.websiteOrders.find((o) => o.id === 'wo_pending');
      expect(pendingOrder?.itemsLoaded).toBe(true);
      expect(pendingOrder?.items[0]?.productName).toBe('Pampers Active');
    });

    // Subsequent call uses in-memory cache (no extra getDocs call)
    const cachedRes = await latestShopData!.loadWebsiteOrderItems('wo_pending');
    expect(cachedRes).toEqual(res1);
    expect(getDocsMock).toHaveBeenCalledTimes(1);
  });

  it('preserves cached older historical ranges on hot-window sales, invalidates overlapping ranges on historical edits, and reuses loaded stockAdjustments in refreshLifetimeKPIs', async () => {
    const ledgerMod = await import('../services/ledgerQueryService');
    const kpiSpy = vi.mocked(ledgerMod.fetchShopLifetimeKPIs);
    kpiSpy.mockClear();

    render(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(state.snapshotSubs.some((s) => s.path === 'shops/shop_A/sales')).toBe(true);
      expect(state.snapshotSubs.some((s) => s.path === 'shops/shop_A/stockAdjustments')).toBe(true);
    });

    // Settle all listeners so liveListenersSettled becomes true
    const settleAdj = makeAdjustment('shop_A', 'adj_small_1');
    await act(async () => {
      for (const sub of state.snapshotSubs) {
        if (sub.path.endsWith('/settings/general')) {
          sub.onNext({
            empty: false,
            exists: () => true,
            metadata: { fromCache: false },
            docs: [],
            data: () => ({ ownerUid: 'shop_A', shopName: 'CareMart' }),
          });
        } else if (sub.path === 'shops/shop_A/stockAdjustments') {
          sub.onNext({
            empty: false,
            metadata: { fromCache: false },
            docs: [{ id: settleAdj.id, data: () => settleAdj as unknown as Record<string, unknown> }],
          });
        } else {
          sub.onNext({ empty: true, metadata: { fromCache: false }, docs: [] });
        }
      }
    });

    // Load two historical ranges older than hotWindowCutoffIso
    state.fetchDateRangeImpl.mockResolvedValue([]);
    await act(async () => {
      await latestShopData!.ensureDateRangeLoaded('2024-01-01', '2024-01-31', ['sales']);
      await latestShopData!.ensureDateRangeLoaded('2025-05-01', '2025-05-31', ['sales']);
    });
    expect(state.fetchDateRangeImpl).toHaveBeenCalledTimes(2);

    // Emit a new hot-window sale (today >= hotWindowCutoffIso)
    const todaySale = {
      id: 'sale_today_1',
      ownerUid: 'shop_A',
      saleNumber: 'SL-100',
      saleDate: '2099-01-01',
      totalAmount: 500,
    };
    const salesSub = [...state.snapshotSubs]
      .reverse()
      .find((s) => s.path === 'shops/shop_A/sales' && s.constraints.some((c) => c.field === 'saleDate'))!;
    await act(async () => {
      salesSub.onNext({
        empty: false,
        metadata: { fromCache: false },
        docs: [{ id: todaySale.id, data: () => todaySale }],
      });
    });

    // Both cached older historical ranges MUST still be served from cache (0 new range fetches)
    await act(async () => {
      await latestShopData!.ensureDateRangeLoaded('2024-01-01', '2024-01-31', ['sales']);
      await latestShopData!.ensureDateRangeLoaded('2025-05-01', '2025-05-31', ['sales']);
    });
    expect(state.fetchDateRangeImpl).toHaveBeenCalledTimes(2);

    // Editing a historical record in 2025-05-10 invalidates ONLY 2025-05-01..2025-05-31
    const getDocMock = vi.mocked((await import('firebase/firestore')).getDoc);
    getDocMock.mockResolvedValueOnce({
      exists: () => true,
      id: 'sale_hist_2025',
      data: () => ({
        ownerUid: 'shop_A',
        saleNumber: 'SL-50',
        saleDate: '2025-05-10',
        totalAmount: 250,
      }),
    } as never);

    await act(async () => {
      await latestShopData!.syncHistoricalSaleRecord('sale_hist_2025');
    });

    await act(async () => {
      await latestShopData!.ensureDateRangeLoaded('2024-01-01', '2024-01-31', ['sales']);
    });
    expect(state.fetchDateRangeImpl).toHaveBeenCalledTimes(2);

    await act(async () => {
      await latestShopData!.ensureDateRangeLoaded('2025-05-01', '2025-05-31', ['sales']);
    });
    expect(state.fetchDateRangeImpl).toHaveBeenCalledTimes(3);

    // Verify refreshLifetimeKPIs passes preloaded stockAdjustments when !stockAdjustmentsHasMore
    kpiSpy.mockClear();
    await act(async () => {
      await latestShopData!.refreshLifetimeKPIs();
    });
    expect(kpiSpy).toHaveBeenCalledWith(
      'shop_A',
      undefined,
      expect.objectContaining({ stockAdjustments: [settleAdj] })
    );
  });

  it('marks lifetimeKPIs dirty on live POS sales without auto-firing 27 aggregations, and refreshes only via refreshLifetimeKPIsIfStale or manual refresh', async () => {
    const ledgerMod = await import('../services/ledgerQueryService');
    const kpiSpy = vi.mocked(ledgerMod.fetchShopLifetimeKPIs);
    kpiSpy.mockClear();

    render(
      <ShopDataProvider>
        <Harness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(state.snapshotSubs.some((s) => s.path === 'shops/shop_A/sales')).toBe(true);
    });

    await act(async () => {
      for (const sub of state.snapshotSubs) {
        if (sub.path.endsWith('/settings/general')) {
          sub.onNext({
            empty: false,
            exists: () => true,
            metadata: { fromCache: false },
            docs: [],
            data: () => ({ ownerUid: 'shop_A', shopName: 'CareMart' }),
          });
        } else {
          sub.onNext({ empty: true, metadata: { fromCache: false }, docs: [] });
        }
      }
    });

    // Owner bootstrap calls fetchShopLifetimeKPIs once
    expect(kpiSpy).toHaveBeenCalledTimes(1);
    kpiSpy.mockClear();

    // Calling refreshLifetimeKPIsIfStale when nothing changed must be a no-op (0 queries)
    await act(async () => {
      await latestShopData!.refreshLifetimeKPIsIfStale?.();
    });
    expect(kpiSpy).toHaveBeenCalledTimes(0);

    // Emit live POS sale mutation
    const salesSub = [...state.snapshotSubs]
      .reverse()
      .find((s) => s.path === 'shops/shop_A/sales' && s.constraints.some((c) => c.field === 'saleDate'))!;
    await act(async () => {
      salesSub.onNext({
        empty: false,
        metadata: { fromCache: false },
        docs: [
          {
            id: 'sale_pos_1',
            data: () => ({
              id: 'sale_pos_1',
              ownerUid: 'shop_A',
              saleNumber: 'SL-200',
              saleDate: '2099-01-01',
              totalAmount: 750,
            }),
          },
        ],
      });
    });

    // Wait past the old 800ms timer window -> still ZERO background KPI aggregations!
    await new Promise((r) => setTimeout(r, 950));
    expect(kpiSpy).toHaveBeenCalledTimes(0);

    // Explicit refresh clears dirty state (and calling refreshLifetimeKPIsIfStale after is a no-op)
    await act(async () => {
      await latestShopData!.refreshLifetimeKPIs();
    });
    expect(kpiSpy).toHaveBeenCalledTimes(1);

    await act(async () => {
      await latestShopData!.refreshLifetimeKPIsIfStale?.();
    });
    expect(kpiSpy).toHaveBeenCalledTimes(1);
  });
});
