import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  Product,
  Purchase,
  PurchaseReturn,
  Sale,
  SaleItem,
  SaleReturn,
  ShopSettings,
  StockAdjustment,
  Supplier,
  SupplierCredit,
} from '../types/shop';
import {
  buildProfitTrendSeries,
  buildSaleIdsWithReturnDocs,
  buildSalesAndPnLSeries,
  computeDashboardSummary,
  computeMonthlyComparison,
  computeYearlyComparison,
} from './analytics';
import { formatPKR, getKarachiDateIso } from './formatters';
import { buildReportData } from './reports';

const mockGetAggregateFromServer = vi.fn();
const mockGetCountFromServer = vi.fn();
const mockGetDocs = vi.fn();

vi.mock('firebase/firestore', () => ({
  collection: vi.fn((_db, ...segments: string[]) => ({ path: segments.join('/') })),
  query: vi.fn((col, ...constraints) => ({ col, constraints })),
  where: vi.fn((field: string, op: string, value: unknown) => ({ type: 'where', field, op, value })),
  orderBy: vi.fn((field: string, dir?: string) => ({ type: 'orderBy', field, dir })),
  limit: vi.fn((n: number) => ({ type: 'limit', n })),
  startAfter: vi.fn((v: unknown) => ({ type: 'startAfter', v })),
  sum: vi.fn((field: string) => ({ type: 'sum', field })),
  count: vi.fn(() => ({ type: 'count' })),
  getAggregateFromServer: (...args: unknown[]) => mockGetAggregateFromServer(...args),
  getCountFromServer: (...args: unknown[]) => mockGetCountFromServer(...args),
  getDocs: (...args: unknown[]) => mockGetDocs(...args),
}));

vi.mock('../lib/firebase', () => ({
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

import {
  fetchMonthTotalsUnfiltered,
  fetchShopLifetimeKPIs,
  fetchYearTotalsUnfiltered,
  invalidateRangeCache,
  RANGE_CACHE_MAX_DOCS,
  reconcileLoadedRangesAfterMerge,
} from '../services/ledgerQueryService';

const makeSale = (overrides: Partial<Sale> & Pick<Sale, 'id' | 'saleDate'>): Sale => ({
  ownerUid: 'shop_1',
  saleNumber: `INV-${overrides.id}`,
  saleDateTime: `${overrides.saleDate}T10:00:00+05:00`,
  saleType: 'retail',
  customerName: 'Walk-in',
  paymentMethod: 'Cash',
  totalAmount: 1000,
  totalCost: 600,
  totalProfit: 400,
  totalQuantity: 10,
  itemCount: 1,
  amountPaid: 1000,
  balanceDue: 0,
  paymentStatus: 'paid',
  status: 'completed',
  notes: '',
  ...overrides,
});

const makeSaleItem = (
  overrides: Partial<SaleItem> & Pick<SaleItem, 'id' | 'saleId' | 'saleDate'>
): SaleItem => ({
  ownerUid: 'shop_1',
  productId: 'p1',
  productName: 'Milk Pack',
  categoryId: 'cat_1',
  categoryName: 'Dairy',
  brandId: 'br_1',
  brandName: 'Fresh',
  quantity: 10,
  baseQuantity: 10,
  salePricePerUnit: 100,
  purchasePriceAtSale: 60,
  lineTotal: 1000,
  lineCost: 600,
  lineProfit: 400,
  status: 'completed',
  ...overrides,
});

const makeReturn = (
  overrides: Partial<SaleReturn> & Pick<SaleReturn, 'id' | 'saleId' | 'returnDate'>
): SaleReturn => ({
  ownerUid: 'shop_1',
  returnNumber: `RET-${overrides.id}`,
  saleNumber: `INV-${overrides.saleId}`,
  saleDate: overrides.returnDate,
  customerName: 'Walk-in',
  refundMethod: 'cash_refund',
  paymentMethod: 'Cash',
  items: [],
  totalBaseQuantity: 2,
  saleableBaseQuantity: 0,
  damagedBaseQuantity: 2,
  totalReturnAmount: 200,
  totalCostRestored: 0,
  totalDamagedCost: 120,
  dueReductionAmount: 0,
  cashRefundAmount: 200,
  customerCreditAmount: 0,
  itemCount: 1,
  notes: 'Damaged',
  status: 'completed',
  ...overrides,
});

const makeAdjustment = (
  overrides: Partial<StockAdjustment> & Pick<StockAdjustment, 'id' | 'adjustmentDate'>
): StockAdjustment => ({
  ownerUid: 'shop_1',
  productId: 'p1',
  productName: 'Milk Pack',
  adjustmentType: 'damaged',
  quantity: 1,
  unitCost: 50,
  totalCost: 50,
  reason: 'Expired/Damaged',
  notes: '',
  previousStock: 10,
  newStock: 9,
  ...overrides,
});

const baseSettings: ShopSettings = {
  id: 'general',
  ownerUid: 'shop_1',
  shopName: 'Hifazat Test',
  ownerName: 'Owner',
  phone: '03000000000',
  address: 'Karachi',
  currency: 'PKR',
  timezone: 'Asia/Karachi',
  dateFormat: 'DD-MM-YYYY',
  language: 'English',
  expiryAlertDays: 30,
  autoBackupEnabled: false,
  lastBackupAt: '',
};

describe('Financial Reporting Audit — Legacy + New Returns & Period Reconciliation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('reconciles mixed legacy and new sales returns in the same period without dropping or double-counting', () => {
    const todayIso = getKarachiDateIso();
    const saleLegacy = makeSale({
      id: 'sale_legacy',
      saleDate: todayIso,
      saleType: 'retail',
      totalAmount: 1000,
      totalCost: 600,
      totalProfit: 400,
      returnedAmount: 200,
      returnedCost: 120,
      returnedDamagedCost: 70,
      returnedProfit: 80,
      returnedQuantity: 2,
      cashRefunded: 200,
    });
    const saleNew = makeSale({
      id: 'sale_new',
      saleDate: todayIso,
      saleType: 'wholesale',
      totalAmount: 2000,
      totalCost: 1200,
      totalProfit: 800,
      returnedAmount: 500,
      returnedCost: 300,
      returnedDamagedCost: 150,
      returnedProfit: 200,
      returnedQuantity: 5,
      cashRefunded: 300,
      balanceDue: 400,
      amountPaid: 1100,
      paymentStatus: 'partial',
      customerId: 'cust_1',
      customerName: 'Akbar Traders',
    });
    const cancelledSale = makeSale({
      id: 'sale_cancelled',
      saleDate: todayIso,
      totalAmount: 9999,
      totalCost: 5000,
      totalProfit: 4999,
      status: 'cancelled',
    });

    const saleItems: SaleItem[] = [
      makeSaleItem({
        id: 'si_1',
        saleId: 'sale_legacy',
        saleDate: todayIso,
        quantity: 10,
        baseQuantity: 10,
        salePricePerUnit: 100,
        purchasePriceAtSale: 60,
        lineTotal: 1000,
        lineCost: 600,
        lineProfit: 400,
        returnedBaseQty: 2,
        returnedAmount: 200,
      }),
      makeSaleItem({
        id: 'si_2',
        saleId: 'sale_new',
        saleDate: todayIso,
        quantity: 10,
        baseQuantity: 10,
        salePricePerUnit: 200,
        purchasePriceAtSale: 120,
        lineTotal: 2000,
        lineCost: 1200,
        lineProfit: 800,
        returnedBaseQty: 2.5,
        returnedAmount: 500,
      }),
    ];

    const newReturnDoc = makeReturn({
      id: 'sr_1',
      saleId: 'sale_new',
      returnDate: todayIso,
      saleDate: todayIso,
      refundMethod: 'mixed',
      totalReturnAmount: 500,
      totalCostRestored: 150,
      totalDamagedCost: 150,
      cashRefundAmount: 300,
      customerCreditAmount: 200,
    });

    const expenses: Expense[] = [
      {
        id: 'exp_1',
        ownerUid: 'shop_1',
        expenseDate: todayIso,
        categoryId: 'ec_util',
        categoryName: 'Utilities',
        title: 'Electricity',
        amount: 250,
        paymentMethod: 'Cash',
        notes: '',
      },
    ];

    const purchases: Purchase[] = [
      {
        id: 'pur_1',
        ownerUid: 'shop_1',
        purchaseNumber: 'PO-1',
        purchaseDate: todayIso,
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        totalAmount: 3000,
        totalQuantity: 50,
        itemCount: 1,
        amountPaid: 2000,
        balanceDue: 1000,
        paymentMethod: 'Cash',
        status: 'completed',
        notes: '',
      },
    ];
    const purchaseReturns: PurchaseReturn[] = [
      {
        id: 'pr_1',
        ownerUid: 'shop_1',
        returnNumber: 'PR-1',
        purchaseId: 'pur_1',
        purchaseNumber: 'PO-1',
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        returnDate: todayIso,
        refundMethod: 'payable_reduction',
        paymentMethod: 'Cash',
        items: [],
        totalBaseQuantity: 5,
        itemCount: 1,
        totalReturnAmount: 400,
        payableReductionAmount: 400,
        cashRefundAmount: 0,
        supplierCreditAmount: 0,
        notes: 'Damaged pack',
        status: 'completed',
      },
    ];
    const stockAdjustments: StockAdjustment[] = [
      makeAdjustment({ id: 'adj_1', adjustmentDate: todayIso, adjustmentType: 'expired', totalCost: 100 }),
      makeAdjustment({ id: 'adj_2', adjustmentDate: todayIso, adjustmentType: 'missing', totalCost: 30 }),
    ];
    const customers: Customer[] = [
      {
        id: 'cust_1',
        ownerUid: 'shop_1',
        name: 'Akbar Traders',
        phone: '03001234567',
        address: '',
        totalBilled: 1500,
        totalPaid: 1100,
        outstandingBalance: 400,
        creditBalance: 200,
        notes: '',
      },
    ];
    const customerCredits: CustomerCredit[] = [
      {
        id: 'cc_1',
        ownerUid: 'shop_1',
        creditNumber: 'CC-1',
        creditDate: todayIso,
        customerId: 'cust_1',
        customerName: 'Akbar Traders',
        sourceReturnId: 'sr_1',
        sourceReturnNumber: 'RET-sr_1',
        sourceSaleId: 'sale_new',
        sourceSaleNumber: 'INV-sale_new',
        originalAmount: 200,
        usedAmount: 0,
        remainingAmount: 200,
        status: 'available',
        appliedSaleIds: [],
        notes: '',
      },
    ];
    const suppliers: Supplier[] = [
      {
        id: 'sup_1',
        ownerUid: 'shop_1',
        name: 'Main Supplier',
        phone: '03009999999',
        address: '',
        totalPurchased: 3000,
        totalPaid: 2000,
        outstandingBalance: 600,
        creditBalance: 150,
        notes: '',
      },
    ];
    const supplierCredits: SupplierCredit[] = [
      {
        id: 'sc_1',
        ownerUid: 'shop_1',
        creditNumber: 'SC-1',
        creditDate: todayIso,
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        sourceReturnId: 'pr_1',
        sourceReturnNumber: 'PR-1',
        sourcePurchaseId: 'pur_1',
        sourcePurchaseNumber: 'PO-1',
        originalAmount: 150,
        usedAmount: 0,
        remainingAmount: 150,
        status: 'available',
        appliedPurchaseIds: [],
        notes: '',
      },
    ];
    const customerPayments: CustomerPayment[] = [];
    const products: Product[] = [];

    const summary = computeDashboardSummary(
      products,
      [saleLegacy, saleNew, cancelledSale],
      saleItems,
      purchases,
      expenses,
      baseSettings,
      {
        purchaseReturns,
        supplierCredits,
        stockAdjustments,
        suppliers,
        customers,
        customerPayments,
        salesReturns: [newReturnDoc],
        customerCredits,
      }
    );

    // Net sales: (1000-200) + (2000-500) = 800 + 1500 = 2300 (cancelled sale excluded)
    expect(summary.overallRevenue).toBe(2300);
    expect(summary.retailSales).toBe(800);
    expect(summary.wholesaleSales).toBe(1500);

    // COGS after returned goods: (600-120) + (1200-300) = 480 + 900 = 1380
    expect(summary.overallCogs).toBe(1380);
    expect(summary.overallGrossProfit).toBe(920); // 2300 - 1380

    // Mixed return totals: legacy (200) + new doc (500) = 700 (NOT 500, NOT 1200!)
    expect(summary.totalSalesReturns).toBe(700);
    expect(summary.monthlySalesReturns).toBe(700);
    // Damaged return write-off: legacy (70) + new doc (150) = 220 (NOT 150, NOT 370!)
    expect(summary.totalDamagedReturnWriteOffCost).toBe(220);
    expect(summary.monthlyDamagedReturnWriteOffCost).toBe(220);
    // Cash refunds: legacy (200) + new doc (300) = 500
    expect(summary.totalCustomerCashRefunds).toBe(500);

    // Adjustment write-offs: expired (100) + missing (30) = 130
    expect(summary.totalDamagedExpiredMissingCost).toBe(130);
    // Net profit: GP 920 - Expenses 250 - Adj write-offs 130 - Damaged returns 220 = 320
    expect(summary.overallNetProfit).toBe(320);

    // Purchases & purchase returns
    expect(summary.totalPurchases).toBe(3000);
    expect(summary.totalPurchaseReturns).toBe(400);
    expect(summary.netPurchases).toBe(2600);

    // Customer & supplier balances
    expect(summary.totalCustomerReceivables).toBe(400);
    expect(summary.availableCustomerCredits).toBe(200);
    expect(summary.totalSupplierPayables).toBe(600);
    expect(summary.availableSupplierCredits).toBe(150);

    // Verify daily PnL series matches exact netProfit = 320
    const dailySeries = buildSalesAndPnLSeries(
      [saleLegacy, saleNew, cancelledSale],
      expenses,
      'daily',
      todayIso,
      todayIso,
      stockAdjustments,
      undefined,
      [newReturnDoc]
    );
    expect(dailySeries).toHaveLength(1);
    expect(dailySeries[0].sales).toBe(2300);
    expect(dailySeries[0].cogs).toBe(1380);
    expect(dailySeries[0].grossProfit).toBe(920);
    expect(dailySeries[0].expenses).toBe(250);
    expect(dailySeries[0].netProfit).toBe(320);
  });

  it('reconciles all 8 reporting windows including month boundary and year boundary with mixed returns', () => {
    const legacySalePrevYear = makeSale({
      id: 's_2025_12',
      saleDate: '2025-12-31',
      totalAmount: 1000,
      totalCost: 600,
      totalProfit: 400,
      returnedAmount: 100,
      returnedCost: 60,
      returnedDamagedCost: 40,
      returnedProfit: 40,
      returnedQuantity: 1,
    });
    const newSaleJanEnd = makeSale({
      id: 's_2026_01',
      saleDate: '2026-01-31',
      totalAmount: 1500,
      totalCost: 900,
      totalProfit: 600,
      returnedAmount: 300,
      returnedCost: 180,
      returnedDamagedCost: 90,
      returnedProfit: 120,
      returnedQuantity: 2,
    });
    const newSaleFebStart = makeSale({
      id: 's_2026_02',
      saleDate: '2026-02-01',
      totalAmount: 2000,
      totalCost: 1200,
      totalProfit: 800,
    });
    const returnInFebForJanSale = makeReturn({
      id: 'sr_feb',
      saleId: 's_2026_01',
      saleDate: '2026-01-31',
      returnDate: '2026-02-01',
      totalReturnAmount: 300,
      totalDamagedCost: 90,
    });

    const expenses: Expense[] = [
      { id: 'e1', ownerUid: 'shop_1', expenseDate: '2025-12-31', categoryId: 'ec_r', categoryName: 'Rent', title: 'Dec', amount: 100, paymentMethod: 'Cash', notes: '' },
      { id: 'e2', ownerUid: 'shop_1', expenseDate: '2026-01-31', categoryId: 'ec_r', categoryName: 'Rent', title: 'Jan', amount: 150, paymentMethod: 'Cash', notes: '' },
      { id: 'e3', ownerUid: 'shop_1', expenseDate: '2026-02-01', categoryId: 'ec_r', categoryName: 'Rent', title: 'Feb', amount: 200, paymentMethod: 'Cash', notes: '' },
    ];
    const purchases: Purchase[] = [
      { id: 'p1', ownerUid: 'shop_1', purchaseNumber: 'P1', purchaseDate: '2025-12-31', supplierId: 'sup_1', supplierName: 'Sup', totalAmount: 500, totalQuantity: 5, itemCount: 1, amountPaid: 500, balanceDue: 0, paymentMethod: 'Cash', status: 'completed', notes: '' },
      { id: 'p2', ownerUid: 'shop_1', purchaseNumber: 'P2', purchaseDate: '2026-01-31', supplierId: 'sup_1', supplierName: 'Sup', totalAmount: 700, totalQuantity: 7, itemCount: 1, amountPaid: 700, balanceDue: 0, paymentMethod: 'Cash', status: 'completed', notes: '' },
      { id: 'p3', ownerUid: 'shop_1', purchaseNumber: 'P3', purchaseDate: '2026-02-01', supplierId: 'sup_1', supplierName: 'Sup', totalAmount: 900, totalQuantity: 9, itemCount: 1, amountPaid: 900, balanceDue: 0, paymentMethod: 'Cash', status: 'completed', notes: '' },
    ];
    const adjs: StockAdjustment[] = [
      makeAdjustment({ id: 'a1', adjustmentDate: '2026-01-31', totalCost: 50 }),
    ];

    const sales = [legacySalePrevYear, newSaleJanEnd, newSaleFebStart];
    const returns = [returnInFebForJanSale];

    // 1. Today (single day)
    const todayRange = buildSalesAndPnLSeries(sales, expenses, 'daily', '2026-02-01', '2026-02-01', adjs, undefined, returns);
    expect(todayRange[0].sales).toBe(2000);
    expect(todayRange[0].netProfit).toBe(2000 - 1200 - 200 - 90); // 510 (damaged return dated Feb 1)

    // 2. Last 7 days (crosses month boundary Jan 31 -> Feb 1)
    const last7 = buildSalesAndPnLSeries(sales, expenses, 'daily', '2026-01-26', '2026-02-01', adjs, undefined, returns);
    const sum7Sales = last7.reduce((a, b) => a + b.sales, 0);
    const sum7NetProfit = last7.reduce((a, b) => a + b.netProfit, 0);
    expect(sum7Sales).toBe(1200 + 2000); // 3200
    expect(sum7NetProfit).toBe((480 - 150 - 50) + (800 - 200 - 90)); // 280 + 510 = 790

    // 3. Last 30 days (Jan 3 -> Feb 1)
    const last30 = buildProfitTrendSeries(sales, expenses, 'daily', '2026-01-03', '2026-02-01', adjs, undefined, returns);
    expect(last30.reduce((a, b) => a + b.sales, 0)).toBe(3200);
    expect(last30.reduce((a, b) => a + b.netProfit, 0)).toBe(790);

    // 4. Current month (Feb 2026) vs 5. Previous month (Jan 2026) — month boundary
    const monthComp = computeMonthlyComparison(sales, purchases, expenses, '2026-02', adjs, undefined, returns);
    expect(monthComp.previousSales).toBe(1200); // Jan net sales
    expect(monthComp.previousGrossProfit).toBe(480);
    expect(monthComp.previousProfit).toBe(480 - 150 - 50); // 280 (no double-count of Feb return doc!)
    expect(monthComp.previousPurchases).toBe(700);
    expect(monthComp.currentSales).toBe(2000); // Feb net sales
    expect(monthComp.currentGrossProfit).toBe(800);
    expect(monthComp.currentProfit).toBe(800 - 200 - 90); // 510 (damaged return counted on returnDate Feb 1)
    expect(monthComp.currentPurchases).toBe(900);

    // 6. Custom date range spanning year boundary (2025-12-30 -> 2026-01-31)
    const custom = buildProfitTrendSeries(sales, expenses, 'daily', '2025-12-30', '2026-01-31', adjs, undefined, returns);
    expect(custom.reduce((a, b) => a + b.sales, 0)).toBe(900 + 1200); // 2100
    // Dec 31 legacy sale keeps its 40 damaged write-off; Jan 31 new sale skips fallback (return doc is Feb 1)
    expect(custom.reduce((a, b) => a + b.netProfit, 0)).toBe((360 - 100 - 40) + (480 - 150 - 50)); // 220 + 280 = 500

    // 7. Month boundary (2026-01 vs 2025-12) — legacy Dec sale preserved even though Feb return doc exists
    const decJanComp = computeMonthlyComparison(sales, purchases, expenses, '2026-01', adjs, undefined, returns);
    expect(decJanComp.previousProfit).toBe(360 - 100 - 40); // 220 (legacy Dec 31 damaged write-off NOT dropped!)
    expect(decJanComp.currentProfit).toBe(480 - 150 - 50); // 280

    // 8. Year boundary (2026 vs 2025)
    const yearComp = computeYearlyComparison(sales, purchases, expenses, '2026', adjs, undefined, returns);
    expect(yearComp.previousSales).toBe(900);
    expect(yearComp.previousProfit).toBe(360 - 100 - 40); // 220
    expect(yearComp.currentSales).toBe(3200);
    expect(yearComp.currentProfit).toBe(280 + 510); // 790
    expect(yearComp.previousPurchases).toBe(500);
    expect(yearComp.currentPurchases).toBe(1600);
  });

  it('does not resurrect legacy damaged fallback when knownSaleIdsWithReturnDocs excludes a filtered return doc', () => {
    const saleWithDoc = makeSale({
      id: 'sale_online_cash_refund',
      saleDate: '2026-02-10',
      totalAmount: 1000,
      totalCost: 600,
      totalProfit: 400,
      returnedAmount: 200,
      returnedCost: 120,
      returnedDamagedCost: 120,
      returnedProfit: 80,
      paymentMethod: 'Online',
    });
    const returnDoc = makeReturn({
      id: 'sr_cash',
      saleId: 'sale_online_cash_refund',
      saleDate: '2026-02-10',
      returnDate: '2026-02-10',
      paymentMethod: 'Cash',
      totalDamagedCost: 120,
    });
    const knownIds = buildSaleIdsWithReturnDocs([returnDoc]);
    const series = buildProfitTrendSeries(
      [saleWithDoc],
      [],
      'daily',
      '2026-02-10',
      '2026-02-10',
      [],
      undefined,
      [], // filtered out by paymentMethod='Online'
      knownIds
    );
    expect(series).toHaveLength(1);
    expect(series[0].netProfit).toBe(320); // GP 800-480=320, NOT double/resurrected minus 120
  });
});

describe('Financial Reporting Audit — RANGE_CACHE_MAX_DOCS Truncation Guard', () => {
  it('never marks an incoming range complete when its size exceeds maxDocs', () => {
    const existing = [{ shopId: 's1', col: 'sales', start: '2026-01-01', end: '2026-01-10' }];
    const result = reconcileLoadedRangesAfterMerge(
      existing,
      's1',
      'sales',
      '2026-01-11',
      '2026-01-31',
      RANGE_CACHE_MAX_DOCS + 1,
      RANGE_CACHE_MAX_DOCS + 50,
      RANGE_CACHE_MAX_DOCS
    );
    expect(result.truncatedIncoming).toBe(true);
    expect(result.evictedPrevious).toBe(false);
    expect(result.nextRanges).toEqual([]);
  });

  it('evicts prior markers for the same collection when merging exceeds maxDocs while keeping the complete incoming range', () => {
    const existing = [
      { shopId: 's1', col: 'sales', start: '2026-01-01', end: '2026-01-10' },
      { shopId: 's1', col: 'expenses', start: '2026-01-01', end: '2026-01-10' },
      { shopId: 's2', col: 'sales', start: '2026-01-01', end: '2026-01-10' },
    ];
    const result = reconcileLoadedRangesAfterMerge(
      existing,
      's1',
      'sales',
      '2026-02-01',
      '2026-02-10',
      5000,
      RANGE_CACHE_MAX_DOCS + 100,
      RANGE_CACHE_MAX_DOCS
    );
    expect(result.truncatedIncoming).toBe(false);
    expect(result.evictedPrevious).toBe(true);
    expect(result.nextRanges).toEqual([
      { shopId: 's1', col: 'expenses', start: '2026-01-01', end: '2026-01-10' },
      { shopId: 's2', col: 'sales', start: '2026-01-01', end: '2026-01-10' },
      { shopId: 's1', col: 'sales', start: '2026-02-01', end: '2026-02-10' },
    ]);
  });

  it('preserves all markers when merged count fits within maxDocs', () => {
    const existing = [{ shopId: 's1', col: 'sales', start: '2026-01-01', end: '2026-01-10' }];
    const result = reconcileLoadedRangesAfterMerge(
      existing,
      's1',
      'sales',
      '2026-01-11',
      '2026-01-20',
      100,
      200,
      RANGE_CACHE_MAX_DOCS
    );
    expect(result.truncatedIncoming).toBe(false);
    expect(result.evictedPrevious).toBe(false);
    expect(result.nextRanges).toHaveLength(2);
  });
});

describe('Financial Reporting Audit — Server Aggregate Helpers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    invalidateRangeCache();
    mockGetCountFromServer.mockResolvedValue({ data: () => ({ count: 0 }) });
  });

  it('fetchMonthTotalsUnfiltered uses preloaded stockAdjustments and skips getDocs/getCountFromServer when sales have zero damaged returns', async () => {
    mockGetAggregateFromServer.mockImplementation(
      async (q: { col: { path: string }; constraints: Array<{ field?: string; op?: string; value?: unknown }> }) => {
        const path = q.col.path;
        const isCancelled = q.constraints.some((c) => c.field === 'status' && c.value === 'cancelled');
        if (isCancelled) return { data: () => ({}) };
        if (path.endsWith('/sales')) {
          return {
            data: () => ({
              totalAmount: 10000,
              returnedAmount: 1000,
              totalCost: 6000,
              returnedCost: 600,
              returnedDamagedCost: 0,
              totalQuantity: 100,
              returnedQuantity: 10,
            }),
          };
        }
        if (path.endsWith('/expenses')) return { data: () => ({ amount: 800 }) };
        if (path.endsWith('/purchases')) return { data: () => ({ totalAmount: 4500 }) };
        if (path.endsWith('/salesReturns')) return { data: () => ({ totalDamagedCost: 200 }) };
        return { data: () => ({}) };
      }
    );

    const preloaded = [
      makeAdjustment({ id: 'a1', adjustmentDate: '2026-02-05', totalCost: 150 }),
      makeAdjustment({ id: 'a2', adjustmentDate: '2026-01-10', totalCost: 999 }),
    ];

    const rows = await fetchMonthTotalsUnfiltered('shop_1', ['2026-02'], {
      stockAdjustments: preloaded,
    });
    expect(mockGetDocs).not.toHaveBeenCalled();
    expect(mockGetCountFromServer).not.toHaveBeenCalled();
    expect(rows).toEqual([
      {
        period: '2026-02',
        sales: 9000,
        cogs: 5400,
        grossProfit: 3600,
        expenses: 800,
        writeOffs: 350, // 150 adj + 200 cross-period return doc (0 active sales damaged cost in Feb)
        netProfit: 2450, // 3600 - 800 - 350
        purchases: 4500,
        units: 90,
      },
    ]);
  });

  it('reconciles per-sale damaged-return costs consistently across fetchMonthTotalsUnfiltered and fetchYearTotalsUnfiltered', async () => {
    const shop = 'shop_mixed_returns';
    const salesDocs: Sale[] = [
      // 1. Legacy sale with damaged cost and NO separate return doc
      makeSale({
        id: 'sale_legacy_1',
        ownerUid: shop,
        saleDate: '2026-03-04',
        totalAmount: 1000,
        totalCost: 600,
        totalQuantity: 10,
        returnedAmount: 200,
        returnedCost: 120,
        returnedDamagedCost: 80,
        returnedQuantity: 2,
      }),
      // 2. New sale with separate return doc in the SAME month
      makeSale({
        id: 'sale_new_1',
        ownerUid: shop,
        saleDate: '2026-03-10',
        totalAmount: 2000,
        totalCost: 1200,
        totalQuantity: 10,
        returnedAmount: 300,
        returnedCost: 180,
        returnedDamagedCost: 150,
        returnedQuantity: 3,
      }),
      // 3. Sale with MULTIPLE partial returns (one in Mar, one in Apr)
      makeSale({
        id: 'sale_partial_1',
        ownerUid: shop,
        saleDate: '2026-03-15',
        totalAmount: 3000,
        totalCost: 1800,
        totalQuantity: 15,
        returnedAmount: 500,
        returnedCost: 300,
        returnedDamagedCost: 180, // 70 (Mar) + 110 (Apr)
        returnedQuantity: 5,
      }),
      // 4. Sale in Mar returned ONLY in Apr (tests cross-month existence check)
      makeSale({
        id: 'sale_cross_month',
        ownerUid: shop,
        saleDate: '2026-03-28',
        totalAmount: 1500,
        totalCost: 900,
        totalQuantity: 8,
        returnedAmount: 250,
        returnedCost: 150,
        returnedDamagedCost: 90,
        returnedQuantity: 2,
      }),
      // 5. Sale with ZERO damaged-return cost
      makeSale({
        id: 'sale_clean',
        ownerUid: shop,
        saleDate: '2026-03-29',
        totalAmount: 500,
        totalCost: 300,
        totalQuantity: 5,
        returnedDamagedCost: 0,
      }),
    ];

    const returnDocs: SaleReturn[] = [
      makeReturn({
        id: 'sr_new_1',
        ownerUid: shop,
        saleId: 'sale_new_1',
        saleDate: '2026-03-10',
        returnDate: '2026-03-12',
        totalDamagedCost: 150,
      }),
      makeReturn({
        id: 'sr_partial_a',
        ownerUid: shop,
        saleId: 'sale_partial_1',
        saleDate: '2026-03-15',
        returnDate: '2026-03-16',
        totalDamagedCost: 70,
      }),
      makeReturn({
        id: 'sr_partial_b',
        ownerUid: shop,
        saleId: 'sale_partial_1',
        saleDate: '2026-03-15',
        returnDate: '2026-04-02',
        totalDamagedCost: 110,
      }),
      makeReturn({
        id: 'sr_cross',
        ownerUid: shop,
        saleId: 'sale_cross_month',
        saleDate: '2026-03-28',
        returnDate: '2026-04-05',
        totalDamagedCost: 90,
      }),
    ];

    const makeSnapshot = (rows: Array<{ id: string }>) => ({
      docs: rows.map((row) => ({
        id: row.id,
        data: () => {
          const { id: _id, ...rest } = row;
          return rest;
        },
      })),
    });

    const filterByBounds = <T extends { id: string }>(
      rows: T[],
      constraints: Array<{ type?: string; field?: string; op?: string; value?: unknown }>,
      dateField: keyof T
    ) =>
      rows.filter((r) => {
        for (const c of constraints) {
          if (c.type === 'where' && c.field === dateField) {
            const val = String(r[dateField] || '');
            if (c.op === '>=' && val < String(c.value)) return false;
            if (c.op === '<=' && val > String(c.value)) return false;
          }
        }
        return true;
      });

    mockGetDocs.mockImplementation(
      async (q: {
        col: { path: string };
        constraints: Array<{ type?: string; field?: string; op?: string; value?: unknown }>;
      }) => {
        const path = q.col.path;
        if (path.endsWith('/stockAdjustments')) return makeSnapshot([]);
        if (path.endsWith('/sales')) {
          return makeSnapshot(filterByBounds(salesDocs, q.constraints, 'saleDate'));
        }
        if (path.endsWith('/salesReturns')) {
          return makeSnapshot(filterByBounds(returnDocs, q.constraints, 'returnDate'));
        }
        return makeSnapshot([]);
      }
    );

    mockGetCountFromServer.mockImplementation(
      async (q: {
        col: { path: string };
        constraints: Array<{ type?: string; field?: string; value?: unknown }>;
      }) => {
        const saleId = q.constraints.find((c) => c.field === 'saleId')?.value;
        const countVal = returnDocs.filter((r) => r.saleId === saleId).length;
        return { data: () => ({ count: countVal }) };
      }
    );

    mockGetAggregateFromServer.mockImplementation(
      async (q: {
        col: { path: string };
        constraints: Array<{ type?: string; field?: string; op?: string; value?: unknown }>;
      }) => {
        const path = q.col.path;
        const isCancelled = q.constraints.some((c) => c.field === 'status' && c.value === 'cancelled');
        if (isCancelled) return { data: () => ({}) };
        if (path.endsWith('/sales')) {
          const matched = filterByBounds(salesDocs, q.constraints, 'saleDate').filter(
            (s) => s.status !== 'cancelled'
          );
          return {
            data: () => ({
              totalAmount: matched.reduce((a, s) => a + s.totalAmount, 0),
              returnedAmount: matched.reduce((a, s) => a + (s.returnedAmount || 0), 0),
              totalCost: matched.reduce((a, s) => a + s.totalCost, 0),
              returnedCost: matched.reduce((a, s) => a + (s.returnedCost || 0), 0),
              returnedDamagedCost: matched.reduce((a, s) => a + (s.returnedDamagedCost || 0), 0),
              totalQuantity: matched.reduce((a, s) => a + s.totalQuantity, 0),
              returnedQuantity: matched.reduce((a, s) => a + (s.returnedQuantity || 0), 0),
            }),
          };
        }
        if (path.endsWith('/salesReturns')) {
          const matched = filterByBounds(returnDocs, q.constraints, 'returnDate');
          return {
            data: () => ({
              totalDamagedCost: matched.reduce((a, r) => a + (r.totalDamagedCost || 0), 0),
            }),
          };
        }
        return { data: () => ({ amount: 0, totalAmount: 0 }) };
      }
    );

    // Query March ONLY first so sale_cross_month MUST use getCountFromServer to detect April's return doc!
    const marRows = await fetchMonthTotalsUnfiltered(shop, ['2026-03'], { stockAdjustments: [] });
    // March damaged return loss = legacy (80) + sr_new_1 (150) + sr_partial_a (70) = 300
    // (sale_cross_month has April doc -> excluded from March!)
    expect(marRows[0].writeOffs).toBe(300);
    expect(marRows[0].sales).toBe(6750); // 8000 - 1250
    expect(marRows[0].cogs).toBe(4050); // 4800 - 750
    expect(marRows[0].grossProfit).toBe(2700);
    expect(marRows[0].netProfit).toBe(2400); // 2700 - 300
    // Only legacy_1 and cross_month needed getCountFromServer (new_1 & partial_1 already seen in March returnDocs!)
    expect(mockGetCountFromServer).toHaveBeenCalledTimes(2);

    // Query April (no sales in April -> 0 extra getDocs/getCountFromServer!)
    const docsBeforeApr = mockGetDocs.mock.calls.length;
    const countsBeforeApr = mockGetCountFromServer.mock.calls.length;
    const aprRows = await fetchMonthTotalsUnfiltered(shop, ['2026-04'], { stockAdjustments: [] });
    // April damaged return loss = sr_partial_b (110) + sr_cross (90) = 200
    expect(aprRows[0].writeOffs).toBe(200);
    expect(aprRows[0].netProfit).toBe(-200);
    expect(mockGetDocs).toHaveBeenCalledTimes(docsBeforeApr);
    expect(mockGetCountFromServer).toHaveBeenCalledTimes(countsBeforeApr);

    // Query full year 2026 -> March (300) + April (200) = 500 EXACT!
    const yearRows = await fetchYearTotalsUnfiltered(shop, ['2026']);
    expect(yearRows[0].writeOffs).toBe(500); // legacy 80 + new 150 + partial (70+110) + cross 90
    expect(yearRows[0].sales).toBe(6750);
    expect(yearRows[0].cogs).toBe(4050);
    expect(yearRows[0].grossProfit).toBe(2700);
    expect(yearRows[0].netProfit).toBe(2200); // 2700 - 500
    // Exact reconciliation: March + April == Full Year
    expect((marRows[0].writeOffs ?? 0) + (aprRows[0].writeOffs ?? 0)).toBe(yearRows[0].writeOffs);
    expect(marRows[0].netProfit + aprRows[0].netProfit).toBe(yearRows[0].netProfit);
  });

  it('fetchShopLifetimeKPIs uses Math.max for lifetime legacy and new sales returns so legacy returns are never dropped', async () => {
    mockGetAggregateFromServer.mockImplementation(
      async (q: { col: { path: string }; constraints: Array<{ field?: string; value?: unknown }> }) => {
        const path = q.col.path;
        const isCancelled = q.constraints.some((c) => c.field === 'status' && c.value === 'cancelled');
        if (isCancelled) return { data: () => ({}) };
        if (path.endsWith('/sales')) {
          return {
            data: () => ({
              totalAmount: 10000,
              returnedAmount: 1500, // legacy 1000 + new 500
              returnedCost: 900,
              returnedDamagedCost: 400, // legacy 250 + new 150
              cashRefunded: 700, // legacy 400 + new 300
              totalCount: 5,
            }),
          };
        }
        if (path.endsWith('/saleItems')) return { data: () => ({ lineCost: 6000 }) };
        if (path.endsWith('/salesReturns')) {
          return {
            data: () => ({
              totalReturnAmount: 500,
              totalDamagedCost: 150,
              cashRefundAmount: 300,
            }),
          };
        }
        return { data: () => ({}) };
      }
    );

    const kpis = await fetchShopLifetimeKPIs('shop_1', undefined, { stockAdjustments: [] });
    expect(mockGetDocs).not.toHaveBeenCalled();
    expect(kpis.totalSalesReturns).toBe(1500);
    expect(kpis.totalDamagedReturnWriteOffCost).toBe(400);
    expect(kpis.totalCustomerCashRefunds).toBe(700);
    // overallRevenue = 10000 - 1500 = 8500; cogs = 6000 - 900 = 5100; GP = 3400; netProfit = 3400 - 400 = 3000
    expect(kpis.overallRevenue).toBe(8500);
    expect(kpis.overallCogs).toBe(5100);
    expect(kpis.overallGrossProfit).toBe(3400);
    expect(kpis.overallNetProfit).toBe(3000);
  });

  it('reconciles mixed legacy and new sales returns per sale across P&L, monthly, and yearly reports with no double-counting', () => {
    const mixedSales: Sale[] = [
      {
        id: 'sale_legacy',
        ownerUid: 'shop_1',
        saleNumber: 'SL-L1',
        saleDate: '2026-03-10',
        saleDateTime: '10-03-2026 10:00',
        paymentMethod: 'Cash',
        totalAmount: 1000,
        totalCost: 600,
        totalProfit: 400,
        totalQuantity: 10,
        itemCount: 1,
        notes: '',
        status: 'completed',
        returnedAmount: 200,
        returnedCost: 120,
        returnedProfit: 80,
        returnedQuantity: 2,
        returnedDamagedCost: 80,
        cashRefunded: 150,
      },
      {
        id: 'sale_new',
        ownerUid: 'shop_1',
        saleNumber: 'SL-N1',
        saleDate: '2026-03-15',
        saleDateTime: '15-03-2026 11:00',
        paymentMethod: 'Cash',
        totalAmount: 2000,
        totalCost: 1200,
        totalProfit: 800,
        totalQuantity: 20,
        itemCount: 1,
        notes: '',
        status: 'completed',
        returnedAmount: 500,
        returnedCost: 300,
        returnedProfit: 200,
        returnedQuantity: 5,
        returnedDamagedCost: 150,
        cashRefunded: 400,
      },
      {
        id: 'sale_cross',
        ownerUid: 'shop_1',
        saleNumber: 'SL-C1',
        saleDate: '2026-03-20',
        saleDateTime: '20-03-2026 12:00',
        paymentMethod: 'Cash',
        totalAmount: 1500,
        totalCost: 900,
        totalProfit: 600,
        totalQuantity: 15,
        itemCount: 1,
        notes: '',
        status: 'completed',
        returnedAmount: 300,
        returnedCost: 180,
        returnedProfit: 120,
        returnedQuantity: 3,
        returnedDamagedCost: 90,
        cashRefunded: 250,
      },
    ];

    const mixedSaleItems: SaleItem[] = [
      {
        id: 'si_legacy',
        ownerUid: 'shop_1',
        saleId: 'sale_legacy',
        productId: 'p1',
        productName: 'Item 1',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 10,
        returnedBaseQty: 2,
        salePricePerUnit: 100,
        purchasePriceAtSale: 60,
        lineTotal: 1000,
        returnedAmount: 200,
        lineCost: 600,
        lineProfit: 400,
        saleDate: '2026-03-10',
        status: 'completed',
      },
      {
        id: 'si_new',
        ownerUid: 'shop_1',
        saleId: 'sale_new',
        productId: 'p1',
        productName: 'Item 1',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 20,
        returnedBaseQty: 5,
        salePricePerUnit: 100,
        purchasePriceAtSale: 60,
        lineTotal: 2000,
        returnedAmount: 500,
        lineCost: 1200,
        lineProfit: 800,
        saleDate: '2026-03-15',
        status: 'completed',
      },
      {
        id: 'si_cross',
        ownerUid: 'shop_1',
        saleId: 'sale_cross',
        productId: 'p1',
        productName: 'Item 1',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 15,
        returnedBaseQty: 3,
        salePricePerUnit: 100,
        purchasePriceAtSale: 60,
        lineTotal: 1500,
        returnedAmount: 300,
        lineCost: 900,
        lineProfit: 600,
        saleDate: '2026-03-20',
        status: 'completed',
      },
    ];

    const mixedReturns: SaleReturn[] = [
      {
        id: 'sr_new',
        ownerUid: 'shop_1',
        returnNumber: 'SR-1',
        returnDate: '2026-03-16',
        saleId: 'sale_new',
        saleNumber: 'SL-N1',
        saleDate: '2026-03-15',
        refundMethod: 'cash_refund',
        paymentMethod: 'Cash',
        totalReturnAmount: 500,
        dueReductionAmount: 0,
        cashRefundAmount: 400,
        customerCreditAmount: 0,
        totalBaseQuantity: 5,
        saleableBaseQuantity: 0,
        damagedBaseQuantity: 5,
        totalCostRestored: 150,
        totalDamagedCost: 150,
        itemCount: 1,
        items: [],
        notes: 'Damaged',
        status: 'completed',
      },
      {
        id: 'sr_cross',
        ownerUid: 'shop_1',
        returnNumber: 'SR-2',
        returnDate: '2026-04-05',
        saleId: 'sale_cross',
        saleNumber: 'SL-C1',
        saleDate: '2026-03-20',
        refundMethod: 'cash_refund',
        paymentMethod: 'Cash',
        totalReturnAmount: 300,
        dueReductionAmount: 0,
        cashRefundAmount: 250,
        customerCreditAmount: 0,
        totalBaseQuantity: 3,
        saleableBaseQuantity: 0,
        damagedBaseQuantity: 3,
        totalCostRestored: 90,
        totalDamagedCost: 90,
        itemCount: 1,
        items: [],
        notes: 'Damaged',
        status: 'completed',
      },
    ];

    const findRowValue = (rows: (string | number)[][], label: string) =>
      rows.find((r) => r[0] === label)?.[1];

    // 1. P&L for March only: legacy (sale_legacy) included + sr_new included; sale_cross excluded (doc is in April)
    const marPnl = buildReportData('profit_loss', {
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
      settings: null,
      products: [],
      sales: mixedSales,
      saleItems: mixedSaleItems,
      purchases: [],
      expenses: [],
      stockMovements: [],
      salesReturns: mixedReturns,
    });
    expect(findRowValue(marPnl.rows, 'Sales Returns Recorded (Period)')).toBe(formatPKR(700));
    expect(findRowValue(marPnl.rows, 'Customer Cash Refunds Issued (Period)')).toBe(formatPKR(550));
    expect(findRowValue(marPnl.rows, 'Less: Damaged Sales Return Write-Off Loss (FIFO Cost)')).toBe(
      formatPKR(230)
    );
    expect(findRowValue(marPnl.rows, 'Net Profit / (Loss)')).toBe(formatPKR(1170));

    // 2. P&L for March-April: legacy + sr_new + sr_cross, zero double-counting
    const fullPnl = buildReportData('profit_loss', {
      fromDate: '2026-03-01',
      toDate: '2026-04-30',
      settings: null,
      products: [],
      sales: mixedSales,
      saleItems: mixedSaleItems,
      purchases: [],
      expenses: [],
      stockMovements: [],
      salesReturns: mixedReturns,
    });
    expect(findRowValue(fullPnl.rows, 'Sales Returns Recorded (Period)')).toBe(formatPKR(1000));
    expect(findRowValue(fullPnl.rows, 'Customer Cash Refunds Issued (Period)')).toBe(formatPKR(800));
    expect(findRowValue(fullPnl.rows, 'Less: Damaged Sales Return Write-Off Loss (FIFO Cost)')).toBe(
      formatPKR(320)
    );
    expect(findRowValue(fullPnl.rows, 'Net Profit / (Loss)')).toBe(formatPKR(1080));

    // 3. Monthly business summary (March + April)
    const monthly = buildReportData('monthly_business', {
      fromDate: '2026-03-01',
      toDate: '2026-04-30',
      settings: null,
      products: [],
      sales: mixedSales,
      saleItems: mixedSaleItems,
      purchases: [],
      expenses: [],
      stockMovements: [],
      salesReturns: mixedReturns,
    });
    expect(monthly.rows).toHaveLength(2);
    // [Month, Units, Sales, COGS, GP, Expenses, Net Profit, Purchases]
    expect(monthly.rows[0].slice(1)).toEqual([35, 3500, 2100, 1400, 0, 1170, 0]);
    expect(monthly.rows[1].slice(1)).toEqual([0, 0, 0, 0, 0, -90, 0]);

    // 4. Yearly business summary
    const yearly = buildReportData('yearly_business', {
      fromDate: '2026-01-01',
      toDate: '2026-12-31',
      settings: null,
      products: [],
      sales: mixedSales,
      saleItems: mixedSaleItems,
      purchases: [],
      expenses: [],
      stockMovements: [],
      salesReturns: mixedReturns,
    });
    expect(yearly.rows).toHaveLength(1);
    expect(yearly.rows[0]).toEqual(['2026', 35, 3500, 2100, 1400, 0, 1080, 0]);
    // March + April Net Profit === Yearly Net Profit
    expect(Number(monthly.rows[0][6]) + Number(monthly.rows[1][6])).toBe(Number(yearly.rows[0][6]));
  });
});
