import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DisplayStaffSale, OfflineQueuedSale } from '../services/offlineSyncService';
import type { StaffCatalogItem, StaffMember } from '../types/shop';
import { formatPKR, getKarachiDateIso } from '../utils/formatters';
import { StaffPortalView } from './StaffPortalView';

const mockState = vi.hoisted(() => ({
  shopId: 'owner_shop_1',
  userUid: 'staff_auth_1',
  isOnline: true,
  staffSalesHasMore: false,
  mergedStaffSales: [] as DisplayStaffSale[],
  pendingSales: [] as OfflineQueuedSale[],
  effectiveCatalog: [] as StaffCatalogItem[],
  fetchSummaryMock: vi.fn(),
  fetchSalesPageMock: vi.fn(),
  createStaffSaleMock: vi.fn(),
  queueOfflineSaleMock: vi.fn(),
  onNavigateMock: vi.fn(),
}));

vi.mock('../lib/firebase', () => ({
  auth: {},
  db: {},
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

vi.mock('recharts', () => {
  const Stub = ({ children }: { children?: ReactNode }) => <div>{children}</div>;
  return {
    ResponsiveContainer: Stub,
    BarChart: Stub,
    Bar: Stub,
    XAxis: Stub,
    YAxis: Stub,
    CartesianGrid: Stub,
    Tooltip: Stub,
  };
});

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: mockState.userUid ? { uid: mockState.userUid, email: 'staff@caremart.pk' } : null,
    shopId: mockState.shopId,
    staffProfile: {
      id: 'staff_doc_1',
      ownerUid: mockState.shopId,
      shopId: mockState.shopId,
      shopCode: 'CM01',
      name: 'Ayesha Khan',
      phone: '03001234567',
      username: 'ayesha',
      usernameLower: 'ayesha',
      authUid: mockState.userUid,
      loginVersion: 1,
      role: 'sales_staff',
      isActive: true,
      permissions: {
        canAddSales: true,
        canViewOwnSales: true,
        canViewStock: true,
      },
    } satisfies StaffMember,
  }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: vi.fn(),
    dismissToast: vi.fn(),
  }),
}));

vi.mock('../contexts/OfflineSyncContext', () => ({
  useOfflineSync: () => ({
    isOnline: mockState.isOnline,
    pendingSales: mockState.pendingSales,
    pendingCount: mockState.pendingSales.length,
    failedCount: 0,
    isSyncing: false,
    lastSyncedAt: null,
    lastSyncNotice: null,
    clearSyncNotice: vi.fn(),
    effectiveCatalog: mockState.effectiveCatalog,
    mergedStaffSales: mockState.mergedStaffSales,
    staffSalesHasMore: mockState.staffSalesHasMore,
    staffSalesLastDoc: null,
    queueOfflineSale: (...args: unknown[]) => mockState.queueOfflineSaleMock(...args),
    syncNow: vi.fn(),
    retryQueuedSale: vi.fn(),
    discardQueuedSale: vi.fn(),
  }),
}));

vi.mock('../services/historyPaginationService', () => ({
  fetchStaffCompletedSalesSummary: (...args: unknown[]) => mockState.fetchSummaryMock(...args),
  fetchStaffSalesPage: (...args: unknown[]) => mockState.fetchSalesPageMock(...args),
}));

vi.mock('../services/staffService', () => ({
  createStaffSale: (...args: unknown[]) => mockState.createStaffSaleMock(...args),
}));

vi.mock('../services/productSearchService', async () => {
  const actual = await vi.importActual<typeof import('../services/productSearchService')>(
    '../services/productSearchService'
  );
  return {
    ...actual,
    queryProductsFromDatabase: vi.fn().mockResolvedValue([]),
  };
});

vi.mock('../hooks/useSalesAssistant', () => ({
  useSalesAssistant: () => ({
    suggestion: null,
    dismissSuggestion: vi.fn(),
    onSuggestionAccepted: vi.fn(),
    onProductAdded: vi.fn(),
    onCartCleared: vi.fn(),
    onSaleSaved: vi.fn(),
  }),
}));

vi.mock('../components/SearchableProductSelector', () => ({
  SearchableProductSelector: ({
    items,
    onSelect,
  }: {
    items: Array<{ id: string; name: string }>;
    onSelect: (item: unknown) => void;
  }) => (
    <button
      type="button"
      data-testid="mock-quick-add-first"
      onClick={() => {
        if (items[0]) onSelect(items[0]);
      }}
    >
      Quick Add First Product
    </button>
  ),
}));

vi.mock('../components/CompactSaleItemsList', () => ({
  CompactSaleItemsList: ({ items }: { items: Array<{ key: string; name: string }> }) => (
    <div data-testid="mock-sale-items">{items.map((i) => i.name).join(',')}</div>
  ),
}));

vi.mock('../components/CompactSection', () => ({
  CompactExpandableRow: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));

vi.mock('../components/NumericKeypadOverlay', () => ({
  NumericKeypadOverlay: () => null,
}));

vi.mock('../components/ProductRelatedSuggestions', () => ({
  ProductRelatedSuggestions: () => null,
}));

vi.mock('../components/SearchableSelect', () => ({
  SearchableSelect: () => null,
}));

vi.mock('../components/SalesUpsellAssistant', () => ({
  SalesUpsellAssistant: () => null,
}));

vi.mock('./WebsiteOrdersPage', () => ({
  WebsiteOrdersView: () => null,
}));

function makeDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeRemoteSale(
  index: number,
  overrides: Partial<DisplayStaffSale> = {}
): DisplayStaffSale {
  const todayIso = getKarachiDateIso();
  const id = `sale_remote_${index}`;
  return {
    id,
    ownerUid: 'owner_shop_1',
    shopId: 'owner_shop_1',
    saleNumber: `STF-${String(index).padStart(4, '0')}`,
    saleDate: todayIso,
    saleDateTime: `04-12-2026 10:${String(index % 60).padStart(2, '0')}`,
    paymentMethod: 'Cash',
    totalAmount: 500,
    totalQuantity: 1,
    itemCount: 1,
    items: [
      {
        productId: 'prod_1',
        productName: 'Baby Lotion',
        quantity: 1,
        unitName: 'Bottle',
        conversionFactor: 1,
        baseQuantity: 1,
        salePricePerUnit: 500,
        lineTotal: 500,
      },
    ],
    staffId: 'staff_doc_1',
    staffAuthUid: 'staff_auth_1',
    staffName: 'Ayesha Khan',
    staffUsername: 'ayesha',
    notes: '',
    status: 'completed',
    syncedToLedger: false,
    ...overrides,
  };
}

function makePendingSale(
  index: number,
  overrides: Partial<DisplayStaffSale> = {}
): DisplayStaffSale {
  return makeRemoteSale(index, {
    id: `local_pending_${index}`,
    saleNumber: `OFF-${String(index).padStart(4, '0')}`,
    isOfflinePending: true,
    offlineLocalId: `local_pending_${index}`,
    offlineSyncStatus: 'pending',
    ...overrides,
  });
}

function makeQueuedRecord(index: number, amount = 500): OfflineQueuedSale {
  const todayIso = getKarachiDateIso();
  return {
    localId: `local_pending_${index}`,
    shopId: 'owner_shop_1',
    staffAuthUid: 'staff_auth_1',
    staffId: 'staff_doc_1',
    staffName: 'Ayesha Khan',
    staffUsername: 'ayesha',
    saleNumber: `OFF-${String(index).padStart(4, '0')}`,
    saleDate: todayIso,
    saleDateTime: '04-12-2026 11:00',
    paymentMethod: 'Cash',
    totalAmount: amount,
    totalQuantity: 1,
    itemCount: 1,
    items: [
      {
        productId: 'prod_1',
        productName: 'Baby Lotion',
        quantity: 1,
        unit: 'Bottle',
        unitName: 'Bottle',
        unitQuantity: 1,
        conversionFactor: 1,
        baseQuantity: 1,
        salePricePerUnit: amount,
        lineTotal: amount,
      },
    ],
    notes: '',
    createdAtIso: '2026-12-04T06:00:00.000Z',
    syncStatus: 'pending',
    retryCount: 0,
  };
}

function expectTotalSalesKpi(amount: number, completedCount: number) {
  const totalCard = screen.getByText('My Total Sales').closest('div.cm-surface') as HTMLElement;
  expect(totalCard).toBeTruthy();
  expect(totalCard.textContent).toContain(formatPKR(amount));
  expect(totalCard.textContent).toContain(`${completedCount} completed`);
}

describe('StaffPortalView completed sales summary refresh', () => {
  beforeEach(() => {
    mockState.shopId = 'owner_shop_1';
    mockState.userUid = 'staff_auth_1';
    mockState.isOnline = true;
    mockState.staffSalesHasMore = false;
    mockState.mergedStaffSales = [];
    mockState.pendingSales = [];
    mockState.effectiveCatalog = [
      {
        id: 'cat_1',
        ownerUid: 'owner_shop_1',
        productId: 'prod_1',
        name: 'Baby Lotion',
        categoryName: 'Skin Care',
        brandName: 'Care',
        salePrice: 500,
        currentStock: 50,
        unit: 'Bottle',
        baseUnit: 'Bottle',
        isActive: true,
        allowedStaffUids: ['staff_auth_1'],
      },
    ];
    mockState.fetchSummaryMock.mockReset();
    mockState.fetchSalesPageMock.mockReset();
    mockState.createStaffSaleMock.mockReset();
    mockState.queueOfflineSaleMock.mockReset();
    mockState.onNavigateMock.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  it('fetches initial summary once on mount and skips duplicate fetch when initial snapshot hydrates', async () => {
    mockState.fetchSummaryMock.mockResolvedValueOnce({
      totalCount: 120,
      totalAmount: 60000,
    });

    const { rerender } = render(
      <StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />
    );

    await waitFor(() => {
      expectTotalSalesKpi(60000, 120);
    });
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);
    expect(mockState.fetchSummaryMock).toHaveBeenCalledWith('owner_shop_1', 'staff_auth_1');

    // Initial Firestore snapshot delivers the first 100 remote bills and marks hasMore=true.
    mockState.mergedStaffSales = Array.from({ length: 100 }, (_, i) =>
      makeRemoteSale(120 - i, { totalAmount: 500 })
    );
    mockState.staffSalesHasMore = true;

    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);

    await waitFor(() => {
      expectTotalSalesKpi(60000, 120);
    });
    // Still only 1 initial aggregation request.
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);
  });

  it('uses live listener data below 100 bills with zero extra aggregation calls after online sales', async () => {
    mockState.mergedStaffSales = [
      makeRemoteSale(2, { totalAmount: 600 }),
      makeRemoteSale(1, { totalAmount: 400 }),
    ];
    mockState.staffSalesHasMore = false;
    mockState.fetchSummaryMock.mockResolvedValueOnce({
      totalCount: 2,
      totalAmount: 1000,
    });
    mockState.createStaffSaleMock.mockResolvedValueOnce({
      id: 'sale_remote_3',
      saleNumber: 'STF-0003',
    });

    const { rerender } = render(
      <StaffPortalView activeSection="new_sale" onNavigate={mockState.onNavigateMock} />
    );

    await waitFor(() => {
      expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);
    });

    // Submit an online sale in new_sale view
    fireEvent.click(screen.getByTestId('mock-quick-add-first'));
    fireEvent.click(screen.getByRole('button', { name: 'Save Sale' }));

    await waitFor(() => {
      expect(mockState.createStaffSaleMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Sale recorded and stock updated.')).toBeTruthy();
    });

    // Live listener receives the newly saved sale #3 (still < 100 bills)
    mockState.mergedStaffSales = [
      makeRemoteSale(3, { totalAmount: 500 }),
      makeRemoteSale(2, { totalAmount: 600 }),
      makeRemoteSale(1, { totalAmount: 400 }),
    ];
    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);

    await waitFor(() => {
      expectTotalSalesKpi(1500, 3);
    });
    // No extra aggregation query was fired after the online sale!
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);
  });

  it('triggers exactly one aggregation refresh on new remote sale when 100 or more bills exist', async () => {
    mockState.mergedStaffSales = Array.from({ length: 100 }, (_, i) =>
      makeRemoteSale(120 - i, { totalAmount: 500 })
    );
    mockState.staffSalesHasMore = true;
    mockState.fetchSummaryMock
      .mockResolvedValueOnce({ totalCount: 120, totalAmount: 60000 })
      .mockResolvedValueOnce({ totalCount: 121, totalAmount: 60500 });
    mockState.createStaffSaleMock.mockResolvedValueOnce({
      id: 'sale_remote_121',
      saleNumber: 'STF-0121',
    });

    const { rerender } = render(
      <StaffPortalView activeSection="new_sale" onNavigate={mockState.onNavigateMock} />
    );

    await waitFor(() => {
      expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('mock-quick-add-first'));
    fireEvent.click(screen.getByRole('button', { name: 'Save Sale' }));

    await waitFor(() => {
      expect(mockState.createStaffSaleMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText('Sale recorded and stock updated.')).toBeTruthy();
    });

    // Direct call was removed -> still 1 call until live listener delivers remote doc
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);

    // Live listener delivers sale #121 at head of window
    mockState.mergedStaffSales = [
      makeRemoteSale(121, { totalAmount: 500 }),
      ...mockState.mergedStaffSales.slice(0, 99),
    ];
    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);

    await waitFor(() => {
      expectTotalSalesKpi(60500, 121);
    });
    // Exactly 1 refresh triggered for the new remote sale (total = 2, never 3).
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(2);

    // Owner reconciliation updating syncedToLedger metadata should NOT re-query aggregation
    mockState.mergedStaffSales = mockState.mergedStaffSales.map((s, idx) =>
      idx === 0 ? { ...s, syncedToLedger: true } : s
    );
    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(2);
  });

  it('handles offline queue and backdated/head offline-to-remote sync cleanly without double-counting', async () => {
    const todayIso = getKarachiDateIso();
    // 100+ bills initially
    const initialWindow = Array.from({ length: 100 }, (_, i) =>
      makeRemoteSale(120 - i, {
        totalAmount: 500,
        saleDate: i < 10 ? todayIso : '2026-12-01',
      })
    );
    mockState.mergedStaffSales = initialWindow;
    mockState.staffSalesHasMore = true;
    mockState.fetchSummaryMock
      .mockResolvedValueOnce({ totalCount: 120, totalAmount: 60000 })
      .mockResolvedValueOnce({ totalCount: 121, totalAmount: 60750 });

    const { rerender } = render(
      <StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />
    );

    await waitFor(() => {
      expectTotalSalesKpi(60000, 120);
    });
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);

    // Offline queued backdated sale (2026-12-02, so it sorts AFTER today's head sale!)
    mockState.isOnline = false;
    mockState.pendingSales = [makeQueuedRecord(121, 750)];
    mockState.mergedStaffSales = [
      ...initialWindow.slice(0, 10),
      makePendingSale(121, { saleDate: '2026-12-02', totalAmount: 750 }),
      ...initialWindow.slice(10),
    ];

    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);

    await waitFor(() => {
      expectTotalSalesKpi(60750, 121);
    });
    // Still 1 call while offline queued
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);

    // Back online & offline sale syncs into remote window at index 10 (headRemoteSaleId unchanged!)
    mockState.isOnline = true;
    mockState.pendingSales = [];
    mockState.mergedStaffSales = [
      ...initialWindow.slice(0, 10),
      makeRemoteSale(121, {
        id: 'sale_remote_synced_121',
        saleNumber: 'OFF-0121',
        saleDate: '2026-12-02',
        totalAmount: 750,
      }),
      ...initialWindow.slice(10, 99),
    ];

    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);

    await waitFor(() => {
      expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(2);
      expectTotalSalesKpi(60750, 121);
    });
  });

  it('prevents out-of-order stale summary responses from overwriting newer counts across rapid sales', async () => {
    const req1 = makeDeferred<{ totalCount: number | null; totalAmount: number | null }>();
    const req2 = makeDeferred<{ totalCount: number | null; totalAmount: number | null }>();
    const req3 = makeDeferred<{ totalCount: number | null; totalAmount: number | null }>();

    mockState.mergedStaffSales = Array.from({ length: 100 }, (_, i) =>
      makeRemoteSale(150 - i, { totalAmount: 500 })
    );
    mockState.staffSalesHasMore = true;
    mockState.fetchSummaryMock
      .mockReturnValueOnce(req1.promise)
      .mockReturnValueOnce(req2.promise)
      .mockReturnValueOnce(req3.promise);

    const { rerender } = render(
      <StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />
    );

    await act(async () => {
      req1.resolve({ totalCount: 150, totalAmount: 75000 });
    });
    expectTotalSalesKpi(75000, 150);

    // Rapid sale #151 arrives -> kicks off req2
    mockState.mergedStaffSales = [
      makeRemoteSale(151, { totalAmount: 1000 }),
      ...mockState.mergedStaffSales.slice(0, 99),
    ];
    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(2);

    // Rapid sale #152 arrives before req2 settles -> kicks off req3
    mockState.mergedStaffSales = [
      makeRemoteSale(152, { totalAmount: 1000 }),
      ...mockState.mergedStaffSales.slice(0, 99),
    ];
    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(3);

    // Newer req3 resolves FIRST with 152 / 77000
    await act(async () => {
      req3.resolve({ totalCount: 152, totalAmount: 77000 });
    });
    expectTotalSalesKpi(77000, 152);

    // Older slower req2 resolves AFTER req3 with stale 151 / 76000 -> MUST BE IGNORED
    await act(async () => {
      req2.resolve({ totalCount: 151, totalAmount: 76000 });
    });
    expectTotalSalesKpi(77000, 152);
  });

  it('excludes cancelled sales accurately while summing completed remote and pending offline sales', async () => {
    mockState.mergedStaffSales = [
      makeRemoteSale(1, { totalAmount: 1200, status: 'completed' }),
      makeRemoteSale(2, { totalAmount: 900, status: 'cancelled' }),
      makePendingSale(3, { totalAmount: 300, status: 'completed' }),
    ];
    mockState.pendingSales = [makeQueuedRecord(3, 300)];
    mockState.staffSalesHasMore = false;
    mockState.fetchSummaryMock.mockResolvedValueOnce({
      totalCount: 1,
      totalAmount: 1200,
    });

    const { rerender } = render(
      <StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />
    );

    await waitFor(() => {
      // 1200 remote completed + 300 pending = 1500, 2 completed (cancelled 900 excluded)
      expectTotalSalesKpi(1500, 2);
    });
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);

    // Even if remote sale #1 gets cancelled later (< 100 bills), live data stays exact with 0 extra aggregate queries
    mockState.mergedStaffSales = [
      makeRemoteSale(1, { totalAmount: 1200, status: 'cancelled' }),
      makeRemoteSale(2, { totalAmount: 900, status: 'cancelled' }),
      makePendingSale(3, { totalAmount: 300, status: 'completed' }),
    ];
    rerender(<StaffPortalView activeSection="dashboard" onNavigate={mockState.onNavigateMock} />);

    await waitFor(() => {
      expectTotalSalesKpi(300, 1);
    });
    expect(mockState.fetchSummaryMock).toHaveBeenCalledTimes(1);
  });
});
