import { Edit3, Plus, Search, Trash2, X } from 'lucide-react';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { CompactExpandableRow, CompactSection } from '../components/CompactSection';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { useAuth } from '../contexts/AuthContext';
import { useShopData } from '../contexts/ShopDataContext';
import { useToast } from '../contexts/ToastContext';
import { computeTopActivityValues } from '../services/recordSearchService';
import {
  createExpense,
  createExpenseCategory,
  deleteExpense,
  updateExpense,
} from '../services/expensesService';
import {
  clearExpenseCategoryBreakdownCache,
  type ExpenseCategoryBreakdownRow,
  fetchAllDocsPaginated,
  fetchExpenseCategoryTotals,
  getCachedExpenseCategoryBreakdown,
  getExpenseCategoryBreakdownCacheEpoch,
  setCachedExpenseCategoryBreakdown,
} from '../services/ledgerQueryService';
import type { Expense, PaymentMethod } from '../types/shop';
import {
  formatDateDDMMYYYY,
  formatMonthLabel,
  formatNumber,
  formatPKR,
  getKarachiDateIso,
  getMonthKey,
  getPreviousMonthKey,
  roundMoney,
  roundMoneyUp,
} from '../utils/formatters';
import { getSafeUserErrorMessage } from '../utils/userErrorMessage';

const expenseBreakdownInFlight = new Map<string, Promise<ExpenseCategoryBreakdownRow[]>>();

interface ExpenseMobileRowProps {
  exp: Expense;
  isExpanded: boolean;
  isDeleting: boolean;
  onToggle: (id: string) => void;
  onEdit: (exp: Expense) => void;
  onDelete: (exp: Expense) => void;
}

const ExpenseMobileRow = memo(function ExpenseMobileRow({
  exp,
  isExpanded,
  isDeleting,
  onToggle,
  onEdit,
  onDelete,
}: ExpenseMobileRowProps) {
  return (
    <CompactExpandableRow
      title={exp.title}
      subtitle={`${formatDateDDMMYYYY(exp.expenseDate)} · ${exp.categoryName} · ${exp.paymentMethod}`}
      rightPrimary={formatPKR(exp.amount)}
      isExpanded={isExpanded}
      onToggle={() => onToggle(exp.id)}
      expandedContent={
        <div className="space-y-2">
          {exp.notes && (
            <p className="text-xs text-[var(--cm-text-secondary)]">Notes: {exp.notes}</p>
          )}
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => onEdit(exp)}
              className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
            >
              <Edit3 className="w-3.5 h-3.5" />
              <span>Edit</span>
            </button>
            <button
              type="button"
              disabled={isDeleting}
              onClick={() => onDelete(exp)}
              className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-[var(--cm-danger)] bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
            >
              <Trash2 className="w-3.5 h-3.5" />
              <span>{isDeleting ? 'Deleting...' : 'Delete'}</span>
            </button>
          </div>
        </div>
      }
    />
  );
});

interface ExpenseDesktopRowProps {
  exp: Expense;
  isDeleting: boolean;
  onEdit: (exp: Expense) => void;
  onDelete: (exp: Expense) => void;
}

const ExpenseDesktopRow = memo(function ExpenseDesktopRow({
  exp,
  isDeleting,
  onEdit,
  onDelete,
}: ExpenseDesktopRowProps) {
  return (
    <tr className="cm-row-auto-visibility hover:bg-[var(--cm-bg-hover)]">
      <td className="py-2 px-3 font-mono-num whitespace-nowrap text-xs text-[var(--cm-text-secondary)]">
        {formatDateDDMMYYYY(exp.expenseDate)}
      </td>
      <td className="py-2 px-3 font-medium text-[var(--cm-text-primary)]">{exp.title}</td>
      <td className="py-2 px-3 text-xs text-[var(--cm-text-secondary)]">{exp.categoryName}</td>
      <td className="py-2 px-3 text-xs text-[var(--cm-text-secondary)]">{exp.paymentMethod}</td>
      <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-text-primary)]">
        {formatPKR(exp.amount)}
      </td>
      <td className="py-2 px-3 text-xs text-[var(--cm-text-muted)]">{exp.notes || '—'}</td>
      <td className="py-2 px-3 text-right whitespace-nowrap">
        <div className="inline-flex items-center gap-1">
          <button
            type="button"
            onClick={() => onEdit(exp)}
            aria-label={`Edit ${exp.title}`}
            title="Edit expense"
            className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-accent-text)] rounded cursor-pointer"
          >
            <Edit3 className="w-4 h-4" />
          </button>
          <button
            type="button"
            disabled={isDeleting}
            onClick={() => onDelete(exp)}
            aria-label={`Delete ${exp.title}`}
            title={isDeleting ? 'Deleting...' : 'Delete expense'}
            className="inline-flex items-center gap-1 p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] rounded disabled:opacity-50 cursor-pointer"
          >
            <Trash2 className="w-4 h-4" />
            {isDeleting && (
              <span className="text-xs font-medium text-[var(--cm-danger)]">Deleting...</span>
            )}
          </button>
        </div>
      </td>
    </tr>
  );
});

export function ExpensesPage() {
  const { user, shopId } = useAuth();
  const activeShopId = shopId || user?.uid || '';
  const {
    expenses,
    expenseCategories,
    expenseCategoriesLoading,
    expenseCategoriesError,
    ensureExpenseCategoriesLoaded,
    hotWindowCutoffIso,
    lifetimeKPIs,
    refreshLifetimeKPIsIfStale,
    ensureDateRangeLoaded,
    loadOlderExpenses,
    hasOlderExpenses,
    loadingOlderExpenses,
    syncHistoricalExpenseRecord,
  } = useShopData();

  useEffect(() => {
    void ensureExpenseCategoriesLoaded?.();
  }, [ensureExpenseCategoriesLoaded]);

  useEffect(() => {
    void refreshLifetimeKPIsIfStale?.();
  }, [refreshLifetimeKPIsIfStale]);
  const { showToast } = useToast();
  const todayIso = getKarachiDateIso();
  const [serverCategoryBreakdown, setServerCategoryBreakdown] = useState<
    ExpenseCategoryBreakdownRow[] | null
  >(null);
  const [categoryBreakdownRefreshSeq, setCategoryBreakdownRefreshSeq] = useState(0);
  const lastHandledRefreshSeqRef = useRef(0);

  const [title, setTitle] = useState('');
  const [categoryId, setCategoryId] = useState('');
  const [amount, setAmount] = useState('');
  const [expenseDate, setExpenseDate] = useState(todayIso);
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('Cash');
  const [notes, setNotes] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const submitLockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);

  // Custom Category inline
  const [showCustomCat, setShowCustomCat] = useState(false);
  const [customCatName, setCustomCatName] = useState('');
  const [addingCustomCat, setAddingCustomCat] = useState(false);
  const addingCustomCatLockRef = useRef(false);

  // Filters & Mobile Expandable State
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [filterCatId, setFilterCatId] = useState('');
  const [expandedExpenseId, setExpandedExpenseId] = useState<string | null>(null);
  const [deletingExpenseId, setDeletingExpenseId] = useState<string | null>(null);
  const deletingExpenseIdRef = useRef<string | null>(null);
  const [renderLimit, setRenderLimit] = useState(10);

  useEffect(() => {
    setRenderLimit(10);
  }, [deferredSearch, filterCatId]);

  // Edit Modal
  const [editing, setEditing] = useState<Expense | null>(null);
  const [editTitle, setEditTitle] = useState('');
  const [editCatId, setEditCatId] = useState('');
  const [editAmount, setEditAmount] = useState('');
  const [editDate, setEditDate] = useState('');
  const [editPayment, setEditPayment] = useState<PaymentMethod>('Cash');
  const [editNotes, setEditNotes] = useState('');
  const [savingEdit, setSavingEdit] = useState(false);
  const savingEditLockRef = useRef(false);

  const expenseCategoryOptions = useMemo<SearchableSelectOption[]>(() => {
    const countMap = new Map<string, number>();
    for (const e of expenses) {
      countMap.set(e.categoryId, (countMap.get(e.categoryId) || 0) + 1);
    }
    return expenseCategories.map((c) => {
      const count = countMap.get(c.id) || 0;
      return {
        value: c.id,
        label: c.name,
        subtitle: c.isDefault ? 'Default category' : 'Custom category',
        meta: count > 0 ? `${count} recorded` : undefined,
      };
    });
  }, [expenseCategories, expenses]);

  const paymentMethodOptions = useMemo<SearchableSelectOption[]>(
    () => [
      { value: 'Cash', label: 'Cash', subtitle: 'Cash expense payment' },
      { value: 'Online', label: 'Online', subtitle: 'Bank / wallet transfer' },
    ],
    []
  );

  const frequentExpenseCategoryIds = useMemo(
    () => computeTopActivityValues(expenses, (e) => e.categoryId, 5),
    [expenses]
  );

  const totals = useMemo(() => {
    const curMonth = getMonthKey(todayIso);
    const curYear = todayIso.slice(0, 4);
    let daily = 0;
    let monthly = 0;
    let yearly = 0;
    for (const e of expenses) {
      if (e.expenseDate === todayIso) daily = roundMoney(daily + e.amount);
      if (getMonthKey(e.expenseDate) === curMonth) monthly = roundMoney(monthly + e.amount);
      if (e.expenseDate.slice(0, 4) === curYear) yearly = roundMoney(yearly + e.amount);
    }
    if (lifetimeKPIs && lifetimeKPIs.yearStr === curYear) {
      yearly = lifetimeKPIs.yearlyExpenses;
    }
    return { daily, monthly, yearly };
  }, [expenses, todayIso, lifetimeKPIs]);

  useEffect(() => {
    let mk = getMonthKey(todayIso);
    for (let i = 0; i < 5; i += 1) {
      mk = getPreviousMonthKey(mk);
    }
    const sixMonthStart = `${mk}-01`;
    if (sixMonthStart < hotWindowCutoffIso) {
      void ensureDateRangeLoaded(sixMonthStart, todayIso, ['expenses']);
    }
  }, [todayIso, hotWindowCutoffIso, ensureDateRangeLoaded]);

  const totalExpenses = lifetimeKPIs?.totalExpenses;
  const expenseCategoriesSignature = useMemo(
    () => expenseCategories.map((c) => `${c.id}:${c.name}`).join('|'),
    [expenseCategories]
  );

  useEffect(() => {
    setServerCategoryBreakdown(null);
  }, [activeShopId]);

  useEffect(() => {
    if (!activeShopId || expenseCategories.length === 0 || totalExpenses === undefined) return;
    const cacheKey = `${activeShopId}::${totalExpenses}::${expenseCategoriesSignature}::${categoryBreakdownRefreshSeq}`;
    const forceSeqRefresh = categoryBreakdownRefreshSeq !== lastHandledRefreshSeqRef.current;
    if (forceSeqRefresh) {
      lastHandledRefreshSeqRef.current = categoryBreakdownRefreshSeq;
      clearExpenseCategoryBreakdownCache(activeShopId);
    } else {
      const cached = getCachedExpenseCategoryBreakdown(activeShopId, cacheKey);
      if (cached) {
        setServerCategoryBreakdown(cached);
        return;
      }
    }

    let cancelled = false;
    const catIds = expenseCategories.map((c) => c.id);
    const nameById = new Map(expenseCategories.map((c) => [c.id, c.name]));
    const requestEpoch = getExpenseCategoryBreakdownCacheEpoch(activeShopId);

    let task = forceSeqRefresh ? undefined : expenseBreakdownInFlight.get(cacheKey);
    if (!task) {
      task = (async (): Promise<ExpenseCategoryBreakdownRow[]> => {
        const res = await fetchExpenseCategoryTotals(activeShopId, catIds, totalExpenses);
        if (res.matched) {
          const rows = Object.entries(res.byCategoryId)
            .filter(([, entry]) => entry.amount > 0)
            .map(([catId, entry]) => ({
              name: nameById.get(catId) || 'Other',
              total: entry.amount,
            }))
            .sort((a, b) => b.total - a.total);
          setCachedExpenseCategoryBreakdown(activeShopId, cacheKey, rows, requestEpoch);
          return rows;
        }
        // Fallback when orphan/deleted category expenses exist so totals remain exact
        const { items: allExpenses } = await fetchAllDocsPaginated<Expense>(
          activeShopId,
          'expenses',
          'expenseDate'
        );
        const map = new Map<string, number>();
        for (const exp of allExpenses) {
          map.set(exp.categoryName, roundMoney((map.get(exp.categoryName) || 0) + exp.amount));
        }
        const rows = Array.from(map.entries())
          .map(([name, total]) => ({ name, total }))
          .sort((a, b) => b.total - a.total);
        setCachedExpenseCategoryBreakdown(activeShopId, cacheKey, rows, requestEpoch);
        return rows;
      })().finally(() => {
        if (expenseBreakdownInFlight.get(cacheKey) === task) {
          expenseBreakdownInFlight.delete(cacheKey);
        }
      });
      expenseBreakdownInFlight.set(cacheKey, task);
    }

    void task
      .then((rows) => {
        if (cancelled) return;
        setServerCategoryBreakdown(rows);
      })
      .catch((err) => {
        console.warn('Expense category breakdown fetch skipped:', err);
      });

    return () => {
      cancelled = true;
    };
    // Signatures and refresh seq capture category/refresh triggers without re-running on local expense changes during 800ms KPI debouncing
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeShopId, totalExpenses, expenseCategoriesSignature, categoryBreakdownRefreshSeq]);

  const localCategoryBreakdown = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of expenses) {
      map.set(e.categoryName, roundMoney((map.get(e.categoryName) || 0) + e.amount));
    }
    return Array.from(map.entries())
      .map(([name, total]) => ({ name, total }))
      .sort((a, b) => b.total - a.total);
  }, [expenses]);

  const categoryBreakdown = serverCategoryBreakdown ?? localCategoryBreakdown;

  const monthlyComparisonSeries = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of expenses) {
      const mk = getMonthKey(e.expenseDate);
      map.set(mk, roundMoney((map.get(mk) || 0) + e.amount));
    }
    return Array.from(map.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .slice(-6)
      .map(([mk, total]) => ({ month: formatMonthLabel(mk), total }));
  }, [expenses]);

  const handleSaveExpense = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || submitLockRef.current) return;
    setError(null);

    const trimmedTitle = title.trim();
    if (!trimmedTitle) {
      setError('Please enter a valid expense title.');
      return;
    }

    const cat = expenseCategories.find((c) => c.id === (categoryId || expenseCategories[0]?.id));
    if (!cat) {
      setError('Please select an expense category.');
      return;
    }
    const rawAmt = Number(amount);
    if (!Number.isFinite(rawAmt) || rawAmt <= 0) {
      setError('Amount must be greater than zero.');
      return;
    }
    const amt = roundMoneyUp(rawAmt);

    submitLockRef.current = true;
    setSubmitting(true);
    try {
      const newExpenseId = await createExpense(activeShopId, {
        title: trimmedTitle,
        categoryId: cat.id,
        categoryName: cat.name,
        amount: amt,
        expenseDate,
        paymentMethod,
        notes,
      });
      clearExpenseCategoryBreakdownCache(activeShopId);
      if (expenseDate < hotWindowCutoffIso) {
        await syncHistoricalExpenseRecord(newExpenseId, false);
        setCategoryBreakdownRefreshSeq((seq) => seq + 1);
      }
      showToast({
        title: 'Expense saved',
        message: `${trimmedTitle} (${formatPKR(amt)})`,
        tone: 'success',
      });
      setTitle('');
      setAmount('');
      setNotes('');
    } catch (err) {
      setError(getSafeUserErrorMessage(err, 'Failed to save expense.'));
    } finally {
      submitLockRef.current = false;
      setSubmitting(false);
    }
  };

  const handleAddCustomCategory = async () => {
    if (!activeShopId || !customCatName.trim() || addingCustomCatLockRef.current) return;
    addingCustomCatLockRef.current = true;
    setAddingCustomCat(true);
    try {
      const id = await createExpenseCategory(activeShopId, customCatName.trim());
      await ensureExpenseCategoriesLoaded?.(true);
      setCategoryId(id);
      setCustomCatName('');
      setShowCustomCat(false);
    } catch (err) {
      showToast({
        title: 'Failed to add category',
        message: getSafeUserErrorMessage(err, 'Could not create expense category.'),
        tone: 'error',
      });
    } finally {
      addingCustomCatLockRef.current = false;
      setAddingCustomCat(false);
    }
  };

  const openEdit = useCallback((exp: Expense) => {
    setEditing(exp);
    setEditTitle(exp.title);
    setEditCatId(exp.categoryId);
    setEditAmount(String(roundMoneyUp(exp.amount)));
    setEditDate(exp.expenseDate);
    setEditPayment(exp.paymentMethod);
    setEditNotes(exp.notes);
  }, []);

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || !editing || savingEditLockRef.current) return;

    const trimmedEditTitle = editTitle.trim();
    if (!trimmedEditTitle) {
      showToast({ title: 'Validation error', message: 'Expense title cannot be empty.', tone: 'error' });
      return;
    }

    const cat = expenseCategories.find((c) => c.id === editCatId);
    if (!cat) {
      showToast({ title: 'Validation error', message: 'Please select a valid expense category.', tone: 'error' });
      return;
    }

    const rawEditAmt = Number(editAmount);
    if (!Number.isFinite(rawEditAmt) || rawEditAmt <= 0) {
      showToast({ title: 'Validation error', message: 'Amount must be greater than zero.', tone: 'error' });
      return;
    }
    const roundedEditAmt = roundMoneyUp(rawEditAmt);

    savingEditLockRef.current = true;
    setSavingEdit(true);
    try {
      await updateExpense(
        activeShopId,
        editing.id,
        {
          title: trimmedEditTitle,
          categoryId: cat.id,
          categoryName: cat.name,
          amount: roundedEditAmt,
          expenseDate: editDate,
          paymentMethod: editPayment,
          notes: editNotes,
        },
        { previousExpenseDate: editing.expenseDate }
      );
      if (editing.expenseDate < hotWindowCutoffIso || editDate < hotWindowCutoffIso) {
        await syncHistoricalExpenseRecord(editing.id, false);
      }
      if (editing.categoryId !== cat.id || editing.amount !== roundedEditAmt || editing.categoryName !== cat.name) {
        clearExpenseCategoryBreakdownCache(activeShopId);
        setCategoryBreakdownRefreshSeq((seq) => seq + 1);
      }
      showToast({ title: 'Expense updated', message: trimmedEditTitle, tone: 'success' });
      setEditing(null);
    } catch (err) {
      showToast({
        title: 'Update failed',
        message: getSafeUserErrorMessage(err, 'Failed to update expense.'),
        tone: 'error',
      });
    } finally {
      savingEditLockRef.current = false;
      setSavingEdit(false);
    }
  };

  const handleDeleteExpense = useCallback(
    async (exp: Expense) => {
      if (!activeShopId || deletingExpenseIdRef.current) return;
      deletingExpenseIdRef.current = exp.id;
      setDeletingExpenseId(exp.id);
      try {
        await deleteExpense(activeShopId, exp);
        clearExpenseCategoryBreakdownCache(activeShopId);
        if (exp.expenseDate < hotWindowCutoffIso) {
          await syncHistoricalExpenseRecord(exp.id, true);
        }
        showToast({ title: 'Expense deleted', message: exp.title, tone: 'info' });
      } catch (err) {
        showToast({
          title: 'Delete failed',
          message: getSafeUserErrorMessage(err, 'Failed to delete expense.'),
          tone: 'error',
        });
      } finally {
        deletingExpenseIdRef.current = null;
        setDeletingExpenseId(null);
      }
    },
    [activeShopId, hotWindowCutoffIso, syncHistoricalExpenseRecord, showToast]
  );

  const handleToggleExpenseExpand = useCallback((id: string) => {
    setExpandedExpenseId((cur) => (cur === id ? null : id));
  }, []);

  const filteredExpenses = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return expenses.filter((e) => {
      if (filterCatId && e.categoryId !== filterCatId) return false;
      if (q && !`${e.title} ${e.categoryName} ${e.notes}`.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [expenses, deferredSearch, filterCatId]);

  const visibleExpenses = useMemo(
    () => filteredExpenses.slice(0, renderLimit),
    [filteredExpenses, renderLimit]
  );

  const tooltipContentStyle = {
    backgroundColor: 'var(--cm-chart-tooltip-bg)',
    borderColor: 'var(--cm-chart-tooltip-border)',
    color: 'var(--cm-text-primary)',
    borderRadius: '8px',
    fontSize: '12px',
  };

  return (
    <div className="space-y-4">
      {/* Daily, Monthly, Yearly Expense Totals */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
        <div className="cm-surface border rounded-xl p-3 min-w-0">
          <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Daily Expenses (Today)</div>
          <div className="mt-0.5 text-sm sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] break-words">
            {formatPKR(totals.daily)}
          </div>
        </div>
        <div className="cm-surface border rounded-xl p-3 min-w-0">
          <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Monthly Expenses</div>
          <div className="mt-0.5 text-sm sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] break-words">
            {formatPKR(totals.monthly)}
          </div>
        </div>
        <div className="col-span-2 sm:col-span-1 cm-surface border rounded-xl p-3 min-w-0">
          <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Yearly Expenses</div>
          <div className="mt-0.5 text-sm sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] break-words">
            {formatPKR(totals.yearly)}
          </div>
        </div>
      </div>

      {/* Simple Expense Entry Form */}
      <CompactSection
        title="Add Business Expense"
        subtitle="Automatically updates net profit & loss"
        collapsible={true}
        defaultOpen={false}
        bodyClassName="p-3.5 sm:p-4 space-y-3"
      >
        {error && (
          <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
            {error}
          </div>
        )}

        <form onSubmit={handleSaveExpense} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            <div>
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">Expense Title *</label>
              <input
                type="text"
                required
                maxLength={150}
                placeholder="e.g., November Shop Rent"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="w-full min-h-[38px] px-3 py-1.5 text-sm cm-input border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div>
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-medium text-[var(--cm-text-secondary)]">Category *</label>
                <div className="flex items-center gap-2">
                  {expenseCategoriesLoading && expenseCategories.length === 0 && (
                    <span className="text-[11px] text-[var(--cm-text-muted)]">Loading...</span>
                  )}
                  {expenseCategoriesError && expenseCategories.length === 0 && (
                    <button
                      type="button"
                      onClick={() => void ensureExpenseCategoriesLoaded?.(true)}
                      className="text-[11px] font-semibold text-[var(--cm-danger)] hover:underline cursor-pointer"
                    >
                      Retry load
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => setShowCustomCat((v) => !v)}
                    className="text-[11px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    + Custom
                  </button>
                </div>
              </div>
              <SearchableSelect
                size="sm"
                ariaLabel="Select expense category"
                suggestionScope="expense-category"
                suggestedValues={frequentExpenseCategoryIds}
                options={expenseCategoryOptions}
                value={categoryId || expenseCategories[0]?.id || ''}
                onChange={setCategoryId}
                placeholder={expenseCategoriesLoading && expenseCategories.length === 0 ? 'Loading categories...' : 'Search category...'}
                searchPlaceholder="Type category name..."
                noResultsMessage={expenseCategoriesLoading ? 'Loading categories...' : 'No expense categories found'}
              />
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">Amount (PKR) *</label>
                <input
                  type="number"
                  required
                  min={1}
                  step="0.01"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  onBlur={(e) => {
                    const raw = e.target.value.trim();
                    if (!raw) return;
                    const num = Number(raw);
                    if (Number.isFinite(num) && num > 0) {
                      setAmount(String(roundMoneyUp(num)));
                    }
                  }}
                  className="w-full min-h-[38px] px-2.5 py-1.5 text-sm cm-input border rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>

              <div>
                <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">Date *</label>
                <input
                  type="date"
                  required
                  value={expenseDate}
                  onChange={(e) => setExpenseDate(e.target.value)}
                  className="w-full min-h-[38px] px-2 py-1.5 text-xs sm:text-sm cm-input border rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>
            </div>

            <div>
              <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">Payment Method</span>
              <div className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[38px]">
                {(['Cash', 'Online'] as PaymentMethod[]).map((method) => (
                  <button
                    key={method}
                    type="button"
                    onClick={() => setPaymentMethod(method)}
                    className={`text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      paymentMethod === method
                        ? 'bg-[var(--cm-bg-surface)] text-[var(--cm-accent-text)] border border-[var(--cm-border)] shadow-2xs'
                        : 'text-[var(--cm-text-secondary)] hover:text-[var(--cm-text-primary)]'
                    }`}
                  >
                    {method}
                  </button>
                ))}
              </div>
            </div>

            <div className="sm:col-span-2">
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">Notes (Optional)</label>
              <input
                type="text"
                maxLength={500}
                placeholder="Optional note"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full min-h-[38px] px-3 py-1.5 text-sm cm-input border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>
          </div>

          {showCustomCat && (
            <div className="p-3 bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] rounded-lg flex flex-wrap gap-2 items-center">
              <input
                type="text"
                placeholder="New custom category name..."
                value={customCatName}
                onChange={(e) => setCustomCatName(e.target.value)}
                className="min-h-[38px] px-3 py-1.5 text-sm cm-input border rounded-lg flex-1 min-w-[180px]"
              />
              <button
                type="button"
                disabled={addingCustomCat}
                onClick={() => void handleAddCustomCategory()}
                className="min-h-[38px] px-3 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {addingCustomCat ? 'Adding...' : 'Add Category'}
              </button>
              <button
                type="button"
                disabled={addingCustomCat}
                onClick={() => setShowCustomCat(false)}
                className="min-h-[38px] px-3 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] border border-[var(--cm-border)] rounded-lg bg-[var(--cm-bg-surface)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 cursor-pointer"
              >
                Cancel
              </button>
            </div>
          )}

          <div className="flex justify-end pt-1">
            <button
              type="submit"
              disabled={submitting}
              className="w-full sm:w-auto min-h-[42px] inline-flex items-center justify-center gap-1.5 px-5 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              {submitting ? 'Saving...' : 'Save Expense'}
            </button>
          </div>
        </form>
      </CompactSection>

      {/* Expense Analytics Charts (Collapsible) */}
      <CompactSection
        title="Expense Analytics Charts"
        subtitle="Category breakdown & 6-month trend"
        collapsible={true}
        defaultOpen={false}
        bodyClassName="p-3.5 sm:p-4"
      >
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
          <div className="space-y-2">
            <h3 className="text-xs sm:text-sm font-semibold text-[var(--cm-text-primary)]">Category-Wise Breakdown</h3>
            <div className="h-52 sm:h-60">
              {categoryBreakdown.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--cm-text-muted)]">
                  No expenses recorded yet.
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={categoryBreakdown} margin={{ top: 6, right: 8, left: -12, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--cm-chart-grid)" vertical={false} />
                    <XAxis dataKey="name" tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <YAxis tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <Tooltip formatter={(v) => formatPKR(Number(v ?? 0))} contentStyle={tooltipContentStyle} />
                    <Bar dataKey="total" name="Amount (PKR)" fill="#eab308" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>

          <div className="space-y-2">
            <h3 className="text-xs sm:text-sm font-semibold text-[var(--cm-text-primary)]">Monthly Expense Comparison</h3>
            <div className="h-52 sm:h-60">
              {monthlyComparisonSeries.length === 0 ? (
                <div className="h-full flex items-center justify-center text-xs text-[var(--cm-text-muted)]">
                  No monthly comparison data yet.
                </div>
              ) : (
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={monthlyComparisonSeries} margin={{ top: 6, right: 8, left: -12, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--cm-chart-grid)" vertical={false} />
                    <XAxis dataKey="month" tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <YAxis tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <Tooltip formatter={(v) => formatPKR(Number(v ?? 0))} contentStyle={tooltipContentStyle} />
                    <Bar dataKey="total" name="Monthly Expense (PKR)" fill="#65a30d" radius={[4, 4, 0, 0]} />
                  </BarChart>
                </ResponsiveContainer>
              )}
            </div>
          </div>
        </div>
      </CompactSection>

      {/* Expense Ledger */}
      <CompactSection
        title="Expense History"
        summary={`${filteredExpenses.length} records`}
        collapsible={true}
        defaultOpen={false}
      >
        <div className="p-3 sm:p-4 border-b border-[var(--cm-border)] grid grid-cols-1 sm:grid-cols-12 gap-2">
          <div className="relative sm:col-span-7">
            <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search expenses..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="w-full min-h-[38px] pl-9 pr-3 py-1.5 text-sm cm-input border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
            />
          </div>
          <div className="sm:col-span-5">
            <SearchableSelect
              size="sm"
              ariaLabel="Filter by expense category"
              suggestionScope="expense-category"
              suggestedValues={frequentExpenseCategoryIds}
              options={expenseCategoryOptions}
              value={filterCatId}
              onChange={setFilterCatId}
              emptyOptionLabel="All Categories"
              placeholder="All Categories"
              searchPlaceholder="Search category..."
            />
          </div>
        </div>

        {filteredExpenses.length === 0 ? (
          <div className="p-6 text-center text-xs sm:text-sm text-[var(--cm-text-muted)]">No expenses found.</div>
        ) : (
          <>
            {/* Mobile Compact Expandable List */}
            <div className="md:hidden divide-y divide-[var(--cm-border)]">
              {visibleExpenses.map((exp) => (
                <ExpenseMobileRow
                  key={exp.id}
                  exp={exp}
                  isExpanded={expandedExpenseId === exp.id}
                  isDeleting={deletingExpenseId === exp.id}
                  onToggle={handleToggleExpenseExpand}
                  onEdit={openEdit}
                  onDelete={handleDeleteExpense}
                />
              ))}
            </div>

            {/* Desktop Dense Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">Title</th>
                    <th className="py-2.5 px-3">Category</th>
                    <th className="py-2.5 px-3">Payment</th>
                    <th className="py-2.5 px-3 text-right">Amount</th>
                    <th className="py-2.5 px-3">Notes</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                  {visibleExpenses.map((exp) => (
                    <ExpenseDesktopRow
                      key={exp.id}
                      exp={exp}
                      isDeleting={deletingExpenseId === exp.id}
                      onEdit={openEdit}
                      onDelete={handleDeleteExpense}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            {(filteredExpenses.length > visibleExpenses.length || hasOlderExpenses) && (
              <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[var(--cm-text-muted)] font-mono-num">
                  Showing {formatNumber(visibleExpenses.length)} of {formatNumber(filteredExpenses.length)} expenses (
                  {formatNumber(expenses.length)} loaded)
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {filteredExpenses.length > visibleExpenses.length && (
                    <>
                      <button
                        type="button"
                        onClick={() => setRenderLimit((n) => n + 10)}
                        className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                      >
                        Show {Math.min(10, filteredExpenses.length - visibleExpenses.length)} more
                      </button>
                      <button
                        type="button"
                        onClick={() => setRenderLimit(filteredExpenses.length)}
                        className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                      >
                        Show all ({formatNumber(filteredExpenses.length)})
                      </button>
                    </>
                  )}
                  {hasOlderExpenses && (
                    <button
                      type="button"
                      disabled={loadingOlderExpenses}
                      onClick={() => void loadOlderExpenses()}
                      className="min-h-[36px] px-3.5 py-1.5 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                    >
                      {loadingOlderExpenses ? 'Loading older expenses…' : 'Load Older Expenses'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </CompactSection>

      {/* Edit Expense Modal */}
      {editing && (
        <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-center justify-center p-4">
          <div className="cm-surface border rounded-xl w-full max-w-md p-6 space-y-4">
            <div className="flex items-center justify-between border-b border-[var(--cm-border)] pb-3">
              <h3 className="text-base font-semibold text-[var(--cm-text-primary)]">Edit Expense</h3>
              <button
                type="button"
                onClick={() => setEditing(null)}
                className="p-1 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div>
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Title</label>
                <input
                  type="text"
                  required
                  value={editTitle}
                  onChange={(e) => setEditTitle(e.target.value)}
                  className="w-full px-3 py-2 text-sm cm-input border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Category</label>
                <SearchableSelect
                  ariaLabel="Edit expense category"
                  suggestionScope="expense-category"
                  suggestedValues={frequentExpenseCategoryIds}
                  options={expenseCategoryOptions}
                  value={editCatId}
                  onChange={setEditCatId}
                  placeholder="Search category..."
                  searchPlaceholder="Type category name..."
                />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Amount (PKR)</label>
                  <input
                    type="number"
                    required
                    min={1}
                    step="0.01"
                    value={editAmount}
                    onChange={(e) => setEditAmount(e.target.value)}
                    onBlur={(e) => {
                      const raw = e.target.value.trim();
                      if (!raw) return;
                      const num = Number(raw);
                      if (Number.isFinite(num) && num > 0) {
                        setEditAmount(String(roundMoneyUp(num)));
                      }
                    }}
                    className="w-full px-3 py-2 text-sm cm-input border rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Date</label>
                  <input
                    type="date"
                    required
                    value={editDate}
                    onChange={(e) => setEditDate(e.target.value)}
                    className="w-full px-3 py-2 text-sm cm-input border rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Payment Method</label>
                <SearchableSelect
                  ariaLabel="Edit expense payment method"
                  showFrequentSection={false}
                  options={paymentMethodOptions}
                  value={editPayment}
                  onChange={(val) => setEditPayment((val || 'Cash') as PaymentMethod)}
                  placeholder="Select payment method..."
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Notes</label>
                <input
                  type="text"
                  value={editNotes}
                  onChange={(e) => setEditNotes(e.target.value)}
                  className="w-full px-3 py-2 text-sm cm-input border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={savingEdit}
                  onClick={() => setEditing(null)}
                  className="px-4 py-2 text-sm font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {savingEdit ? 'Updating...' : 'Update Expense'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
