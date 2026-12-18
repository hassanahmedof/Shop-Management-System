import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Expense, ExpenseCategory } from '../types/shop';

const mockState = vi.hoisted(() => ({
  expenses: [] as Expense[],
  expenseCategories: [] as ExpenseCategory[],
  lifetimeKPIs: {
    overallRevenue: 1000,
    totalExpenses: 500,
    yearlyExpenses: 500,
    yearStr: '2026',
  } as Record<string, unknown> | null,
  allExpensesOnServer: [] as Expense[],
  fetchExpenseCategoryTotals: vi.fn(
    async (_shopId: string, _catIds: string[], totalExpenses: number) => ({
      matched: false,
      expectedTotalExpenses: totalExpenses,
      summedCategoryExpenses: 0,
      byCategoryId: {},
    })
  ),
  fetchAllDocsPaginated: vi.fn(async () => ({
    items: mockState.allExpensesOnServer,
    expectedCount: null,
    countMatched: true,
  })),
  updateExpense: vi.fn(async () => undefined),
  createExpense: vi.fn(async () => 'exp_new_123'),
  syncHistoricalExpenseRecord: vi.fn(async (_id?: string, _isDeleted?: boolean) => undefined),
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'shop_exp_1', email: 'owner@caremart.pk' } },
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
  isNetworkOrOfflineError: () => false,
}));

vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: { uid: 'shop_exp_1' } }),
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  BarChart: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({ user: { uid: 'shop_exp_1' }, shopId: 'shop_exp_1' }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), dismissToast: vi.fn() }),
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    expenses: mockState.expenses,
    expenseCategories: mockState.expenseCategories,
    hotWindowCutoffIso: '2026-09-01',
    lifetimeKPIs: mockState.lifetimeKPIs,
    ensureDateRangeLoaded: vi.fn(async () => undefined),
    loadOlderExpenses: vi.fn(async () => undefined),
    hasOlderExpenses: false,
    loadingOlderExpenses: false,
    syncHistoricalExpenseRecord: (...args: unknown[]) =>
      mockState.syncHistoricalExpenseRecord(...(args as [string, boolean])),
  }),
}));

vi.mock('../services/expensesService', () => ({
  createExpense: (...args: unknown[]) => mockState.createExpense(...(args as [])),
  createExpenseCategory: vi.fn(async () => 'cat_new'),
  deleteExpense: vi.fn(async () => undefined),
  updateExpense: (...args: unknown[]) => mockState.updateExpense(...(args as [])),
}));

vi.mock('../services/ledgerQueryService', async () => {
  const actual = await vi.importActual<typeof import('../services/ledgerQueryService')>(
    '../services/ledgerQueryService'
  );
  return {
    ...actual,
    fetchExpenseCategoryTotals: (shopId: string, catIds: string[], total: number) =>
      mockState.fetchExpenseCategoryTotals(shopId, catIds, total),
    fetchAllDocsPaginated: () => mockState.fetchAllDocsPaginated(),
  };
});

import { clearExpenseCategoryBreakdownCache } from '../services/ledgerQueryService';
import { ExpensesPage } from './ExpensesPage';

describe('ExpensesPage category breakdown fallback caching', () => {
  beforeEach(() => {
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
    clearExpenseCategoryBreakdownCache();
    mockState.expenseCategories = [
      { id: 'cat_rent', ownerUid: 'shop_exp_1', name: 'Rent', isDefault: true },
      { id: 'cat_util', ownerUid: 'shop_exp_1', name: 'Utilities', isDefault: true },
    ];
    mockState.expenses = [
      {
        id: 'exp_1',
        ownerUid: 'shop_exp_1',
        title: 'Shop Rent',
        categoryId: 'cat_rent',
        categoryName: 'Rent',
        amount: 300,
        expenseDate: '2026-12-10',
        paymentMethod: 'Cash',
        notes: '',
      },
    ];
    mockState.allExpensesOnServer = [
      ...mockState.expenses,
      {
        id: 'exp_orphan',
        ownerUid: 'shop_exp_1',
        title: 'Old Fee',
        categoryId: 'cat_deleted',
        categoryName: 'Legacy Misc',
        amount: 200,
        expenseDate: '2025-02-01',
        paymentMethod: 'Cash',
        notes: '',
      },
    ];
    mockState.lifetimeKPIs = {
      overallRevenue: 1000,
      totalExpenses: 500,
      yearlyExpenses: 500,
      yearStr: '2026',
    };
    mockState.fetchExpenseCategoryTotals.mockClear();
    mockState.fetchAllDocsPaginated.mockClear();
    mockState.updateExpense.mockClear();
    mockState.createExpense.mockClear();
    mockState.syncHistoricalExpenseRecord.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('caches fallback breakdown across unrelated KPI updates and remounts, and refreshes immediately on category edit', async () => {
    const view = render(<ExpensesPage />);

    await waitFor(() => {
      expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(1);
      expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(1);
    });

    // Unrelated lifetimeKPIs update (sale changed overallRevenue; totalExpenses unchanged) -> 0 re-reads
    mockState.lifetimeKPIs = {
      overallRevenue: 2500,
      totalExpenses: 500,
      yearlyExpenses: 500,
      yearStr: '2026',
    };
    view.rerender(<ExpensesPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(1);
    expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(1);

    // Unmount and remount ExpensesPage -> served from cache with 0 re-reads
    view.unmount();
    render(<ExpensesPage />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(1);
    expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(1);

    // Category-only edit (amount stays 300, category Rent -> Utilities) MUST invalidate & refresh immediately
    fireEvent.click(screen.getByRole('button', { name: /Expense History/i }));
    const editButtons = screen.getAllByTitle('Edit expense');
    fireEvent.click(editButtons[0]);

    const catCombobox = screen.getByRole('combobox', { name: 'Edit expense category' });
    fireEvent.focus(catCombobox);
    const utilOption = await screen.findByRole('button', { name: /Utilities/i });
    fireEvent.click(utilOption);

    mockState.allExpensesOnServer = [
      { ...mockState.expenses[0], categoryId: 'cat_util', categoryName: 'Utilities' },
      mockState.allExpensesOnServer[1],
    ];
    mockState.expenses = [{ ...mockState.expenses[0], categoryId: 'cat_util', categoryName: 'Utilities' }];

    fireEvent.click(screen.getByRole('button', { name: /Update Expense/i }));

    await waitFor(() => {
      expect(mockState.updateExpense).toHaveBeenCalledTimes(1);
      expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(2);
      expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(2);
    });
  });

  it('does not trigger full fallback scan when expenses change locally before lifetimeKPIs.totalExpenses updates', async () => {
    const view = render(<ExpensesPage />);

    await waitFor(() => {
      expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(1);
      expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(1);
    });

    // Simulate local expense addition before lifetimeKPIs.totalExpenses refreshes (the 800ms window)
    mockState.expenses = [
      ...mockState.expenses,
      {
        id: 'exp_temp_2',
        ownerUid: 'shop_exp_1',
        title: 'Snacks',
        categoryId: 'cat_util',
        categoryName: 'Utilities',
        amount: 100,
        expenseDate: '2026-12-11',
        paymentMethod: 'Cash',
        notes: '',
      },
    ];
    view.rerender(<ExpensesPage />);
    await act(async () => {
      await Promise.resolve();
    });

    // Must NOT fire fetchAllDocsPaginated during pre-KPI-refresh window
    expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(1);
    expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(1);
  });

  it('syncs historical record and refreshes category breakdown when creating backdated expense', async () => {
    const { container } = render(<ExpensesPage />);

    await waitFor(() => {
      expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(1);
      expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByRole('button', { name: /Add Business Expense/i }));
    const titleInput = screen.getByPlaceholderText(/November Shop Rent/i);
    const amountInput = container.querySelector('form input[type="number"]') as HTMLInputElement;
    const dateInput = container.querySelector('form input[type="date"]') as HTMLInputElement;

    fireEvent.change(titleInput, {
      target: { value: 'Historical Generator Repair' },
    });
    fireEvent.change(amountInput, {
      target: { value: '450' },
    });
    fireEvent.change(dateInput, {
      target: { value: '2025-05-10' }, // Before hotWindowCutoffIso (2026-09-01)
    });

    fireEvent.click(screen.getByRole('button', { name: /Save Expense/i }));

    await waitFor(() => {
      expect(mockState.createExpense).toHaveBeenCalledTimes(1);
      expect(mockState.syncHistoricalExpenseRecord).toHaveBeenCalledWith('exp_new_123', false);
      expect(mockState.fetchExpenseCategoryTotals).toHaveBeenCalledTimes(2);
      expect(mockState.fetchAllDocsPaginated).toHaveBeenCalledTimes(2);
    });
  });
});
