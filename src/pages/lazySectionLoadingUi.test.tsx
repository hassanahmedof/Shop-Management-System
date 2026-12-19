import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditLog, BackupRecord, ExpenseCategory, ProductTemplate } from '../types/shop';
import { addDaysToIso, getKarachiDateIso, getMonthKey, getPreviousMonthKey } from '../utils/formatters';

const uiState = vi.hoisted(() => ({
  shopId: 'owner_1',
  auditLogs: [] as AuditLog[],
  auditLogsLoading: false,
  auditLogsLoaded: false,
  auditLogsError: null as string | null,
  backups: [] as BackupRecord[],
  backupsLoading: false,
  backupsLoaded: false,
  backupsError: null as string | null,
  expenseCategories: [] as ExpenseCategory[],
  expenseCategoriesLoading: false,
  expenseCategoriesLoaded: false,
  expenseCategoriesError: null as string | null,
  productTemplates: [] as ProductTemplate[],
  productTemplatesLoading: false,
  productTemplatesLoaded: false,
  productTemplatesError: null as string | null,
  stockAdjustmentsHasMore: false,
  hotWindowCutoffIso: '2026-12-10',
  ensureDateRangeLoaded: vi.fn(async () => undefined),
  ensureAllStockAdjustmentsLoaded: vi.fn(async () => undefined),
  fetchMonthTotalsUnfiltered: vi.fn(async () => [] as Array<{
    period: string;
    sales: number;
    cogs: number;
    grossProfit: number;
    expenses: number;
    writeOffs: number;
    netProfit: number;
    purchases: number;
    units: number;
  }>),
  refreshLifetimeKPIs: vi.fn(async () => undefined),
  refreshLifetimeKPIsIfStale: vi.fn(async () => undefined),
  ensureAuditLogsLoaded: vi.fn(async (_force?: boolean) => uiState.auditLogs),
  ensureBackupsLoaded: vi.fn(async (_force?: boolean) => uiState.backups),
  ensureExpenseCategoriesLoaded: vi.fn(async (_force?: boolean) => uiState.expenseCategories),
  ensureProductTemplatesLoaded: vi.fn(async (_force?: boolean) => uiState.productTemplates),
  fetchBackupsCount: vi.fn(async () => 2),
  buildPaginatedManualBackupPayload: vi.fn(
    async (
      _shopId: string,
      input: { expenseCategories: ExpenseCategory[]; productTemplates: ProductTemplate[] }
    ) => ({
      payload: {
        expenseCategories: input.expenseCategories,
        productTemplates: input.productTemplates,
      },
      recordCount: 1,
      totalDocuments: input.expenseCategories.length + input.productTemplates.length,
      verification: {},
    })
  ),
  createExpenseCategory: vi.fn(async () => 'cat_custom_1'),
  toggleProductTemplateStatus: vi.fn(
    async (_shopId: string, _templateId: string, _isActive: boolean) => undefined
  ),
  deleteProductTemplate: vi.fn(async (_shopId: string, _templateId: string) => undefined),
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' } },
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

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  AreaChart: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  BarChart: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ComposedChart: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Area: () => null,
  Bar: () => null,
  Line: () => null,
  Cell: () => null,
  Legend: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

const stableTestUser = { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' };

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: stableTestUser,
    shopId: uiState.shopId,
    sessionRole: 'owner',
  }),
}));

vi.mock('../contexts/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, toggleTheme: vi.fn() }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), dismissToast: vi.fn() }),
}));

vi.mock('../contexts/GoogleSheetsSyncContext', () => ({
  useGoogleSheetsSync: () => null,
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    settings: {
      id: 'general',
      ownerUid: 'owner_1',
      shopName: 'CareMart',
      ownerName: 'Owner',
      phone: '0300-0000000',
      address: 'Lahore',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      dateFormat: 'DD-MM-YYYY',
      language: 'English',
      expiryAlertDays: 30,
      autoBackupEnabled: true,
      lastBackupAt: '2026-12-01',
    },
    categories: [],
    brands: [],
    productTemplates: uiState.productTemplates,
    productTemplatesLoading: uiState.productTemplatesLoading,
    productTemplatesLoaded: uiState.productTemplatesLoaded,
    productTemplatesError: uiState.productTemplatesError,
    ensureProductTemplatesLoaded: uiState.ensureProductTemplatesLoaded,
    suppliers: [],
    customers: [],
    customerPayments: [],
    customerCredits: [],
    salesReturns: [],
    products: [],
    inventoryBatches: [],
    sales: [],
    saleItems: [],
    purchases: [],
    purchaseItems: [],
    purchaseReturns: [],
    supplierCredits: [],
    ownerWithdrawals: [],
    expenses: [],
    stockMovements: [],
    stockAdjustments: [],
    stockAdjustmentsHasMore: uiState.stockAdjustmentsHasMore,
    staffMembers: [],
    adminMembers: [],
    websiteOrders: [],
    loading: false,
    hotWindowCutoffIso: uiState.hotWindowCutoffIso,
    lifetimeKPIs: null,
    lifetimeKPIsLoading: false,
    refreshLifetimeKPIs: uiState.refreshLifetimeKPIs,
    refreshLifetimeKPIsIfStale: uiState.refreshLifetimeKPIsIfStale,
    rangeLoading: false,
    ensureDateRangeLoaded: uiState.ensureDateRangeLoaded,
    ensureAllStockAdjustmentsLoaded: uiState.ensureAllStockAdjustmentsLoaded,
    loadOlderExpenses: vi.fn(async () => undefined),
    hasOlderExpenses: false,
    loadingOlderExpenses: false,
    syncHistoricalExpenseRecord: vi.fn(async () => undefined),
    auditLogs: uiState.auditLogs,
    auditLogsHasMore: false,
    auditLogsLastDoc: null,
    auditLogsLoading: uiState.auditLogsLoading,
    auditLogsLoaded: uiState.auditLogsLoaded,
    auditLogsError: uiState.auditLogsError,
    ensureAuditLogsLoaded: uiState.ensureAuditLogsLoaded,
    backups: uiState.backups,
    backupsHasMore: false,
    backupsLastDoc: null,
    backupsLoading: uiState.backupsLoading,
    backupsLoaded: uiState.backupsLoaded,
    backupsError: uiState.backupsError,
    ensureBackupsLoaded: uiState.ensureBackupsLoaded,
    expenseCategories: uiState.expenseCategories,
    expenseCategoriesLoading: uiState.expenseCategoriesLoading,
    expenseCategoriesLoaded: uiState.expenseCategoriesLoaded,
    expenseCategoriesError: uiState.expenseCategoriesError,
    ensureExpenseCategoriesLoaded: uiState.ensureExpenseCategoriesLoaded,
  }),
}));

vi.mock('../services/discordNotificationService', () => ({
  fetchDiscordCapabilities: vi.fn(async () => ({ configured: false })),
  getDiscordQueueStats: vi.fn(() => ({ pending: 0, completed: 0, failed: 0 })),
  removeDiscordWebhookVault: vi.fn(),
  retryFailedDiscordNotifications: vi.fn(),
  saveDiscordWebhookVault: vi.fn(),
  sendDiscordTestAlert: vi.fn(),
  subscribeDiscordQueue: vi.fn(() => () => {}),
}));

vi.mock('../services/historyPaginationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/historyPaginationService')>();
  return {
    ...actual,
    fetchAuditLogsCount: vi.fn(async () => 0),
    fetchBackupsCount: () => uiState.fetchBackupsCount(),
    fetchBackupsPage: vi.fn(async () => ({ items: [], lastDoc: null, hasMore: false })),
  };
});

vi.mock('../services/ledgerQueryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/ledgerQueryService')>();
  return {
    ...actual,
    fetchMonthTotalsUnfiltered: (...args: unknown[]) =>
      (uiState.fetchMonthTotalsUnfiltered as (...a: unknown[]) => Promise<unknown>)(...args),
  };
});

vi.mock('../services/shopInitService', () => ({
  recordBackupSnapshot: vi.fn(async () => undefined),
  updateShopSettings: vi.fn(async () => undefined),
}));

vi.mock('../services/expensesService', () => ({
  createExpense: vi.fn(async () => 'exp_1'),
  createExpenseCategory: () => uiState.createExpenseCategory(),
  deleteExpenseCategory: vi.fn(async () => undefined),
  deleteExpense: vi.fn(async () => undefined),
  updateExpense: vi.fn(async () => undefined),
}));

vi.mock('../services/catalogTemplateService', () => ({
  createProductTemplate: vi.fn(async () => 'tpl_new'),
  updateProductTemplate: vi.fn(async () => undefined),
  toggleProductTemplateStatus: (shopId: string, templateId: string, isActive: boolean) =>
    uiState.toggleProductTemplateStatus(shopId, templateId, isActive),
  deleteProductTemplate: (shopId: string, templateId: string) =>
    uiState.deleteProductTemplate(shopId, templateId),
  runLiveCatalogAuditAndSync: vi.fn(async () => ({
    totalLiveCategories: 0,
    brandsAdded: 0,
    templatesAdded: 0,
    templatesSkippedExisting: 0,
    missingCategories: [],
  })),
}));

vi.mock('../utils/sheetsWorkbookExport', () => ({
  buildPaginatedManualBackupPayload: (
    shopId: string,
    input: { expenseCategories: ExpenseCategory[]; productTemplates: ProductTemplate[] }
  ) => uiState.buildPaginatedManualBackupPayload(shopId, input),
}));

import { CatalogTemplateManagerSection } from '../components/CatalogTemplateManagerSection';
import { ActivityLogsPage } from './ActivityLogsPage';
import { DashboardPage } from './DashboardPage';
import { ExpensesPage } from './ExpensesPage';
import { SettingsPage } from './SettingsPage';

describe('Lazy section loading triggers across Settings, ActivityLogs, Dashboard, and Expenses', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    if (!URL.createObjectURL) {
      Object.defineProperty(URL, 'createObjectURL', { writable: true, value: vi.fn(() => 'blob:mock') });
    } else {
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:mock');
    }
    if (!URL.revokeObjectURL) {
      Object.defineProperty(URL, 'revokeObjectURL', { writable: true, value: vi.fn() });
    } else {
      vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    }

    uiState.shopId = 'owner_1';
    uiState.auditLogs = [];
    uiState.auditLogsLoading = false;
    uiState.auditLogsLoaded = false;
    uiState.auditLogsError = null;
    uiState.backups = [];
    uiState.backupsLoading = false;
    uiState.backupsLoaded = false;
    uiState.backupsError = null;
    uiState.expenseCategories = [
      { id: 'ec_rent', ownerUid: 'owner_1', name: 'Rent', isDefault: true },
    ];
    uiState.expenseCategoriesLoading = false;
    uiState.expenseCategoriesLoaded = true;
    uiState.expenseCategoriesError = null;
    uiState.productTemplates = [
      {
        id: 'tpl_1',
        ownerUid: 'owner_1',
        name: 'Dalda Oil 1L',
        categoryId: 'cat_oil',
        categoryName: 'Cooking Oil',
        brandId: 'brand_dalda',
        brandName: 'Dalda',
        variant: '1L',
        baseUnit: 'pouch',
        isActive: true,
      },
    ];
    uiState.productTemplatesLoading = false;
    uiState.productTemplatesLoaded = true;
    uiState.productTemplatesError = null;
    uiState.stockAdjustmentsHasMore = false;
    uiState.fetchMonthTotalsUnfiltered.mockResolvedValue([]);
    uiState.hotWindowCutoffIso = addDaysToIso(getKarachiDateIso(), -6);
  });

  afterEach(() => {
    cleanup();
  });

  it('SettingsPage loads expenseCategories on open, defers backups, auditLogs, & productTemplates until their sections expand, and passes loaded templates to Export JSON', async () => {
    render(<SettingsPage />);

    await waitFor(() => {
      expect(uiState.ensureExpenseCategoriesLoaded).toHaveBeenCalledTimes(1);
    });
    expect(uiState.ensureBackupsLoaded).not.toHaveBeenCalled();
    expect(uiState.fetchBackupsCount).not.toHaveBeenCalled();
    expect(uiState.ensureAuditLogsLoaded).not.toHaveBeenCalled();
    expect(uiState.ensureProductTemplatesLoaded).not.toHaveBeenCalled();

    // Expand Product Suggestion Catalog -> triggers productTemplates fetch
    fireEvent.click(screen.getByRole('button', { name: /Product Suggestion Catalog/i }));
    await waitFor(() => {
      expect(uiState.ensureProductTemplatesLoaded).toHaveBeenCalledTimes(1);
    });

    // Expand Data Backups -> triggers backups + count fetch
    fireEvent.click(screen.getByRole('button', { name: /Data Backups/i }));
    await waitFor(() => {
      expect(uiState.ensureBackupsLoaded).toHaveBeenCalledTimes(1);
      expect(uiState.fetchBackupsCount).toHaveBeenCalledTimes(1);
    });
    expect(uiState.ensureAuditLogsLoaded).not.toHaveBeenCalled();

    // Expand Audit Logs -> triggers auditLogs fetch
    fireEvent.click(screen.getByRole('button', { name: /Audit Logs/i }));
    await waitFor(() => {
      expect(uiState.ensureAuditLogsLoaded).toHaveBeenCalledTimes(1);
    });

    // Export JSON awaits ensureExpenseCategoriesLoaded & ensureProductTemplatesLoaded and forwards both
    const exportBtn = screen.getByRole('button', { name: /Export JSON/i });
    await act(async () => {
      fireEvent.click(exportBtn);
    });
    await waitFor(() => {
      expect(uiState.buildPaginatedManualBackupPayload).toHaveBeenCalledTimes(1);
    });
    const passedInput = uiState.buildPaginatedManualBackupPayload.mock.calls[0][1];
    expect(passedInput.expenseCategories).toEqual(uiState.expenseCategories);
    expect(passedInput.productTemplates).toEqual(uiState.productTemplates);
  });

  it('DashboardPage does NOT fetch auditLogs while Activity Logs is collapsed, and fetches when expanded', async () => {
    render(<DashboardPage onNavigate={vi.fn()} />);

    expect(uiState.ensureAuditLogsLoaded).not.toHaveBeenCalled();
    expect(uiState.ensureBackupsLoaded).not.toHaveBeenCalled();
    expect(uiState.ensureExpenseCategoriesLoaded).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: /Activity Logs/i }));

    await waitFor(() => {
      expect(uiState.ensureAuditLogsLoaded).toHaveBeenCalledTimes(1);
    });
  });

  it('ActivityLogsPage fetches auditLogs on open and shows loading spinner cleanly while fetching', async () => {
    uiState.auditLogsLoading = true;
    render(<ActivityLogsPage />);

    await waitFor(() => {
      expect(uiState.ensureAuditLogsLoaded).toHaveBeenCalledTimes(1);
    });
    expect(screen.getByText(/Loading activity logs.../i)).toBeTruthy();
  });

  it('ExpensesPage loads expenseCategories on open and force-refreshes after creating a custom category', async () => {
    render(<ExpensesPage />);

    await waitFor(() => {
      expect(uiState.ensureExpenseCategoriesLoaded).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /Add Business Expense/i }));
    fireEvent.click(screen.getByRole('button', { name: /\+ Custom/i }));
    fireEvent.change(screen.getByPlaceholderText(/New custom category name/i), {
      target: { value: 'Courier Charges' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Add Category/i }));
    });

    await waitFor(() => {
      expect(uiState.createExpenseCategory).toHaveBeenCalledTimes(1);
      expect(uiState.ensureExpenseCategoriesLoaded).toHaveBeenCalledWith(true);
    });
  });

  it('DashboardPage loads 14-day lookback comparison window on mount without heavy 60-day scans, and loads on historical range/refresh', async () => {
    const todayIso = getKarachiDateIso();
    const expectedFrom = addDaysToIso(todayIso, -6);
    uiState.hotWindowCutoffIso = addDaysToIso(todayIso, -10);
    uiState.stockAdjustmentsHasMore = true;

    render(<DashboardPage onNavigate={vi.fn()} />);

    const fromInput = screen.getByLabelText('From') as HTMLInputElement;
    expect(fromInput.value).toBe(expectedFrom);
    expect(uiState.refreshLifetimeKPIsIfStale).toHaveBeenCalledTimes(1);
    expect(uiState.ensureDateRangeLoaded).toHaveBeenCalledTimes(1);
    expect(uiState.ensureAllStockAdjustmentsLoaded).toHaveBeenCalledTimes(1);

    // Selecting an older 30-day range triggers range load + full stockAdjustments load
    const thirtyDaysAgo = addDaysToIso(todayIso, -29);
    fireEvent.change(fromInput, { target: { value: thirtyDaysAgo } });
    await waitFor(() => {
      expect(uiState.ensureDateRangeLoaded).toHaveBeenCalledWith(expect.any(String), todayIso, [
        'sales',
        'saleItems',
        'expenses',
        'salesReturns',
      ]);
      expect(uiState.ensureAllStockAdjustmentsLoaded).toHaveBeenCalledTimes(2);
    });

    // Clicking Refresh triggers manual KPI refresh + full stockAdjustments check
    fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
    await waitFor(() => {
      expect(uiState.refreshLifetimeKPIs).toHaveBeenCalledTimes(1);
      expect(uiState.ensureAllStockAdjustmentsLoaded).toHaveBeenCalledTimes(3);
    });
  });

  it('DashboardPage fetches full current and previous month server totals and overrides 7-day base monthly figures', async () => {
    const todayIso = getKarachiDateIso();
    const curMonth = getMonthKey(todayIso);
    const prevMonth = getPreviousMonthKey(curMonth);
    uiState.stockAdjustmentsHasMore = false;
    uiState.fetchMonthTotalsUnfiltered.mockResolvedValue([
      {
        period: prevMonth,
        sales: 50000,
        cogs: 30000,
        grossProfit: 20000,
        expenses: 5000,
        writeOffs: 0,
        netProfit: 15000,
        purchases: 25000,
        units: 120,
      },
      {
        period: curMonth,
        sales: 84250,
        cogs: 50000,
        grossProfit: 34250,
        expenses: 4250,
        writeOffs: 0,
        netProfit: 30000,
        purchases: 40000,
        units: 210,
      },
    ]);

    render(<DashboardPage onNavigate={vi.fn()} />);

    await waitFor(() => {
      expect(uiState.fetchMonthTotalsUnfiltered).toHaveBeenCalledWith(
        'owner_1',
        [prevMonth, curMonth],
        { stockAdjustments: [] }
      );
    });

    await waitFor(() => {
      expect(screen.getAllByText(/84,250/).length).toBeGreaterThan(0);
    });
  });

  it('DashboardPage clears previous shop totals on shop switch and ignores pending old-shop responses', async () => {
    const todayIso = getKarachiDateIso();
    const curMonth = getMonthKey(todayIso);
    const prevMonth = getPreviousMonthKey(curMonth);

    let resolveShopA!: (rows: Array<{
      period: string;
      sales: number;
      cogs: number;
      grossProfit: number;
      expenses: number;
      writeOffs: number;
      netProfit: number;
      purchases: number;
      units: number;
    }>) => void;
    let resolveShopB!: (rows: Array<{
      period: string;
      sales: number;
      cogs: number;
      grossProfit: number;
      expenses: number;
      writeOffs: number;
      netProfit: number;
      purchases: number;
      units: number;
    }>) => void;

    uiState.fetchMonthTotalsUnfiltered.mockImplementation((...args: unknown[]) => {
      const requestedShop = args[0];
      if (requestedShop === 'shop_A') {
        return new Promise((res) => {
          resolveShopA = res;
        });
      }
      if (requestedShop === 'shop_B') {
        return new Promise((res) => {
          resolveShopB = res;
        });
      }
      return Promise.resolve([]);
    });

    uiState.shopId = 'shop_A';
    const { rerender } = render(<DashboardPage onNavigate={vi.fn()} />);

    await waitFor(() => {
      expect(uiState.fetchMonthTotalsUnfiltered).toHaveBeenCalledWith(
        'shop_A',
        [prevMonth, curMonth],
        { stockAdjustments: [] }
      );
    });

    // Switch to shop_B while shop_A's request is still pending
    uiState.shopId = 'shop_B';
    rerender(<DashboardPage onNavigate={vi.fn()} />);

    await waitFor(() => {
      expect(uiState.fetchMonthTotalsUnfiltered).toHaveBeenCalledWith(
        'shop_B',
        [prevMonth, curMonth],
        { stockAdjustments: [] }
      );
    });

    // Old shop_A request resolves late — MUST NOT appear under shop_B
    await act(async () => {
      resolveShopA([
        {
          period: curMonth,
          sales: 111111,
          cogs: 50000,
          grossProfit: 61111,
          expenses: 1000,
          writeOffs: 0,
          netProfit: 60111,
          purchases: 20000,
          units: 10,
        },
      ]);
    });
    expect(screen.queryByText(/111,111/)).toBeNull();

    // New shop_B request resolves — MUST appear cleanly
    await act(async () => {
      resolveShopB([
        {
          period: curMonth,
          sales: 222222,
          cogs: 100000,
          grossProfit: 122222,
          expenses: 2000,
          writeOffs: 0,
          netProfit: 120222,
          purchases: 30000,
          units: 20,
        },
      ]);
    });
    await waitFor(() => {
      expect(screen.getAllByText(/222,222/).length).toBeGreaterThan(0);
    });
    expect(screen.queryByText(/111,111/)).toBeNull();
  });

  it('DashboardPage ignores older out-of-order responses and clears stale values on failed refresh with Retry alert', async () => {
    const todayIso = getKarachiDateIso();
    const curMonth = getMonthKey(todayIso);
    const pendingResolvers: Array<{
      resolve: (rows: Array<{
        period: string;
        sales: number;
        cogs: number;
        grossProfit: number;
        expenses: number;
        writeOffs: number;
        netProfit: number;
        purchases: number;
        units: number;
      }>) => void;
      reject: (err: Error) => void;
    }> = [];

    uiState.fetchMonthTotalsUnfiltered.mockImplementation(
      () =>
        new Promise((resolve, reject) => {
          pendingResolvers.push({ resolve, reject });
        })
    );

    render(<DashboardPage onNavigate={vi.fn()} />);
    await waitFor(() => expect(pendingResolvers.length).toBe(1));

    // Trigger manual Refresh before request #1 resolves
    fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
    await waitFor(() => expect(pendingResolvers.length).toBe(2));

    // Newer request #2 completes FIRST
    await act(async () => {
      pendingResolvers[1].resolve([
        {
          period: curMonth,
          sales: 95000,
          cogs: 50000,
          grossProfit: 45000,
          expenses: 5000,
          writeOffs: 0,
          netProfit: 40000,
          purchases: 10000,
          units: 50,
        },
      ]);
    });
    await waitFor(() => {
      expect(screen.getAllByText(/95,000/).length).toBeGreaterThan(0);
    });

    // Older request #1 completes LATE — MUST NOT overwrite 95,000
    await act(async () => {
      pendingResolvers[0].resolve([
        {
          period: curMonth,
          sales: 12345,
          cogs: 6000,
          grossProfit: 6345,
          expenses: 345,
          writeOffs: 0,
          netProfit: 6000,
          purchases: 5000,
          units: 5,
        },
      ]);
    });
    expect(screen.getAllByText(/95,000/).length).toBeGreaterThan(0);
    expect(screen.queryByText(/12,345/)).toBeNull();

    // Subsequent Refresh FAILS — MUST NOT silently keep 95,000 as current; shows Retry alert
    fireEvent.click(screen.getByRole('button', { name: /Refresh/i }));
    await waitFor(() => expect(pendingResolvers.length).toBe(3));
    await act(async () => {
      pendingResolvers[2].reject(new Error('network error'));
    });

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toContain('Could not load complete monthly totals.');
    });
    expect(screen.queryByText(/95,000/)).toBeNull();
  });

  it('CatalogTemplateManagerSection shows loading/error states with Retry and refreshes templates after mutation', async () => {
    const onRefresh = vi.fn(async () => undefined);
    const { rerender } = render(
      <CatalogTemplateManagerSection
        shopId="owner_1"
        productTemplates={[]}
        categories={[]}
        brands={[]}
        open
        onToggle={vi.fn()}
        loading
        error={null}
        onRefreshTemplates={onRefresh}
      />
    );
    expect(screen.getByText(/Loading catalog templates.../i)).toBeTruthy();

    rerender(
      <CatalogTemplateManagerSection
        shopId="owner_1"
        productTemplates={[]}
        categories={[]}
        brands={[]}
        open
        onToggle={vi.fn()}
        loading={false}
        error="Could not load catalog templates."
        onRefreshTemplates={onRefresh}
      />
    );
    expect(screen.getByText(/Could not load catalog templates./i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Retry/i }));
    expect(onRefresh).toHaveBeenCalledTimes(1);

    rerender(
      <CatalogTemplateManagerSection
        shopId="owner_1"
        productTemplates={uiState.productTemplates}
        categories={[{ id: 'cat_oil', ownerUid: 'owner_1', name: 'Cooking Oil', description: 'Oil & Ghee' }]}
        brands={[]}
        open
        onToggle={vi.fn()}
        loading={false}
        error="Stale refresh warning."
        onRefreshTemplates={onRefresh}
      />
    );
    expect(screen.getByText(/Stale refresh warning./i)).toBeTruthy();
    expect(screen.getByText(/Dalda Oil 1L/i)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByTitle('Hide from suggestions'));
    });
    await waitFor(() => {
      expect(uiState.toggleProductTemplateStatus).toHaveBeenCalledWith('owner_1', 'tpl_1', false);
      expect(onRefresh).toHaveBeenCalledTimes(2);
    });
  });
});
