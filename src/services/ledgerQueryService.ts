import {
  collection,
  count,
  documentId,
  getAggregateFromServer,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  startAfter,
  sum,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  SaleReturn,
  StockAdjustment,
  StockMovement,
  SupplierCredit,
} from '../types/shop';
import { getStockAdjustmentWriteOffCost } from '../utils/analytics';
import {
  addDaysToIso,
  getKarachiDateIso,
  getMonthKey,
  normalizeCustomerWhatsapp,
  roundMoney,
} from '../utils/formatters';
import { roundStockQty } from '../utils/packaging';
import {
  fetchAllStockAdjustmentsForExport,
  mergeByIdKeepingPrimary,
  type PaginatedResult,
} from './historyPaginationService';
import { isNetworkOrOfflineError } from './offlineSyncService';

export const ENABLE_GROUP2_WINDOWING = true;
export const ENABLE_GROUP2_SHEETS_DELTA = true;

export const GROUP2_HOT_WINDOW_DAYS = 7;
export const DEFAULT_CURSOR_PAGE_SIZE = 50;
export const EXPORT_PAGINATION_SIZE = 500;
export const RANGE_QUERY_PAGE_SIZE = 1000;
export const RANGE_CACHE_MAX_DOCS = 15_000;

export type HistoricalLedgerCollection =
  | 'sales'
  | 'saleItems'
  | 'purchases'
  | 'purchaseItems'
  | 'expenses'
  | 'stockMovements';

export const HISTORICAL_LEDGER_DATE_FIELDS: Record<HistoricalLedgerCollection, string> = {
  sales: 'saleDate',
  saleItems: 'saleDate',
  purchases: 'purchaseDate',
  purchaseItems: 'purchaseDate',
  expenses: 'expenseDate',
  stockMovements: 'movementDate',
};

export type DateRangeQueryableCollection =
  | HistoricalLedgerCollection
  | 'purchaseReturns'
  | 'salesReturns'
  | 'ownerWithdrawals'
  | 'customerPayments';

export interface CollectionCompletenessItem {
  allCount: number;
  datedCount: number;
  missingCount: number;
}

export interface ShopCompletenessStatus {
  allComplete: boolean;
  checkedAt: string;
  collections: Record<HistoricalLedgerCollection, CollectionCompletenessItem>;
}

export interface ShopLifetimeKPIs {
  overallRevenue: number;
  overallCogs: number;
  overallGrossProfit: number;
  retailRevenue: number;
  retailCogs: number;
  retailGrossProfit: number;
  retailSalesCount: number;
  wholesaleRevenue: number;
  wholesaleCogs: number;
  wholesaleGrossProfit: number;
  wholesaleSalesCount: number;
  totalReceivables: number;
  totalCustomerPaymentsCollected: number;
  totalExpenses: number;
  totalPurchases: number;
  totalDamagedExpiredMissingCost: number;
  monthlyDamagedExpiredMissingCost: number;
  totalPurchaseReturns: number;
  monthlyPurchaseReturns: number;
  totalCashRefundsFromSuppliers: number;
  totalSalesReturns: number;
  monthlySalesReturns: number;
  totalDamagedReturnWriteOffCost: number;
  monthlyDamagedReturnWriteOffCost: number;
  totalCustomerCashRefunds: number;
  availableCustomerCredits: number;
  ownerWithdrawalsCount: number;
  totalOwnerWithdrawalsCost: number;
  monthlyOwnerWithdrawalsCost: number;
  overallNetProfit: number;
  yearlySales: number;
  yearlyPurchases: number;
  yearlyExpenses: number;
  totalSalesCount: number;
  yearStr: string;
  fetchedAt: string;
}

export interface StaffAllTimeServerStats {
  staffId: string;
  totalOrders: number;
  allTimeRevenue: number;
  allTimeProfit: number;
  cashTotal: number;
  onlineTotal: number;
}

export interface FiscalPeriodServerTotals {
  period: string;
  sales: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  writeOffs?: number;
  netProfit: number;
  purchases: number;
  units: number;
}

export interface ExpenseCategoryAggregateResult {
  matched: boolean;
  expectedTotalExpenses: number;
  summedCategoryExpenses: number;
  byCategoryId: Record<string, { count: number; amount: number }>;
}

export function getHotWindowCutoffIso(
  days = GROUP2_HOT_WINDOW_DAYS,
  referenceTodayIso?: string
): string {
  const today = referenceTodayIso || getKarachiDateIso();
  const safeDays = Math.max(1, Math.floor(days));
  return addDaysToIso(today, -(safeDays - 1));
}

export function getMonthDateBounds(monthKey: string): { fromDate: string; toDate: string } {
  return {
    fromDate: `${monthKey}-01`,
    toDate: `${monthKey}-31`,
  };
}

export function getYearDateBounds(yearStr: string): { fromDate: string; toDate: string } {
  return {
    fromDate: `${yearStr}-01-01`,
    toDate: `${yearStr}-12-31`,
  };
}

function getMonthRangeBounds(fromMonth: string, toMonth: string): { fromDate: string; toDate: string } {
  return {
    fromDate: `${fromMonth}-01`,
    toDate: `${toMonth}-31`,
  };
}

export interface AggregateFieldSpec {
  type: 'count' | 'sum';
  field?: string;
  kind?: 'money' | 'qty';
}

export async function fetchAggregateTotalMinusCancelled<
  T extends Record<string, AggregateFieldSpec>,
>(
  shopId: string,
  colName: string,
  baseConstraints: QueryConstraint[],
  specs: T
): Promise<{ [K in keyof T]: number }> {
  const path = `shops/${shopId}/${colName}`;
  try {
    const colRef = collection(db, 'shops', shopId, colName);
    const aggSpec: Record<string, ReturnType<typeof count> | ReturnType<typeof sum>> = {};
    for (const [key, spec] of Object.entries(specs)) {
      aggSpec[key] = spec.type === 'count' ? count() : sum(spec.field || key);
    }

    const allQuery = query(colRef, ...baseConstraints);
    const cancelledQuery = query(colRef, ...baseConstraints, where('status', '==', 'cancelled'));

    const [allSnap, cancelledSnap] = await Promise.all([
      getAggregateFromServer(allQuery, aggSpec),
      getAggregateFromServer(cancelledQuery, aggSpec),
    ]);

    const allData = allSnap.data() as Record<string, unknown>;
    const cancelledData = cancelledSnap.data() as Record<string, unknown>;
    const result: Record<string, number> = {};

    for (const [key, spec] of Object.entries(specs)) {
      const allVal = Number(allData?.[key]) || 0;
      const cancelledVal = Number(cancelledData?.[key]) || 0;
      const diff = allVal - cancelledVal;
      if (spec.type === 'count') {
        result[key] = Math.max(0, Math.round(diff));
      } else if (spec.kind === 'qty') {
        result[key] = roundStockQty(diff);
      } else {
        result[key] = roundMoney(diff);
      }
    }

    return result as { [K in keyof T]: number };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchSingleAggregate<T extends Record<string, AggregateFieldSpec>>(
  shopId: string,
  colName: string,
  baseConstraints: QueryConstraint[],
  specs: T
): Promise<{ [K in keyof T]: number }> {
  const path = `shops/${shopId}/${colName}`;
  try {
    const colRef = collection(db, 'shops', shopId, colName);
    const aggSpec: Record<string, ReturnType<typeof count> | ReturnType<typeof sum>> = {};
    for (const [key, spec] of Object.entries(specs)) {
      aggSpec[key] = spec.type === 'count' ? count() : sum(spec.field || key);
    }
    const snap = await getAggregateFromServer(query(colRef, ...baseConstraints), aggSpec);
    const data = snap.data() as Record<string, unknown>;
    const result: Record<string, number> = {};
    for (const [key, spec] of Object.entries(specs)) {
      const val = Number(data?.[key]) || 0;
      if (spec.type === 'count') {
        result[key] = Math.max(0, Math.round(val));
      } else if (spec.kind === 'qty') {
        result[key] = roundStockQty(val);
      } else {
        result[key] = roundMoney(val);
      }
    }
    return result as { [K in keyof T]: number };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

const completenessSessionCache = new Map<string, ShopCompletenessStatus>();
const completenessInFlight = new Map<string, Promise<ShopCompletenessStatus>>();
const undatedDocsSessionCache = new Map<string, unknown[]>();
const undatedDocsInFlight = new Map<string, Promise<unknown[]>>();
const completenessCacheEpoch = new Map<string, number>();

function bumpCompletenessEpoch(shopId: string): void {
  completenessCacheEpoch.set(shopId, (completenessCacheEpoch.get(shopId) || 0) + 1);
}

export function clearCompletenessCache(shopId?: string): void {
  if (shopId) {
    bumpCompletenessEpoch(shopId);
    completenessSessionCache.delete(shopId);
    completenessInFlight.delete(shopId);
    const prefix = `${shopId}:`;
    for (const k of undatedDocsSessionCache.keys()) {
      if (k.startsWith(prefix)) undatedDocsSessionCache.delete(k);
    }
    for (const k of undatedDocsInFlight.keys()) {
      if (k.startsWith(prefix)) undatedDocsInFlight.delete(k);
    }
    return;
  }
  for (const k of completenessCacheEpoch.keys()) bumpCompletenessEpoch(k);
  for (const k of completenessSessionCache.keys()) bumpCompletenessEpoch(k);
  for (const k of completenessInFlight.keys()) bumpCompletenessEpoch(k);
  for (const k of undatedDocsSessionCache.keys()) {
    const sid = k.split(':')[0];
    if (sid) bumpCompletenessEpoch(sid);
  }
  for (const k of undatedDocsInFlight.keys()) {
    const sid = k.split(':')[0];
    if (sid) bumpCompletenessEpoch(sid);
  }
  completenessSessionCache.clear();
  completenessInFlight.clear();
  undatedDocsSessionCache.clear();
  undatedDocsInFlight.clear();
}

export async function verifyCollectionDateCompleteness(
  shopId: string,
  options?: { forceRefresh?: boolean }
): Promise<ShopCompletenessStatus> {
  if (!options?.forceRefresh) {
    const cached = completenessSessionCache.get(shopId);
    if (cached) return cached;
    const existing = completenessInFlight.get(shopId);
    if (existing) return existing;
  }

  const startEpoch = completenessCacheEpoch.get(shopId) || 0;
  const flightEntry: { promise?: Promise<ShopCompletenessStatus> } = {};
  const task = (async (): Promise<ShopCompletenessStatus> => {
    try {
      const colNames = Object.keys(HISTORICAL_LEDGER_DATE_FIELDS) as HistoricalLedgerCollection[];
      const entries = await Promise.all(
        colNames.map(async (colName) => {
          const dateField = HISTORICAL_LEDGER_DATE_FIELDS[colName];
          const colRef = collection(db, 'shops', shopId, colName);
          const [allSnap, datedSnap] = await Promise.all([
            getCountFromServer(query(colRef, where('ownerUid', '==', shopId))),
            getCountFromServer(
              query(colRef, where('ownerUid', '==', shopId), where(dateField, '>=', '0000-00-00'))
            ),
          ]);
          const allCount = Number(allSnap.data().count) || 0;
          const datedCount = Number(datedSnap.data().count) || 0;
          const missingCount = Math.max(0, allCount - datedCount);
          return [colName, { allCount, datedCount, missingCount }] as const;
        })
      );

      const collections = Object.fromEntries(entries) as Record<
        HistoricalLedgerCollection,
        CollectionCompletenessItem
      >;
      const allComplete = Object.values(collections).every((c) => c.missingCount === 0);
      const status: ShopCompletenessStatus = {
        allComplete,
        checkedAt: new Date().toISOString(),
        collections,
      };
      if ((completenessCacheEpoch.get(shopId) || 0) === startEpoch) {
        completenessSessionCache.set(shopId, status);
      }
      return status;
    } finally {
      if (completenessInFlight.get(shopId) === flightEntry.promise) {
        completenessInFlight.delete(shopId);
      }
    }
  })();

  flightEntry.promise = task;
  completenessInFlight.set(shopId, task);
  return task;
}

export async function fetchUndatedLedgerDocs<T extends { id: string }>(
  shopId: string,
  colName: HistoricalLedgerCollection,
  options?: { forceRefresh?: boolean }
): Promise<T[]> {
  const cacheKey = `${shopId}:${colName}`;
  if (!options?.forceRefresh) {
    const cached = undatedDocsSessionCache.get(cacheKey);
    if (cached) return cached as T[];
    const existing = undatedDocsInFlight.get(cacheKey);
    if (existing) return existing as Promise<T[]>;
  }

  const startEpoch = completenessCacheEpoch.get(shopId) || 0;
  const flightEntry: { promise?: Promise<unknown[]> } = {};
  const task = (async (): Promise<unknown[]> => {
    try {
      const dateField = HISTORICAL_LEDGER_DATE_FIELDS[colName];
      const allDocs = await fetchAllDocsPaginated<T & Record<string, unknown>>(
        shopId,
        colName,
        undefined,
        { pageSize: EXPORT_PAGINATION_SIZE, verifyCount: false }
      );
      const filtered = allDocs.items.filter((docData) => {
        const val = docData[dateField];
        return typeof val !== 'string' || val < '0000-00-00';
      });
      if ((completenessCacheEpoch.get(shopId) || 0) === startEpoch) {
        undatedDocsSessionCache.set(cacheKey, filtered);
      }
      return filtered;
    } finally {
      if (undatedDocsInFlight.get(cacheKey) === flightEntry.promise) {
        undatedDocsInFlight.delete(cacheKey);
      }
    }
  })();

  flightEntry.promise = task;
  undatedDocsInFlight.set(cacheKey, task);
  return task as Promise<T[]>;
}

export async function fetchShopLifetimeKPIs(
  shopId: string,
  yearStr?: string,
  options?: { stockAdjustments?: StockAdjustment[] }
): Promise<ShopLifetimeKPIs> {
  const todayIso = getKarachiDateIso();
  const targetYear = yearStr || todayIso.slice(0, 4);
  const currentMonth = getMonthKey(todayIso);
  const { fromDate: yStart, toDate: yEnd } = getYearDateBounds(targetYear);
  const { fromDate: mStart, toDate: mEnd } = getMonthDateBounds(currentMonth);

  const [
    salesLife,
    saleItemsLife,
    wholesaleSalesLife,
    wholesaleSaleItemsLife,
    customersLife,
    customerPaymentsLife,
    expensesLife,
    purchasesLife,
    salesYear,
    purchasesYear,
    expensesYear,
    allAdjustments,
    returnsLife,
    returnsMonth,
    salesReturnsLife,
    salesReturnsMonth,
    withdrawalsLife,
    withdrawalsMonth,
  ] = await Promise.all([
    fetchAggregateTotalMinusCancelled(shopId, 'sales', [where('ownerUid', '==', shopId)], {
      totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
      returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
      returnedCost: { type: 'sum', field: 'returnedCost', kind: 'money' },
      returnedDamagedCost: { type: 'sum', field: 'returnedDamagedCost', kind: 'money' },
      cashRefunded: { type: 'sum', field: 'cashRefunded', kind: 'money' },
      totalCount: { type: 'count' },
    }),
    // Exact lifetime COGS source is saleItems.lineCost minus returned sale cost
    fetchAggregateTotalMinusCancelled(shopId, 'saleItems', [where('ownerUid', '==', shopId)], {
      lineCost: { type: 'sum', field: 'lineCost', kind: 'money' },
    }),
    fetchAggregateTotalMinusCancelled(
      shopId,
      'sales',
      [where('ownerUid', '==', shopId), where('saleType', '==', 'wholesale')],
      {
        totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
        returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
        returnedCost: { type: 'sum', field: 'returnedCost', kind: 'money' },
        totalCount: { type: 'count' },
      }
    ),
    fetchAggregateTotalMinusCancelled(
      shopId,
      'saleItems',
      [where('ownerUid', '==', shopId), where('saleType', '==', 'wholesale')],
      {
        lineCost: { type: 'sum', field: 'lineCost', kind: 'money' },
      }
    ),
    fetchSingleAggregate(shopId, 'customers', [where('ownerUid', '==', shopId)], {
      outstandingBalance: { type: 'sum', field: 'outstandingBalance', kind: 'money' },
      creditBalance: { type: 'sum', field: 'creditBalance', kind: 'money' },
    }),
    fetchSingleAggregate(shopId, 'customerPayments', [where('ownerUid', '==', shopId)], {
      amount: { type: 'sum', field: 'amount', kind: 'money' },
    }),
    fetchSingleAggregate(shopId, 'expenses', [where('ownerUid', '==', shopId)], {
      amount: { type: 'sum', field: 'amount', kind: 'money' },
    }),
    fetchAggregateTotalMinusCancelled(shopId, 'purchases', [where('ownerUid', '==', shopId)], {
      totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
    }),
    fetchAggregateTotalMinusCancelled(
      shopId,
      'sales',
      [
        where('ownerUid', '==', shopId),
        where('saleDate', '>=', yStart),
        where('saleDate', '<=', yEnd),
      ],
      {
        totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
        returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
      }
    ),
    fetchAggregateTotalMinusCancelled(
      shopId,
      'purchases',
      [
        where('ownerUid', '==', shopId),
        where('purchaseDate', '>=', yStart),
        where('purchaseDate', '<=', yEnd),
      ],
      {
        totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
      }
    ),
    fetchSingleAggregate(
      shopId,
      'expenses',
      [
        where('ownerUid', '==', shopId),
        where('expenseDate', '>=', yStart),
        where('expenseDate', '<=', yEnd),
      ],
      {
        amount: { type: 'sum', field: 'amount', kind: 'money' },
      }
    ),
    options?.stockAdjustments
      ? Promise.resolve(options.stockAdjustments)
      : fetchAllStockAdjustmentsForExport(shopId),
    fetchSingleAggregate(shopId, 'purchaseReturns', [where('ownerUid', '==', shopId)], {
      totalReturnAmount: { type: 'sum', field: 'totalReturnAmount', kind: 'money' },
      cashRefundAmount: { type: 'sum', field: 'cashRefundAmount', kind: 'money' },
    }),
    fetchSingleAggregate(
      shopId,
      'purchaseReturns',
      [
        where('ownerUid', '==', shopId),
        where('returnDate', '>=', mStart),
        where('returnDate', '<=', mEnd),
      ],
      {
        totalReturnAmount: { type: 'sum', field: 'totalReturnAmount', kind: 'money' },
      }
    ),
    fetchSingleAggregate(shopId, 'salesReturns', [where('ownerUid', '==', shopId)], {
      totalReturnAmount: { type: 'sum', field: 'totalReturnAmount', kind: 'money' },
      cashRefundAmount: { type: 'sum', field: 'cashRefundAmount', kind: 'money' },
      totalDamagedCost: { type: 'sum', field: 'totalDamagedCost', kind: 'money' },
    }),
    fetchSingleAggregate(
      shopId,
      'salesReturns',
      [
        where('ownerUid', '==', shopId),
        where('returnDate', '>=', mStart),
        where('returnDate', '<=', mEnd),
      ],
      {
        totalReturnAmount: { type: 'sum', field: 'totalReturnAmount', kind: 'money' },
        totalDamagedCost: { type: 'sum', field: 'totalDamagedCost', kind: 'money' },
      }
    ),
    fetchSingleAggregate(shopId, 'ownerWithdrawals', [where('ownerUid', '==', shopId)], {
      totalCount: { type: 'count' },
      totalCost: { type: 'sum', field: 'totalCost', kind: 'money' },
    }),
    fetchSingleAggregate(
      shopId,
      'ownerWithdrawals',
      [
        where('ownerUid', '==', shopId),
        where('withdrawalDate', '>=', mStart),
        where('withdrawalDate', '<=', mEnd),
      ],
      {
        totalCost: { type: 'sum', field: 'totalCost', kind: 'money' },
      }
    ),
  ]);

  let totalDamagedExpiredMissingCost = 0;
  let monthlyDamagedExpiredMissingCost = 0;
  for (const adj of allAdjustments) {
    const cost = getStockAdjustmentWriteOffCost(adj);
    if (cost <= 0) continue;
    totalDamagedExpiredMissingCost = roundMoney(totalDamagedExpiredMissingCost + cost);
    if (getMonthKey(adj.adjustmentDate) === currentMonth) {
      monthlyDamagedExpiredMissingCost = roundMoney(monthlyDamagedExpiredMissingCost + cost);
    }
  }

  const overallRevenue = roundMoney(Math.max(0, salesLife.totalAmount - salesLife.returnedAmount));
  const overallCogs = roundMoney(Math.max(0, saleItemsLife.lineCost - salesLife.returnedCost));
  const overallGrossProfit = roundMoney(overallRevenue - overallCogs);
  const wholesaleRevenue = roundMoney(
    Math.max(0, wholesaleSalesLife.totalAmount - wholesaleSalesLife.returnedAmount)
  );
  const wholesaleCogs = roundMoney(
    Math.max(0, wholesaleSaleItemsLife.lineCost - wholesaleSalesLife.returnedCost)
  );
  const wholesaleGrossProfit = roundMoney(wholesaleRevenue - wholesaleCogs);
  const wholesaleSalesCount = Math.max(0, wholesaleSalesLife.totalCount);
  const retailRevenue = roundMoney(Math.max(0, overallRevenue - wholesaleRevenue));
  const retailCogs = roundMoney(Math.max(0, overallCogs - wholesaleCogs));
  const retailGrossProfit = roundMoney(retailRevenue - retailCogs);
  const retailSalesCount = Math.max(0, salesLife.totalCount - wholesaleSalesCount);
  const totalExpenses = roundMoney(expensesLife.amount);
  const totalPurchases = roundMoney(purchasesLife.totalAmount);
  const totalSalesReturns = roundMoney(
    Math.max(salesReturnsLife.totalReturnAmount, salesLife.returnedAmount)
  );
  // Keep month-scoped return aggregate as-is (cannot Math.max per month without double-counting cross-month returns).
  const monthlySalesReturns = roundMoney(salesReturnsMonth.totalReturnAmount);
  const totalDamagedReturnWriteOffCost = roundMoney(
    Math.max(salesReturnsLife.totalDamagedCost, salesLife.returnedDamagedCost)
  );
  const monthlyDamagedReturnWriteOffCost = roundMoney(salesReturnsMonth.totalDamagedCost);
  const totalCustomerCashRefunds = roundMoney(
    Math.max(salesReturnsLife.cashRefundAmount, salesLife.cashRefunded)
  );
  const overallNetProfit = roundMoney(
    overallGrossProfit -
      totalExpenses -
      totalDamagedExpiredMissingCost -
      totalDamagedReturnWriteOffCost
  );

  return {
    overallRevenue,
    overallCogs,
    overallGrossProfit,
    retailRevenue,
    retailCogs,
    retailGrossProfit,
    retailSalesCount,
    wholesaleRevenue,
    wholesaleCogs,
    wholesaleGrossProfit,
    wholesaleSalesCount,
    totalReceivables: roundMoney(Math.max(0, customersLife.outstandingBalance)),
    totalCustomerPaymentsCollected: roundMoney(Math.max(0, customerPaymentsLife.amount)),
    totalExpenses,
    totalPurchases,
    totalDamagedExpiredMissingCost,
    monthlyDamagedExpiredMissingCost,
    totalPurchaseReturns: roundMoney(returnsLife.totalReturnAmount),
    monthlyPurchaseReturns: roundMoney(returnsMonth.totalReturnAmount),
    totalCashRefundsFromSuppliers: roundMoney(returnsLife.cashRefundAmount),
    totalSalesReturns,
    monthlySalesReturns,
    totalDamagedReturnWriteOffCost,
    monthlyDamagedReturnWriteOffCost,
    totalCustomerCashRefunds,
    availableCustomerCredits: roundMoney(Math.max(0, customersLife.creditBalance)),
    ownerWithdrawalsCount: withdrawalsLife.totalCount,
    totalOwnerWithdrawalsCost: roundMoney(withdrawalsLife.totalCost),
    monthlyOwnerWithdrawalsCost: roundMoney(withdrawalsMonth.totalCost),
    overallNetProfit,
    yearlySales: roundMoney(Math.max(0, salesYear.totalAmount - salesYear.returnedAmount)),
    yearlyPurchases: roundMoney(purchasesYear.totalAmount),
    yearlyExpenses: roundMoney(expensesYear.amount),
    totalSalesCount: salesLife.totalCount,
    yearStr: targetYear,
    fetchedAt: new Date().toISOString(),
  };
}

export async function discoverFiscalYearBounds(
  shopId: string
): Promise<{ minYear: number | null; maxYear: number | null; years: string[] }> {
  const fetchEdgeYear = async (
    colName: 'sales' | 'purchases' | 'expenses',
    dateField: string,
    dir: 'asc' | 'desc'
  ): Promise<number | null> => {
    try {
      const snap = await getDocs(
        query(
          collection(db, 'shops', shopId, colName),
          where('ownerUid', '==', shopId),
          orderBy(dateField, dir),
          limit(1)
        )
      );
      if (snap.empty) return null;
      const rawDate = String(snap.docs[0].data()?.[dateField] || '');
      const yr = Number(rawDate.slice(0, 4));
      return Number.isInteger(yr) && yr >= 1970 && yr <= 2200 ? yr : null;
    } catch {
      return null;
    }
  };

  const candidates = await Promise.all([
    fetchEdgeYear('sales', 'saleDate', 'asc'),
    fetchEdgeYear('sales', 'saleDate', 'desc'),
    fetchEdgeYear('purchases', 'purchaseDate', 'asc'),
    fetchEdgeYear('purchases', 'purchaseDate', 'desc'),
    fetchEdgeYear('expenses', 'expenseDate', 'asc'),
    fetchEdgeYear('expenses', 'expenseDate', 'desc'),
  ]);

  const valid = candidates.filter((y): y is number => y !== null);
  if (valid.length === 0) {
    return { minYear: null, maxYear: null, years: [] };
  }

  const minYear = Math.min(...valid);
  const maxYear = Math.max(...valid);
  const years: string[] = [];
  for (let y = minYear; y <= maxYear; y += 1) {
    years.push(String(y));
  }
  return { minYear, maxYear, years };
}

interface PeriodDamagedReturnInput {
  period: string;
  fromDate: string;
  toDate: string;
  salesReturnedDamagedCost: number;
  srTotalDamagedCost: number;
}

async function hasSalesReturnDocForSale(
  shopId: string,
  saleId: string,
  cache: Map<string, boolean>
): Promise<boolean> {
  if (cache.has(saleId)) return cache.get(saleId)!;
  const path = `shops/${shopId}/salesReturns`;
  try {
    const q = query(
      collection(db, 'shops', shopId, 'salesReturns'),
      where('ownerUid', '==', shopId),
      where('saleId', '==', saleId)
    );
    const snap = await getCountFromServer(q);
    const exists = (Number(snap.data()?.count) || 0) > 0;
    cache.set(saleId, exists);
    return exists;
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.GET, path);
  }
}

/**
 * Resolves exact damaged-return write-off cost per period without changing indexes or schema.
 * - When no active sale in the period has `returnedDamagedCost > 0`, returns `srTotalDamagedCost`
 *   with ZERO extra document reads.
 * - Otherwise fetches the period's cached `sales` and `salesReturns` slices via existing
 *   `(ownerUid, saleDate)` / `(ownerUid, returnDate)` indexes, sums all `salesReturns` docs
 *   dated in the period, and adds `sale.returnedDamagedCost` ONLY for active sales not
 *   represented by any `salesReturns` doc (verified across fetched docs first, then via the
 *   existing `(ownerUid, saleId)` index with `getCountFromServer` to catch cross-period returns).
 */
async function resolveDamagedReturnLossForPeriods(
  shopId: string,
  periods: PeriodDamagedReturnInput[]
): Promise<Map<string, number>> {
  const result = new Map<string, number>();
  const needsPerSaleCheck: PeriodDamagedReturnInput[] = [];

  for (const p of periods) {
    if (p.salesReturnedDamagedCost <= 0) {
      result.set(p.period, roundMoney(Math.max(0, p.srTotalDamagedCost)));
    } else {
      needsPerSaleCheck.push(p);
    }
  }
  if (needsPerSaleCheck.length === 0) return result;

  const periodSlices = await Promise.all(
    needsPerSaleCheck.map(async (p) => {
      const [salesRows, returnRows] = await Promise.all([
        fetchDateRangeCollection<Sale>(shopId, 'sales', 'saleDate', p.fromDate, p.toDate),
        fetchDateRangeCollection<SaleReturn>(
          shopId,
          'salesReturns',
          'returnDate',
          p.fromDate,
          p.toDate
        ),
      ]);
      return { period: p, salesRows, returnRows };
    })
  );

  // Share known saleIds across all fetched periods so cross-period return docs avoid extra counts.
  const knownReturnDocBySaleId = new Map<string, boolean>();
  for (const slice of periodSlices) {
    for (const sr of slice.returnRows) {
      if (sr.saleId) knownReturnDocBySaleId.set(sr.saleId, true);
    }
  }

  const saleIdsNeedingLookup = new Set<string>();
  for (const slice of periodSlices) {
    for (const s of slice.salesRows) {
      if (s.status === 'cancelled') continue;
      if ((Number(s.returnedDamagedCost) || 0) <= 0) continue;
      if (!knownReturnDocBySaleId.has(s.id)) {
        saleIdsNeedingLookup.add(s.id);
      }
    }
  }

  if (saleIdsNeedingLookup.size > 0) {
    await Promise.all(
      Array.from(saleIdsNeedingLookup).map((saleId) =>
        hasSalesReturnDocForSale(shopId, saleId, knownReturnDocBySaleId)
      )
    );
  }

  for (const slice of periodSlices) {
    let srDocsDamaged = 0;
    for (const sr of slice.returnRows) {
      srDocsDamaged = roundMoney(srDocsDamaged + Math.max(0, Number(sr.totalDamagedCost) || 0));
    }
    let legacyDamaged = 0;
    for (const s of slice.salesRows) {
      if (s.status === 'cancelled') continue;
      const dmg = Math.max(0, Number(s.returnedDamagedCost) || 0);
      if (dmg <= 0) continue;
      if (!knownReturnDocBySaleId.get(s.id)) {
        legacyDamaged = roundMoney(legacyDamaged + dmg);
      }
    }
    result.set(slice.period.period, roundMoney(srDocsDamaged + legacyDamaged));
  }

  return result;
}

export async function fetchYearTotalsUnfiltered(
  shopId: string,
  years: string[]
): Promise<FiscalPeriodServerTotals[]> {
  const uniqueYears = Array.from(new Set(years.filter((y) => /^\d{4}$/.test(y)))).sort();
  if (uniqueYears.length === 0) return [];

  const [allAdjustments, perYearAggs] = await Promise.all([
    fetchAllStockAdjustmentsForExport(shopId),
    Promise.all(
      uniqueYears.map(async (yr) => {
        const { fromDate, toDate } = getYearDateBounds(yr);
        const [salesAgg, expAgg, purAgg, srAgg] = await Promise.all([
          fetchAggregateTotalMinusCancelled(
            shopId,
            'sales',
            [
              where('ownerUid', '==', shopId),
              where('saleDate', '>=', fromDate),
              where('saleDate', '<=', toDate),
            ],
            {
              totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
              returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
              // Exact source field used by yearly_business & computeYearlyComparison is sales.totalCost - returnedCost
              totalCost: { type: 'sum', field: 'totalCost', kind: 'money' },
              returnedCost: { type: 'sum', field: 'returnedCost', kind: 'money' },
              returnedDamagedCost: { type: 'sum', field: 'returnedDamagedCost', kind: 'money' },
              totalQuantity: { type: 'sum', field: 'totalQuantity', kind: 'qty' },
              returnedQuantity: { type: 'sum', field: 'returnedQuantity', kind: 'qty' },
            }
          ),
          fetchSingleAggregate(
            shopId,
            'expenses',
            [
              where('ownerUid', '==', shopId),
              where('expenseDate', '>=', fromDate),
              where('expenseDate', '<=', toDate),
            ],
            {
              amount: { type: 'sum', field: 'amount', kind: 'money' },
            }
          ),
          fetchAggregateTotalMinusCancelled(
            shopId,
            'purchases',
            [
              where('ownerUid', '==', shopId),
              where('purchaseDate', '>=', fromDate),
              where('purchaseDate', '<=', toDate),
            ],
            {
              totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
            }
          ),
          fetchSingleAggregate(
            shopId,
            'salesReturns',
            [
              where('ownerUid', '==', shopId),
              where('returnDate', '>=', fromDate),
              where('returnDate', '<=', toDate),
            ],
            {
              totalDamagedCost: { type: 'sum', field: 'totalDamagedCost', kind: 'money' },
            }
          ),
        ]);
        return { yr, salesAgg, expAgg, purAgg, srAgg };
      })
    ),
  ]);

  const writeOffsByYear = new Map<string, number>();
  for (const adj of allAdjustments) {
    const cost = getStockAdjustmentWriteOffCost(adj);
    if (cost <= 0) continue;
    const yr = (adj.adjustmentDate || '').slice(0, 4);
    if (!yr) continue;
    writeOffsByYear.set(yr, roundMoney((writeOffsByYear.get(yr) || 0) + cost));
  }

  const damagedLossByYear = await resolveDamagedReturnLossForPeriods(
    shopId,
    perYearAggs.map(({ yr, salesAgg, srAgg }) => {
      const { fromDate, toDate } = getYearDateBounds(yr);
      return {
        period: yr,
        fromDate,
        toDate,
        salesReturnedDamagedCost: salesAgg.returnedDamagedCost,
        srTotalDamagedCost: srAgg.totalDamagedCost,
      };
    })
  );

  return perYearAggs.map(({ yr, salesAgg, expAgg, purAgg }) => {
    const adjWriteOffs = writeOffsByYear.get(yr) || 0;
    const damagedReturnLoss = damagedLossByYear.get(yr) || 0;
    const writeOffs = roundMoney(adjWriteOffs + damagedReturnLoss);
    const netSales = roundMoney(Math.max(0, salesAgg.totalAmount - salesAgg.returnedAmount));
    const netCogs = roundMoney(Math.max(0, salesAgg.totalCost - salesAgg.returnedCost));
    const netUnits = roundStockQty(Math.max(0, salesAgg.totalQuantity - salesAgg.returnedQuantity));
    const grossProfit = roundMoney(netSales - netCogs);
    const netProfit = roundMoney(grossProfit - expAgg.amount - writeOffs);
    return {
      period: yr,
      sales: netSales,
      cogs: netCogs,
      grossProfit,
      expenses: expAgg.amount,
      writeOffs,
      netProfit,
      purchases: purAgg.totalAmount,
      units: netUnits,
    };
  });
}

export async function fetchMonthTotalsUnfiltered(
  shopId: string,
  monthKeys: string[],
  options?: { stockAdjustments?: StockAdjustment[] }
): Promise<FiscalPeriodServerTotals[]> {
  const uniqueMonths = Array.from(
    new Set(monthKeys.filter((mk) => /^\d{4}-\d{2}$/.test(mk)))
  ).sort();
  if (uniqueMonths.length === 0) return [];

  const allAdjustments = options?.stockAdjustments ?? (await fetchAllStockAdjustmentsForExport(shopId));
  const writeOffsByMonth = new Map<string, number>();
  for (const adj of allAdjustments) {
    const cost = getStockAdjustmentWriteOffCost(adj);
    if (cost <= 0) continue;
    const mk = getMonthKey(adj.adjustmentDate);
    if (!mk) continue;
    writeOffsByMonth.set(mk, roundMoney((writeOffsByMonth.get(mk) || 0) + cost));
  }

  const perMonthAggs = await Promise.all(
    uniqueMonths.map(async (mk) => {
      const { fromDate, toDate } = getMonthDateBounds(mk);
      const [salesAgg, expAgg, purAgg, srAgg] = await Promise.all([
        fetchAggregateTotalMinusCancelled(
          shopId,
          'sales',
          [
            where('ownerUid', '==', shopId),
            where('saleDate', '>=', fromDate),
            where('saleDate', '<=', toDate),
          ],
          {
            totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
            returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
            // Exact source field used by monthly_business, computeMonthlyComparison & Sheets Monthly Summary
            totalCost: { type: 'sum', field: 'totalCost', kind: 'money' },
            returnedCost: { type: 'sum', field: 'returnedCost', kind: 'money' },
            returnedDamagedCost: { type: 'sum', field: 'returnedDamagedCost', kind: 'money' },
            totalQuantity: { type: 'sum', field: 'totalQuantity', kind: 'qty' },
            returnedQuantity: { type: 'sum', field: 'returnedQuantity', kind: 'qty' },
          }
        ),
        fetchSingleAggregate(
          shopId,
          'expenses',
          [
            where('ownerUid', '==', shopId),
            where('expenseDate', '>=', fromDate),
            where('expenseDate', '<=', toDate),
          ],
          {
            amount: { type: 'sum', field: 'amount', kind: 'money' },
          }
        ),
        fetchAggregateTotalMinusCancelled(
          shopId,
          'purchases',
          [
            where('ownerUid', '==', shopId),
            where('purchaseDate', '>=', fromDate),
            where('purchaseDate', '<=', toDate),
          ],
          {
            totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
          }
        ),
        fetchSingleAggregate(
          shopId,
          'salesReturns',
          [
            where('ownerUid', '==', shopId),
            where('returnDate', '>=', fromDate),
            where('returnDate', '<=', toDate),
          ],
          {
            totalDamagedCost: { type: 'sum', field: 'totalDamagedCost', kind: 'money' },
          }
        ),
      ]);
      return { mk, fromDate, toDate, salesAgg, expAgg, purAgg, srAgg };
    })
  );

  const damagedLossByMonth = await resolveDamagedReturnLossForPeriods(
    shopId,
    perMonthAggs.map(({ mk, fromDate, toDate, salesAgg, srAgg }) => ({
      period: mk,
      fromDate,
      toDate,
      salesReturnedDamagedCost: salesAgg.returnedDamagedCost,
      srTotalDamagedCost: srAgg.totalDamagedCost,
    }))
  );

  return perMonthAggs.map(({ mk, salesAgg, expAgg, purAgg }) => {
    const adjWriteOffs = writeOffsByMonth.get(mk) || 0;
    const damagedReturnLoss = damagedLossByMonth.get(mk) || 0;
    const writeOffs = roundMoney(adjWriteOffs + damagedReturnLoss);
    const netSales = roundMoney(Math.max(0, salesAgg.totalAmount - salesAgg.returnedAmount));
    const netCogs = roundMoney(Math.max(0, salesAgg.totalCost - salesAgg.returnedCost));
    const netUnits = roundStockQty(Math.max(0, salesAgg.totalQuantity - salesAgg.returnedQuantity));
    const grossProfit = roundMoney(netSales - netCogs);
    const netProfit = roundMoney(grossProfit - expAgg.amount - writeOffs);
    return {
      period: mk,
      sales: netSales,
      cogs: netCogs,
      grossProfit,
      expenses: expAgg.amount,
      writeOffs,
      netProfit,
      purchases: purAgg.totalAmount,
      units: netUnits,
    };
  });
}

export async function fetchStaffAllTimeStats(
  shopId: string,
  staffIds: string[]
): Promise<Record<string, StaffAllTimeServerStats>> {
  const uniqueIds = Array.from(new Set(staffIds.filter(Boolean)));
  if (uniqueIds.length === 0) return {};

  const entries = await Promise.all(
    uniqueIds.map(async (staffId) => {
      const [overall, cash, online] = await Promise.all([
        fetchAggregateTotalMinusCancelled(
          shopId,
          'sales',
          [where('ownerUid', '==', shopId), where('staffId', '==', staffId)],
          {
            totalCount: { type: 'count' },
            totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
            returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
            totalProfit: { type: 'sum', field: 'totalProfit', kind: 'money' },
            returnedProfit: { type: 'sum', field: 'returnedProfit', kind: 'money' },
          }
        ),
        fetchAggregateTotalMinusCancelled(
          shopId,
          'sales',
          [
            where('ownerUid', '==', shopId),
            where('staffId', '==', staffId),
            where('paymentMethod', '==', 'Cash'),
          ],
          {
            totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
            returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
          }
        ),
        fetchAggregateTotalMinusCancelled(
          shopId,
          'sales',
          [
            where('ownerUid', '==', shopId),
            where('staffId', '==', staffId),
            where('paymentMethod', '==', 'Online'),
          ],
          {
            totalAmount: { type: 'sum', field: 'totalAmount', kind: 'money' },
            returnedAmount: { type: 'sum', field: 'returnedAmount', kind: 'money' },
          }
        ),
      ]);

      return [
        staffId,
        {
          staffId,
          totalOrders: overall.totalCount,
          allTimeRevenue: roundMoney(Math.max(0, overall.totalAmount - overall.returnedAmount)),
          allTimeProfit: roundMoney(overall.totalProfit - overall.returnedProfit),
          cashTotal: roundMoney(Math.max(0, cash.totalAmount - cash.returnedAmount)),
          onlineTotal: roundMoney(Math.max(0, online.totalAmount - online.returnedAmount)),
        },
      ] as const;
    })
  );

  return Object.fromEntries(entries);
}

export async function fetchExpenseCategoryTotals(
  shopId: string,
  categoryIds: string[],
  expectedTotalExpenses: number
): Promise<ExpenseCategoryAggregateResult> {
  const uniqueCatIds = Array.from(new Set(categoryIds.filter(Boolean)));
  const entries = await Promise.all(
    uniqueCatIds.map(async (catId) => {
      const res = await fetchSingleAggregate(
        shopId,
        'expenses',
        [where('ownerUid', '==', shopId), where('categoryId', '==', catId)],
        {
          count: { type: 'count' },
          amount: { type: 'sum', field: 'amount', kind: 'money' },
        }
      );
      return [catId, { count: res.count, amount: res.amount }] as const;
    })
  );

  const byCategoryId = Object.fromEntries(entries);
  const summedCategoryExpenses = entries.reduce((acc, [, v]) => roundMoney(acc + v.amount), 0);
  const matched = Math.abs(summedCategoryExpenses - roundMoney(expectedTotalExpenses)) <= 0.01;

  return {
    matched,
    expectedTotalExpenses: roundMoney(expectedTotalExpenses),
    summedCategoryExpenses,
    byCategoryId,
  };
}

export interface ExpenseCategoryBreakdownRow {
  name: string;
  total: number;
}

const expenseCategoryBreakdownCache = new Map<
  string,
  { key: string; rows: ExpenseCategoryBreakdownRow[] }
>();
const expenseCategoryBreakdownEpoch = new Map<string, number>();

export function getExpenseCategoryBreakdownCacheEpoch(shopId: string): number {
  return expenseCategoryBreakdownEpoch.get(shopId) || 0;
}

export function getCachedExpenseCategoryBreakdown(
  shopId: string,
  key: string
): ExpenseCategoryBreakdownRow[] | null {
  const entry = expenseCategoryBreakdownCache.get(shopId);
  return entry && entry.key === key ? entry.rows : null;
}

export function setCachedExpenseCategoryBreakdown(
  shopId: string,
  key: string,
  rows: ExpenseCategoryBreakdownRow[],
  expectedEpoch: number
): void {
  if ((expenseCategoryBreakdownEpoch.get(shopId) || 0) !== expectedEpoch) return;
  expenseCategoryBreakdownCache.set(shopId, { key, rows });
}

export function clearExpenseCategoryBreakdownCache(shopId?: string): void {
  if (shopId) {
    expenseCategoryBreakdownEpoch.set(shopId, (expenseCategoryBreakdownEpoch.get(shopId) || 0) + 1);
    expenseCategoryBreakdownCache.delete(shopId);
    return;
  }
  for (const k of expenseCategoryBreakdownEpoch.keys()) {
    expenseCategoryBreakdownEpoch.set(k, (expenseCategoryBreakdownEpoch.get(k) || 0) + 1);
  }
  for (const k of expenseCategoryBreakdownCache.keys()) {
    expenseCategoryBreakdownEpoch.set(k, (expenseCategoryBreakdownEpoch.get(k) || 0) + 1);
  }
  expenseCategoryBreakdownCache.clear();
}

interface CachedRangeSlice<T extends { id: string }> {
  colName: DateRangeQueryableCollection;
  fromDate: string;
  toDate: string;
  items: T[];
  lastAccessedAt: number;
}

const shopRangeCache = new Map<string, Map<string, CachedRangeSlice<{ id: string }>>>();
let globalRangeEpoch = 0;
const shopRangeEpoch = new Map<string, number>();

export function getShopRangeEpoch(
  shopId: string,
  colName: DateRangeQueryableCollection
): number {
  const global = globalRangeEpoch;
  const shop = shopRangeEpoch.get(shopId) || 0;
  const col = shopRangeEpoch.get(`${shopId}:${colName}`) || 0;
  return global * 100000000 + shop * 10000 + col;
}

function getShopSliceMap(shopId: string): Map<string, CachedRangeSlice<{ id: string }>> {
  let map = shopRangeCache.get(shopId);
  if (!map) {
    map = new Map();
    shopRangeCache.set(shopId, map);
  }
  return map;
}

function totalCachedDocsForShop(shopId: string): number {
  const map = shopRangeCache.get(shopId);
  if (!map) return 0;
  let total = 0;
  for (const slice of map.values()) {
    total += slice.items.length;
  }
  return total;
}

function evictRangeCacheIfOversized(shopId: string): void {
  const map = shopRangeCache.get(shopId);
  if (!map) return;
  while (totalCachedDocsForShop(shopId) > RANGE_CACHE_MAX_DOCS && map.size > 1) {
    let oldestKey: string | null = null;
    let oldestTime = Infinity;
    for (const [k, slice] of map.entries()) {
      if (slice.lastAccessedAt < oldestTime) {
        oldestTime = slice.lastAccessedAt;
        oldestKey = k;
      }
    }
    if (!oldestKey) break;
    map.delete(oldestKey);
  }
}

export function invalidateRangeCache(
  shopId?: string,
  colName?: DateRangeQueryableCollection,
  options?: { fromDate?: string; toDate?: string }
): void {
  if (!shopId) {
    globalRangeEpoch++;
    shopRangeCache.clear();
    return;
  }
  const map = shopRangeCache.get(shopId);
  if (!map) {
    if (!colName) {
      shopRangeEpoch.set(shopId, (shopRangeEpoch.get(shopId) || 0) + 1);
    } else {
      const colKey = `${shopId}:${colName}`;
      shopRangeEpoch.set(colKey, (shopRangeEpoch.get(colKey) || 0) + 1);
    }
    return;
  }
  if (!colName) {
    shopRangeEpoch.set(shopId, (shopRangeEpoch.get(shopId) || 0) + 1);
    shopRangeCache.delete(shopId);
    return;
  }
  const colKey = `${shopId}:${colName}`;
  shopRangeEpoch.set(colKey, (shopRangeEpoch.get(colKey) || 0) + 1);

  const filterStart = options?.fromDate;
  const filterEnd = options?.toDate;
  for (const [key, slice] of map.entries()) {
    if (slice.colName !== colName) continue;
    if (filterStart && slice.toDate < filterStart) continue;
    if (filterEnd && slice.fromDate > filterEnd) continue;
    map.delete(key);
  }
}

export async function fetchDateRangeCollection<T extends { id: string }>(
  shopId: string,
  colName: DateRangeQueryableCollection,
  dateField: string,
  fromDate: string,
  toDate: string,
  options?: { bypassCache?: boolean }
): Promise<T[]> {
  if (!shopId || !fromDate || !toDate) return [];
  const start = fromDate <= toDate ? fromDate : toDate;
  const end = fromDate <= toDate ? toDate : fromDate;

  const startEpoch = getShopRangeEpoch(shopId, colName);

  const sliceMap = getShopSliceMap(shopId);
  if (!options?.bypassCache) {
    for (const slice of sliceMap.values()) {
      if (
        slice.colName === colName &&
        slice.fromDate <= start &&
        slice.toDate >= end
      ) {
        slice.lastAccessedAt = Date.now();
        return (slice.items as T[]).filter((docItem) => {
          const d = String((docItem as Record<string, unknown>)[dateField] || '');
          return d >= start && d <= end;
        });
      }
    }
  }

  const path = `shops/${shopId}/${colName}`;
  try {
    const colRef = collection(db, 'shops', shopId, colName);
    const items: T[] = [];
    let cursor: QueryDocumentSnapshot | null = null;

    while (true) {
      const constraints: QueryConstraint[] = [
        where('ownerUid', '==', shopId),
        where(dateField, '>=', start),
        where(dateField, '<=', end),
        orderBy(dateField, 'desc'),
      ];
      if (cursor) {
        constraints.push(startAfter(cursor));
      }
      constraints.push(limit(RANGE_QUERY_PAGE_SIZE));

      const snap = await getDocs(query(colRef, ...constraints));
      for (const d of snap.docs) {
        items.push({
          id: d.id,
          ...(d.data() as Omit<T, 'id'>),
        } as T);
      }
      if (snap.docs.length < RANGE_QUERY_PAGE_SIZE) {
        break;
      }
      cursor = snap.docs[snap.docs.length - 1];
    }

    if (
      !options?.bypassCache &&
      items.length <= RANGE_CACHE_MAX_DOCS &&
      getShopRangeEpoch(shopId, colName) === startEpoch
    ) {
      const cacheKey = `${colName}:${start}:${end}`;
      sliceMap.set(cacheKey, {
        colName,
        fromDate: start,
        toDate: end,
        items,
        lastAccessedAt: Date.now(),
      });
      evictRangeCacheIfOversized(shopId);
    }

    return items;
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchSupplierCreditsInRangeByStatus(
  shopId: string,
  status: SupplierCredit['status'],
  fromDate: string,
  toDate: string
): Promise<SupplierCredit[]> {
  if (!shopId || !fromDate || !toDate) return [];
  const start = fromDate <= toDate ? fromDate : toDate;
  const end = fromDate <= toDate ? toDate : fromDate;
  const path = `shops/${shopId}/supplierCredits`;
  try {
    const colRef = collection(db, 'shops', shopId, 'supplierCredits');
    const items: SupplierCredit[] = [];
    let cursor: QueryDocumentSnapshot | null = null;

    while (true) {
      const constraints: QueryConstraint[] = [
        where('ownerUid', '==', shopId),
        where('status', '==', status),
        where('creditDate', '>=', start),
        where('creditDate', '<=', end),
        orderBy('creditDate', 'desc'),
      ];
      if (cursor) {
        constraints.push(startAfter(cursor));
      }
      constraints.push(limit(RANGE_QUERY_PAGE_SIZE));

      const snap = await getDocs(query(colRef, ...constraints));
      for (const d of snap.docs) {
        items.push({
          id: d.id,
          ...(d.data() as Omit<SupplierCredit, 'id'>),
        });
      }
      if (snap.docs.length < RANGE_QUERY_PAGE_SIZE) {
        break;
      }
      cursor = snap.docs[snap.docs.length - 1];
    }

    return items;
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchCustomerCreditsInRangeByStatus(
  shopId: string,
  status: CustomerCredit['status'],
  fromDate: string,
  toDate: string
): Promise<CustomerCredit[]> {
  if (!shopId || !fromDate || !toDate) return [];
  const start = fromDate <= toDate ? fromDate : toDate;
  const end = fromDate <= toDate ? toDate : fromDate;
  const path = `shops/${shopId}/customerCredits`;
  try {
    const colRef = collection(db, 'shops', shopId, 'customerCredits');
    const items: CustomerCredit[] = [];
    let cursor: QueryDocumentSnapshot | null = null;

    while (true) {
      const constraints: QueryConstraint[] = [
        where('ownerUid', '==', shopId),
        where('status', '==', status),
        where('creditDate', '>=', start),
        where('creditDate', '<=', end),
        orderBy('creditDate', 'desc'),
      ];
      if (cursor) {
        constraints.push(startAfter(cursor));
      }
      constraints.push(limit(RANGE_QUERY_PAGE_SIZE));

      const snap = await getDocs(query(colRef, ...constraints));
      for (const d of snap.docs) {
        items.push({
          id: d.id,
          ...(d.data() as Omit<CustomerCredit, 'id'>),
        });
      }
      if (snap.docs.length < RANGE_QUERY_PAGE_SIZE) {
        break;
      }
      cursor = snap.docs[snap.docs.length - 1];
    }

    return items;
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchPaginatedCollectionPage<T extends { id: string }>(
  shopId: string,
  colName: string,
  orderField: string,
  options?: {
    pageSize?: number;
    afterDoc?: QueryDocumentSnapshot | null;
    direction?: 'asc' | 'desc';
    extraConstraints?: QueryConstraint[];
  }
): Promise<PaginatedResult<T>> {
  const pageSize = Math.max(1, options?.pageSize ?? DEFAULT_CURSOR_PAGE_SIZE);
  const direction = options?.direction ?? 'desc';
  const path = `shops/${shopId}/${colName}`;

  try {
    const constraints: QueryConstraint[] = [
      where('ownerUid', '==', shopId),
      ...(options?.extraConstraints || []),
      orderBy(orderField, direction),
    ];
    if (options?.afterDoc) {
      constraints.push(startAfter(options.afterDoc));
    }
    constraints.push(limit(pageSize));

    const snap = await getDocs(query(collection(db, 'shops', shopId, colName), ...constraints));
    const items = snap.docs.map(
      (d) =>
        ({
          id: d.id,
          ...(d.data() as Omit<T, 'id'>),
        }) as T
    );
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export interface PaginatedExportProgress {
  collection: string;
  loaded: number;
  total: number | null;
}

export async function fetchAllDocsPaginated<T extends { id: string }>(
  shopId: string,
  colName: string,
  orderField?: string,
  options?: {
    pageSize?: number;
    direction?: 'asc' | 'desc';
    extraConstraints?: QueryConstraint[];
    verifyCount?: boolean;
    onProgress?: (progress: PaginatedExportProgress) => void;
  }
): Promise<{ items: T[]; expectedCount: number | null; countMatched: boolean }> {
  const pageSize = Math.max(1, options?.pageSize ?? EXPORT_PAGINATION_SIZE);
  const direction = options?.direction ?? 'desc';
  const path = `shops/${shopId}/${colName}`;
  const shouldVerifyCount =
    options?.verifyCount !== false && (!options?.extraConstraints || options.extraConstraints.length === 0);

  try {
    const colRef = collection(db, 'shops', shopId, colName);
    let expectedCount: number | null = null;
    if (shouldVerifyCount) {
      try {
        const countSnap = await getCountFromServer(query(colRef, where('ownerUid', '==', shopId)));
        expectedCount = Number(countSnap.data().count) || 0;
      } catch {
        expectedCount = null;
      }
    }

    const items: T[] = [];
    const seenIds = new Set<string>();
    let cursor: QueryDocumentSnapshot | null = null;

    while (true) {
      const constraints: QueryConstraint[] = [
        where('ownerUid', '==', shopId),
        ...(options?.extraConstraints || []),
      ];
      if (orderField) {
        constraints.push(orderBy(orderField, direction));
      }
      if (cursor) {
        constraints.push(startAfter(cursor));
      }
      constraints.push(limit(pageSize));

      const snap = await getDocs(query(colRef, ...constraints));
      for (const d of snap.docs) {
        if (seenIds.has(d.id)) continue;
        seenIds.add(d.id);
        items.push({
          id: d.id,
          ...(d.data() as Omit<T, 'id'>),
        } as T);
      }

      options?.onProgress?.({
        collection: colName,
        loaded: items.length,
        total: expectedCount,
      });

      if (snap.docs.length < pageSize) {
        break;
      }
      cursor = snap.docs[snap.docs.length - 1];
    }

    const countMatched = expectedCount === null ? true : items.length === expectedCount;
    return {
      items,
      expectedCount,
      countMatched,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchDocsByIds<T extends { id: string }>(
  shopId: string,
  colName: string,
  ids: string[]
): Promise<T[]> {
  const uniqueIds = Array.from(new Set(ids.filter(Boolean)));
  if (!shopId || uniqueIds.length === 0) return [];
  const path = `shops/${shopId}/${colName}`;
  try {
    const colRef = collection(db, 'shops', shopId, colName);
    const results: T[] = [];
    const CHUNK = 10;
    for (let i = 0; i < uniqueIds.length; i += CHUNK) {
      const chunk = uniqueIds.slice(i, i + CHUNK);
      const snap = await getDocs(
        query(colRef, where('ownerUid', '==', shopId), where(documentId(), 'in', chunk))
      );
      for (const d of snap.docs) {
        results.push({
          id: d.id,
          ...(d.data() as Omit<T, 'id'>),
        } as T);
      }
    }
    return results;
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchSaleItemsBySaleId(
  shopId: string,
  saleId: string
): Promise<SaleItem[]> {
  if (!shopId || !saleId) return [];
  const path = `shops/${shopId}/saleItems`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'shops', shopId, 'saleItems'),
        where('ownerUid', '==', shopId),
        where('saleId', '==', saleId)
      )
    );
    return snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<SaleItem, 'id'>),
    }));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchPurchaseItemsByPurchaseId(
  shopId: string,
  purchaseId: string
): Promise<PurchaseItem[]> {
  if (!shopId || !purchaseId) return [];
  const path = `shops/${shopId}/purchaseItems`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'shops', shopId, 'purchaseItems'),
        where('ownerUid', '==', shopId),
        where('purchaseId', '==', purchaseId)
      )
    );
    return snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<PurchaseItem, 'id'>),
    }));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchSalesReturnsBySaleId(
  shopId: string,
  saleId: string
): Promise<SaleReturn[]> {
  if (!shopId || !saleId) return [];
  const path = `shops/${shopId}/salesReturns`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'shops', shopId, 'salesReturns'),
        where('ownerUid', '==', shopId),
        where('saleId', '==', saleId)
      )
    );
    return snap.docs
      .map((d) => ({
        id: d.id,
        ...(d.data() as Omit<SaleReturn, 'id'>),
      }))
      .sort((a, b) => (b.returnDate || '').localeCompare(a.returnDate || ''));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchCustomerPaymentsBySaleId(
  shopId: string,
  saleId: string
): Promise<CustomerPayment[]> {
  if (!shopId || !saleId) return [];
  const path = `shops/${shopId}/customerPayments`;
  try {
    const snap = await getDocs(
      query(
        collection(db, 'shops', shopId, 'customerPayments'),
        where('ownerUid', '==', shopId),
        where('saleId', '==', saleId)
      )
    );
    return snap.docs
      .map((d) => ({
        id: d.id,
        ...(d.data() as Omit<CustomerPayment, 'id'>),
      }))
      .sort((a, b) => (b.paymentDate || '').localeCompare(a.paymentDate || ''));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchCustomerLedgerData(
  shopId: string,
  customerId: string
): Promise<{
  sales: Sale[];
  payments: CustomerPayment[];
  returns: SaleReturn[];
  credits: CustomerCredit[];
}> {
  if (!shopId || !customerId) {
    return { sales: [], payments: [], returns: [], credits: [] };
  }
  const mapSnap = <T extends { id: string }>(snap: Awaited<ReturnType<typeof getDocs>>) =>
    snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<T, 'id'>) }) as T);

  const [salesSnap, paymentsSnap, returnsSnap, creditsSnap] = await Promise.all([
    getDocs(
      query(
        collection(db, 'shops', shopId, 'sales'),
        where('ownerUid', '==', shopId),
        where('customerId', '==', customerId),
        orderBy('saleDate', 'desc'),
        limit(200)
      )
    ).catch((err) => {
      if (isNetworkOrOfflineError(err)) throw err;
      handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/sales`);
    }),
    getDocs(
      query(
        collection(db, 'shops', shopId, 'customerPayments'),
        where('ownerUid', '==', shopId),
        where('customerId', '==', customerId),
        orderBy('paymentDate', 'desc'),
        limit(200)
      )
    ).catch((err) => {
      if (isNetworkOrOfflineError(err)) throw err;
      handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/customerPayments`);
    }),
    getDocs(
      query(
        collection(db, 'shops', shopId, 'salesReturns'),
        where('ownerUid', '==', shopId),
        where('customerId', '==', customerId),
        orderBy('returnDate', 'desc'),
        limit(200)
      )
    ).catch((err) => {
      if (isNetworkOrOfflineError(err)) throw err;
      handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/salesReturns`);
    }),
    getDocs(
      query(
        collection(db, 'shops', shopId, 'customerCredits'),
        where('ownerUid', '==', shopId),
        where('customerId', '==', customerId),
        orderBy('createdAt', 'asc'),
        limit(100)
      )
    ).catch((err) => {
      if (isNetworkOrOfflineError(err)) throw err;
      handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/customerCredits`);
    }),
  ]);

  return {
    sales: mapSnap<Sale>(salesSnap),
    payments: mapSnap<CustomerPayment>(paymentsSnap),
    returns: mapSnap<SaleReturn>(returnsSnap),
    credits: mapSnap<CustomerCredit>(creditsSnap),
  };
}

export async function searchSalesTargeted(
  shopId: string,
  queryText: string,
  knownCustomerIds: string[] = []
): Promise<Sale[]> {
  const trimmed = queryText.trim();
  if (!shopId || (!trimmed && knownCustomerIds.length === 0)) return [];

  const tasks: Array<Promise<Sale[]>> = [];
  const salesCol = collection(db, 'shops', shopId, 'sales');

  if (trimmed) {
    const numCandidates = Array.from(new Set([trimmed, trimmed.toUpperCase()])).filter(Boolean);
    for (const candidate of numCandidates) {
      tasks.push(
        getDocs(
          query(
            salesCol,
            where('ownerUid', '==', shopId),
            where('saleNumber', '==', candidate),
            limit(20)
          )
        )
          .then((snap) =>
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Sale, 'id'>) }))
          )
          .catch((err) => {
            if (isNetworkOrOfflineError(err)) throw err;
            handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/sales`);
          })
      );
    }

    const normalizedPhone = normalizeCustomerWhatsapp(trimmed);
    if (normalizedPhone && normalizedPhone.replace(/\D/g, '').length >= 7) {
      tasks.push(
        getDocs(
          query(
            salesCol,
            where('ownerUid', '==', shopId),
            where('customerWhatsappNormalized', '==', normalizedPhone),
            orderBy('saleDate', 'desc'),
            limit(100)
          )
        )
          .then((snap) =>
            snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Sale, 'id'>) }))
          )
          .catch((err) => {
            if (isNetworkOrOfflineError(err)) throw err;
            handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/sales`);
          })
      );
      tasks.push(
        getDocs(
          query(
            collection(db, 'shops', shopId, 'customers'),
            where('ownerUid', '==', shopId),
            where('phoneNormalized', '==', normalizedPhone),
            limit(5)
          )
        )
          .then(async (custSnap) => {
            const custIds = custSnap.docs.map((d) => d.id).filter((id) => !knownCustomerIds.includes(id));
            if (custIds.length === 0) return [] as Sale[];
            const nested = await Promise.all(
              custIds.map((cid) =>
                getDocs(
                  query(
                    salesCol,
                    where('ownerUid', '==', shopId),
                    where('customerId', '==', cid),
                    orderBy('saleDate', 'desc'),
                    limit(100)
                  )
                ).then((sSnap) =>
                  sSnap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Sale, 'id'>) }))
                )
              )
            );
            return nested.flat();
          })
          .catch((err) => {
            if (isNetworkOrOfflineError(err)) throw err;
            handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/customers`);
          })
      );
    }
  }

  const targetCustomerIds = Array.from(new Set(knownCustomerIds.filter(Boolean))).slice(0, 5);
  for (const cid of targetCustomerIds) {
    tasks.push(
      getDocs(
        query(
          salesCol,
          where('ownerUid', '==', shopId),
          where('customerId', '==', cid),
          orderBy('saleDate', 'desc'),
          limit(100)
        )
      )
        .then((snap) =>
          snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Sale, 'id'>) }))
        )
        .catch((err) => {
          if (isNetworkOrOfflineError(err)) throw err;
          handleFirestoreError(err, OperationType.LIST, `shops/${shopId}/sales`);
        })
    );
  }

  const batches = await Promise.all(tasks);
  const byId = new Map<string, Sale>();
  for (const list of batches) {
    for (const s of list) {
      byId.set(s.id, s);
    }
  }
  return Array.from(byId.values()).sort((a, b) => {
    const dc = (b.saleDate || '').localeCompare(a.saleDate || '');
    if (dc !== 0) return dc;
    return (b.saleDateTime || '').localeCompare(a.saleDateTime || '');
  });
}

export function mergeLedgerCollections<T extends { id: string }>(
  liveSlice: T[],
  historicalSlices: T[]
): T[] {
  return mergeByIdKeepingPrimary(liveSlice, historicalSlices);
}

export interface LoadedRangeEntry<C extends string = string> {
  shopId: string;
  col: C;
  start: string;
  end: string;
}

/**
 * Reconciles cached historical range markers after merging a freshly fetched slice
 * into a capped array (`RANGE_CACHE_MAX_DOCS`).
 * - If the incoming slice itself exceeds `maxDocs`, it will be truncated: drop prior
 *   markers for `(shopId, col)` and do NOT mark the incoming range complete.
 * - If merging with prior rows exceeds `maxDocs`, the incoming slice is preserved at
 *   the front (`mergeLedgerCollections(rows, prev).slice(0, maxDocs)`), while older
 *   tail rows may be evicted: replace prior markers with just the incoming range.
 */
export function reconcileLoadedRangesAfterMerge<C extends string>(
  existingRanges: LoadedRangeEntry<C>[],
  shopId: string,
  col: C,
  start: string,
  end: string,
  incomingCount: number,
  mergedCount: number,
  maxDocs: number = RANGE_CACHE_MAX_DOCS
): { nextRanges: LoadedRangeEntry<C>[]; truncatedIncoming: boolean; evictedPrevious: boolean } {
  if (incomingCount > maxDocs) {
    return {
      nextRanges: existingRanges.filter((r) => !(r.shopId === shopId && r.col === col)),
      truncatedIncoming: true,
      evictedPrevious: false,
    };
  }
  if (mergedCount > maxDocs) {
    return {
      nextRanges: [
        ...existingRanges.filter((r) => !(r.shopId === shopId && r.col === col)),
        { shopId, col, start, end },
      ],
      truncatedIncoming: false,
      evictedPrevious: true,
    };
  }
  return {
    nextRanges: [...existingRanges, { shopId, col, start, end }],
    truncatedIncoming: false,
    evictedPrevious: false,
  };
}

export function buildMonthRangeList(fromDate: string, toDate: string): string[] {
  const startMonth = fromDate.slice(0, 7);
  const endMonth = toDate.slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(startMonth) || !/^\d{4}-\d{2}$/.test(endMonth) || startMonth > endMonth) {
    return [];
  }
  const result: string[] = [];
  let [y, m] = startMonth.split('-').map(Number);
  const [ey, em] = endMonth.split('-').map(Number);
  while (y < ey || (y === ey && m <= em)) {
    result.push(`${y}-${String(m).padStart(2, '0')}`);
    m += 1;
    if (m > 12) {
      m = 1;
      y += 1;
    }
    if (result.length > 600) break;
  }
  return result;
}

export interface FullLedgerSnapshotCollections {
  sales: Sale[];
  saleItems: SaleItem[];
  purchases: Purchase[];
  purchaseItems: PurchaseItem[];
  expenses: Expense[];
  stockMovements: StockMovement[];
  stockAdjustments: StockAdjustment[];
}

export interface FullSnapshotCountVerification {
  loaded: number;
  expected: number | null;
  matched: boolean;
}

export interface FullShopLedgerExportResult {
  collections: FullLedgerSnapshotCollections;
  verification: Record<keyof FullLedgerSnapshotCollections, FullSnapshotCountVerification>;
  allMatched: boolean;
}

export async function fetchFullShopSnapshotPaginated(
  shopId: string,
  baseCollections?: Partial<FullLedgerSnapshotCollections>,
  options?: {
    pageSize?: number;
    onProgress?: (progress: {
      step: number;
      totalSteps: number;
      collection: string;
      loaded: number;
      total: number | null;
    }) => void;
  }
): Promise<FullShopLedgerExportResult> {
  const pageSize = Math.max(1, options?.pageSize ?? EXPORT_PAGINATION_SIZE);
  const collectionKeys: Array<keyof FullLedgerSnapshotCollections> = [
    'sales',
    'saleItems',
    'purchases',
    'purchaseItems',
    'expenses',
    'stockMovements',
    'stockAdjustments',
  ];
  const totalSteps = collectionKeys.length;

  const verification = {} as Record<
    keyof FullLedgerSnapshotCollections,
    FullSnapshotCountVerification
  >;
  const results = {} as FullShopLedgerExportResult['collections'];

  for (let idx = 0; idx < collectionKeys.length; idx += 1) {
    const colKey = collectionKeys[idx];
    const step = idx + 1;
    const baseList = (baseCollections?.[colKey] || []) as Array<{ id: string }>;

    if (colKey === 'stockAdjustments') {
      let expected: number | null = null;
      try {
        const countSnap = await getCountFromServer(
          query(collection(db, 'shops', shopId, 'stockAdjustments'), where('ownerUid', '==', shopId))
        );
        expected = Number(countSnap.data().count) || 0;
      } catch {
        expected = null;
      }
      const fetched = await fetchAllStockAdjustmentsForExport(shopId);
      const merged = mergeByIdKeepingPrimary(
        baseList as StockAdjustment[],
        fetched
      );
      options?.onProgress?.({
        step,
        totalSteps,
        collection: colKey,
        loaded: merged.length,
        total: expected,
      });
      results.stockAdjustments = merged;
      verification.stockAdjustments = {
        loaded: fetched.length,
        expected,
        matched: expected === null ? true : fetched.length === expected,
      };
      continue;
    }

    const res = await fetchAllDocsPaginated<{ id: string }>(shopId, colKey, undefined, {
      pageSize,
      verifyCount: true,
      onProgress: (p) => {
        options?.onProgress?.({
          step,
          totalSteps,
          collection: colKey,
          loaded: p.loaded,
          total: p.total,
        });
      },
    });
    const merged = mergeByIdKeepingPrimary(baseList, res.items);
    (results as unknown as Record<string, Array<{ id: string }>>)[colKey] = merged;
    verification[colKey] = {
      loaded: res.items.length,
      expected: res.expectedCount,
      matched: res.countMatched,
    };
  }

  const allMatched = Object.values(verification).every((v) => v.matched);
  return {
    collections: results,
    verification,
    allMatched,
  };
}

export { getMonthRangeBounds };
export type {
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  SaleReturn,
  StockAdjustment,
  StockMovement,
};
