// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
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

type MockConstraint =
  | { __type: 'where'; field: string; op: string; value: unknown }
  | { __type: 'orderBy'; field: string; dir: 'asc' | 'desc' }
  | { __type: 'limit'; count: number }
  | { __type: 'startAfter'; snap: { id: string } };

vi.mock('firebase/firestore', () => {
  const collection = (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  });
  const documentId = () => '__name__';
  const where = (field: string, op: string, value: unknown): MockConstraint => ({
    __type: 'where',
    field,
    op,
    value,
  });
  const orderBy = (field: string, dir: 'asc' | 'desc' = 'asc'): MockConstraint => ({
    __type: 'orderBy',
    field,
    dir,
  });
  const limit = (countVal: number): MockConstraint => ({
    __type: 'limit',
    count: countVal,
  });
  const startAfter = (snap: { id: string }): MockConstraint => ({
    __type: 'startAfter',
    snap,
  });
  const query = (colRef: { path: string }, ...constraints: MockConstraint[]) => ({
    __type: 'query',
    path: colRef.path,
    constraints,
  });
  const count = () => ({ __agg: 'count' });
  const sum = (field: string) => ({ __agg: 'sum', field });

  const evaluateQuery = (q: { path: string; constraints: MockConstraint[] }) => {
    const prefix = `${q.path}/`;
    const rows: Array<{ id: string; data: Record<string, unknown> }> = [];
    for (const [docPath, raw] of mockState.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;

      let ok = true;
      for (const c of q.constraints) {
        if (c.__type !== 'where') continue;
        const val = c.field === '__name__' ? remainder : raw[c.field];
        if (c.op === '==') {
          if (val !== c.value) ok = false;
        } else if (c.op === '>=') {
          if (typeof val !== 'string' || typeof c.value !== 'string' || val < c.value) {
            if (!(typeof val === 'number' && typeof c.value === 'number' && val >= c.value)) {
              ok = false;
            }
          }
        } else if (c.op === '<=') {
          if (typeof val !== 'string' || typeof c.value !== 'string' || val > c.value) {
            if (!(typeof val === 'number' && typeof c.value === 'number' && val <= c.value)) {
              ok = false;
            }
          }
        } else if (c.op === '>') {
          if (typeof val !== 'number' || typeof c.value !== 'number' || val <= c.value) ok = false;
        } else if (c.op === 'in') {
          if (!Array.isArray(c.value) || !c.value.includes(val)) ok = false;
        }
        if (!ok) break;
      }
      if (ok) rows.push({ id: remainder, data: structuredClone(raw) });
    }

    const orderConstraint = q.constraints.find(
      (c): c is Extract<MockConstraint, { __type: 'orderBy' }> => c.__type === 'orderBy'
    );
    rows.sort((a, b) => {
      if (orderConstraint) {
        const av = a.data[orderConstraint.field];
        const bv = b.data[orderConstraint.field];
        const cmp = String(av ?? '').localeCompare(String(bv ?? ''));
        if (cmp !== 0) return orderConstraint.dir === 'desc' ? -cmp : cmp;
      }
      const idCmp = a.id.localeCompare(b.id);
      return orderConstraint?.dir === 'desc' ? -idCmp : idCmp;
    });

    let sliced = rows;
    const afterConstraint = q.constraints.find(
      (c): c is Extract<MockConstraint, { __type: 'startAfter' }> => c.__type === 'startAfter'
    );
    if (afterConstraint) {
      const idx = sliced.findIndex((r) => r.id === afterConstraint.snap.id);
      if (idx >= 0) sliced = sliced.slice(idx + 1);
    }

    const limitConstraint = q.constraints.find(
      (c): c is Extract<MockConstraint, { __type: 'limit' }> => c.__type === 'limit'
    );
    if (limitConstraint) {
      sliced = sliced.slice(0, limitConstraint.count);
    }
    return sliced;
  };

  const getDocs = async (q: { path: string; constraints: MockConstraint[] }) => {
    const rows = evaluateQuery(q);
    return {
      empty: rows.length === 0,
      docs: rows.map((r) => ({
        id: r.id,
        data: () => r.data,
      })),
    };
  };

  const getCountFromServer = async (q: { path: string; constraints: MockConstraint[] }) => {
    const rows = evaluateQuery(q);
    return { data: () => ({ count: rows.length }) };
  };

  const getAggregateFromServer = async (
    q: { path: string; constraints: MockConstraint[] },
    spec: Record<string, { __agg: 'count' | 'sum'; field?: string }>
  ) => {
    const rows = evaluateQuery(q);
    const out: Record<string, number> = {};
    for (const [k, s] of Object.entries(spec)) {
      if (s.__agg === 'count') {
        out[k] = rows.length;
      } else {
        out[k] = rows.reduce((acc, r) => acc + (Number(r.data[s.field!]) || 0), 0);
      }
    }
    return { data: () => out };
  };

  return {
    collection,
    documentId,
    where,
    orderBy,
    limit,
    startAfter,
    query,
    count,
    sum,
    getDocs,
    getCountFromServer,
    getAggregateFromServer,
  };
});

import type { Expense, Product, Purchase, Sale, SaleItem, StockAdjustment } from '../types/shop';
import {
  calcGrowthPct,
  computeDashboardSummary,
  computeYearlyComparison,
} from '../utils/analytics';
import { formatMonthLabel, roundMoney } from '../utils/formatters';
import { buildReportData } from '../utils/reports';
import { invalidateStockAdjustmentsCache } from './historyPaginationService';
import {
  buildMonthRangeList,
  clearCompletenessCache,
  discoverFiscalYearBounds,
  fetchAllDocsPaginated,
  fetchExpenseCategoryTotals,
  fetchMonthTotalsUnfiltered,
  fetchShopLifetimeKPIs,
  fetchSupplierCreditsInRangeByStatus,
  fetchYearTotalsUnfiltered,
  invalidateRangeCache,
  mergeLedgerCollections,
} from './ledgerQueryService';

const SHOP_ID = 'shop_parity_1';

function setDoc(col: string, id: string, data: Record<string, unknown>) {
  mockState.docs.set(`shops/${SHOP_ID}/${col}/${id}`, { ownerUid: SHOP_ID, ...data });
}

describe('Group 2 Phase 2 accuracy & parity checks', () => {
  beforeEach(() => {
    mockState.docs.clear();
    clearCompletenessCache();
    invalidateRangeCache();
    invalidateStockAdjustmentsCache();
  });

  it('Dashboard lifetimeKPIs overlay matches full-history computeDashboardSummary identically', async () => {
    const salesList: Sale[] = [
      {
        id: 's_2025',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-1',
        saleDate: '2025-05-10',
        saleDateTime: '2025-05-10 10:00',
        paymentMethod: 'Cash',
        totalQuantity: 4,
        totalAmount: 2000,
        totalCost: 1200,
        totalProfit: 800,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 's_legacy_no_status',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-2',
        saleDate: '2026-01-12',
        saleDateTime: '2026-01-12 11:00',
        paymentMethod: 'Online',
        totalQuantity: 3,
        totalAmount: 1500,
        totalCost: 900,
        totalProfit: 600,
        itemCount: 1,
        notes: '',
        status: undefined as unknown as Sale['status'],
      },
      {
        id: 's_cancelled',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-3',
        saleDate: '2026-12-01',
        saleDateTime: '2026-12-01 09:00',
        paymentMethod: 'Cash',
        totalQuantity: 2,
        totalAmount: 900,
        totalCost: 500,
        totalProfit: 400,
        itemCount: 1,
        notes: '',
        status: 'cancelled',
      },
    ];
    const saleItemList: SaleItem[] = [
      {
        id: 'si1',
        ownerUid: SHOP_ID,
        saleId: 's_2025',
        saleDate: '2025-05-10',
        productId: 'p1',
        productName: 'Item A',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 4,
        salePricePerUnit: 500,
        purchasePriceAtSale: 300,
        lineTotal: 2000,
        lineCost: 1200,
        lineProfit: 800,
        status: 'completed',
      },
      {
        id: 'si2',
        ownerUid: SHOP_ID,
        saleId: 's_legacy_no_status',
        saleDate: '2026-01-12',
        productId: 'p1',
        productName: 'Item A',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 3,
        salePricePerUnit: 500,
        purchasePriceAtSale: 300,
        lineTotal: 1500,
        lineCost: 900,
        lineProfit: 600,
        status: undefined as unknown as SaleItem['status'],
      },
      {
        id: 'si3',
        ownerUid: SHOP_ID,
        saleId: 's_cancelled',
        saleDate: '2026-12-01',
        productId: 'p1',
        productName: 'Item A',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 2,
        salePricePerUnit: 450,
        purchasePriceAtSale: 250,
        lineTotal: 900,
        lineCost: 500,
        lineProfit: 400,
        status: 'cancelled',
      },
    ];
    const purchaseList: Purchase[] = [
      {
        id: 'po1',
        ownerUid: SHOP_ID,
        purchaseNumber: 'PO-1',
        purchaseDate: '2025-04-01',
        supplierId: 'sup1',
        supplierName: 'Sup',
        paymentMethod: 'Cash',
        totalAmount: 4000,
        amountPaid: 3000,
        balanceDue: 1000,
        totalQuantity: 10,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 'po_cancelled_due',
        ownerUid: SHOP_ID,
        purchaseNumber: 'PO-2',
        purchaseDate: '2025-04-05',
        supplierId: 'sup1',
        supplierName: 'Sup',
        paymentMethod: 'Cash',
        totalAmount: 1500,
        amountPaid: 0,
        balanceDue: 1500,
        totalQuantity: 5,
        itemCount: 1,
        notes: '',
        status: 'cancelled',
      },
    ];
    const expenseList: Expense[] = [
      {
        id: 'ex1',
        ownerUid: SHOP_ID,
        title: 'Rent',
        categoryId: 'ec1',
        categoryName: 'Rent',
        amount: 450,
        expenseDate: '2025-05-15',
        paymentMethod: 'Cash',
        notes: '',
      },
      {
        id: 'ex2',
        ownerUid: SHOP_ID,
        title: 'Legacy Misc',
        categoryId: 'ec_deleted',
        categoryName: 'Old Category',
        amount: 250,
        expenseDate: '2026-02-01',
        paymentMethod: 'Online',
        notes: '',
      },
    ];

    const adjustmentList: StockAdjustment[] = [
      {
        id: 'adj_2025_dmg',
        ownerUid: SHOP_ID,
        productId: 'p1',
        productName: 'Item A',
        adjustmentType: 'damaged',
        quantity: 1,
        previousStock: 10,
        newStock: 9,
        unitCost: 110,
        totalCost: 110,
        adjustmentDate: '2025-05-20',
        reason: 'Torn box',
        notes: '',
      },
      {
        id: 'adj_2026_exp',
        ownerUid: SHOP_ID,
        productId: 'p1',
        productName: 'Item A',
        adjustmentType: 'expired',
        quantity: 1,
        previousStock: 9,
        newStock: 8,
        unitCost: 90,
        totalCost: 90,
        adjustmentDate: '2026-01-20',
        reason: 'Expired',
        notes: '',
      },
    ];

    for (const s of salesList) setDoc('sales', s.id, s as unknown as Record<string, unknown>);
    for (const si of saleItemList) setDoc('saleItems', si.id, si as unknown as Record<string, unknown>);
    for (const p of purchaseList) setDoc('purchases', p.id, p as unknown as Record<string, unknown>);
    for (const e of expenseList) setDoc('expenses', e.id, e as unknown as Record<string, unknown>);
    for (const a of adjustmentList) setDoc('stockAdjustments', a.id, a as unknown as Record<string, unknown>);

    const products: Product[] = [];
    const fullSummary = computeDashboardSummary(
      products,
      salesList,
      saleItemList,
      purchaseList,
      expenseList,
      null,
      { stockAdjustments: adjustmentList }
    );

    // Hot-window client state only contains cancelled recent doc + excluded cancelled PO
    const kpis = await fetchShopLifetimeKPIs(SHOP_ID, '2026');
    const windowedSummary = {
      ...computeDashboardSummary(products, [], [], [], [], null),
      overallRevenue: kpis.overallRevenue,
      overallCogs: kpis.overallCogs,
      overallGrossProfit: kpis.overallGrossProfit,
      totalExpenses: kpis.totalExpenses,
      totalPurchases: kpis.totalPurchases,
      totalDamagedExpiredMissingCost: kpis.totalDamagedExpiredMissingCost,
      overallNetProfit: kpis.overallNetProfit,
    };

    expect(windowedSummary.overallRevenue).toBe(fullSummary.overallRevenue);
    expect(windowedSummary.overallCogs).toBe(fullSummary.overallCogs);
    expect(windowedSummary.overallGrossProfit).toBe(fullSummary.overallGrossProfit);
    expect(windowedSummary.totalExpenses).toBe(fullSummary.totalExpenses);
    expect(windowedSummary.totalPurchases).toBe(fullSummary.totalPurchases);
    expect(windowedSummary.totalDamagedExpiredMissingCost).toBe(200);
    expect(windowedSummary.overallNetProfit).toBe(fullSummary.overallNetProfit);

    // Analytics yearly comparison parity
    const fullYearly = computeYearlyComparison(
      salesList,
      purchaseList,
      expenseList,
      '2026',
      adjustmentList,
      products
    );
    const yrRows = await fetchYearTotalsUnfiltered(SHOP_ID, ['2025', '2026']);
    const yrMap = new Map(yrRows.map((r) => [r.period, r]));
    const cur = yrMap.get('2026')!;
    const prev = yrMap.get('2025')!;
    expect({
      currentSales: cur.sales,
      previousSales: prev.sales,
      currentProfit: cur.netProfit,
      previousProfit: prev.netProfit,
      currentExpenses: cur.expenses,
      previousExpenses: prev.expenses,
      currentPurchases: cur.purchases,
      previousPurchases: prev.purchases,
      currentUnitsSold: cur.units,
      previousUnitsSold: prev.units,
      revenueGrowthPct: calcGrowthPct(cur.sales, prev.sales),
      profitGrowthPct: calcGrowthPct(cur.netProfit, prev.netProfit),
      expenseGrowthPct: calcGrowthPct(cur.expenses, prev.expenses),
    }).toEqual({
      currentSales: fullYearly.currentSales,
      previousSales: fullYearly.previousSales,
      currentProfit: fullYearly.currentProfit,
      previousProfit: fullYearly.previousProfit,
      currentExpenses: fullYearly.currentExpenses,
      previousExpenses: fullYearly.previousExpenses,
      currentPurchases: fullYearly.currentPurchases,
      previousPurchases: fullYearly.previousPurchases,
      currentUnitsSold: fullYearly.currentUnitsSold,
      previousUnitsSold: fullYearly.previousUnitsSold,
      revenueGrowthPct: fullYearly.revenueGrowthPct,
      profitGrowthPct: fullYearly.profitGrowthPct,
      expenseGrowthPct: fullYearly.expenseGrowthPct,
    });

    // Reports yearly_business & monthly_business server parity vs buildReportData
    const fullYearlyReport = buildReportData('yearly_business', {
      fromDate: '2025-01-01',
      toDate: '2026-12-31',
      settings: null,
      products,
      sales: salesList,
      saleItems: saleItemList,
      purchases: purchaseList,
      expenses: expenseList,
      stockMovements: [],
      stockAdjustments: adjustmentList,
    });
    const bounds = await discoverFiscalYearBounds(SHOP_ID);
    const serverYearRows = await fetchYearTotalsUnfiltered(SHOP_ID, bounds.years);
    const builtServerYearlyRows = serverYearRows
      .filter((b) => b.sales || b.cogs || b.expenses || (b.writeOffs ?? 0) || b.purchases || b.units)
      .map((b) => {
        const gp = roundMoney(b.sales - b.cogs);
        const np = roundMoney(b.netProfit);
        return [b.period, b.units, b.sales, b.cogs, gp, b.expenses, np, b.purchases];
      });
    expect(builtServerYearlyRows).toEqual(fullYearlyReport.rows);

    const fullMonthlyReport = buildReportData('monthly_business', {
      fromDate: '2025-04-01',
      toDate: '2026-02-28',
      settings: null,
      products,
      sales: salesList,
      saleItems: saleItemList,
      purchases: purchaseList,
      expenses: expenseList,
      stockMovements: [],
      stockAdjustments: adjustmentList,
    });
    const months = buildMonthRangeList('2025-04-01', '2026-02-28');
    const serverMonthRows = await fetchMonthTotalsUnfiltered(SHOP_ID, months);
    const builtServerMonthlyRows = serverMonthRows
      .filter((b) => b.sales || b.cogs || b.expenses || (b.writeOffs ?? 0) || b.purchases || b.units)
      .map((b) => {
        const gp = roundMoney(b.sales - b.cogs);
        const np = roundMoney(b.netProfit);
        return [
          formatMonthLabel(b.period),
          b.units,
          b.sales,
          b.cogs,
          gp,
          b.expenses,
          np,
          b.purchases,
        ];
      });
    expect(builtServerMonthlyRows).toEqual(fullMonthlyReport.rows);

    // Expenses orphan category fallback recovers Old Category
    const catAgg = await fetchExpenseCategoryTotals(SHOP_ID, ['ec1'], kpis.totalExpenses);
    expect(catAgg.matched).toBe(false);
    const { items: allExps } = await fetchAllDocsPaginated<Expense>(SHOP_ID, 'expenses', 'expenseDate');
    expect(allExps.reduce((a, b) => a + b.amount, 0)).toBe(700);
  });

  it('excludes cancelled POs from unpaidPurchases merge and keeps co-occurrence strictly on liveSales/liveSaleItems', () => {
    const livePurchases: Purchase[] = [];
    const unpaidPurchases: Purchase[] = [
      {
        id: 'po_open',
        ownerUid: SHOP_ID,
        purchaseNumber: 'PO-10',
        purchaseDate: '2025-01-01',
        supplierId: 'sup1',
        supplierName: 'Sup',
        paymentMethod: 'Cash',
        totalAmount: 1000,
        amountPaid: 200,
        balanceDue: 800,
        totalQuantity: 4,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 'po_cancelled_stale_due',
        ownerUid: SHOP_ID,
        purchaseNumber: 'PO-11',
        purchaseDate: '2025-01-02',
        supplierId: 'sup1',
        supplierName: 'Sup',
        paymentMethod: 'Cash',
        totalAmount: 1000,
        amountPaid: 0,
        balanceDue: 1000,
        totalQuantity: 4,
        itemCount: 1,
        notes: '',
        status: 'cancelled',
      },
    ];
    const openUnpaid = unpaidPurchases.filter((p) => p.status !== 'cancelled');
    const merged = mergeLedgerCollections(livePurchases, openUnpaid);
    expect(merged.map((p) => p.id)).toEqual(['po_open']);

    // Verify ShopDataContext co-occurrence effect uses liveSales/liveSaleItems only (not historicalSales)
    const ctxSource = readFileSync(resolve(process.cwd(), 'src/contexts/ShopDataContext.tsx'), 'utf8');
    const coOccIdx = ctxSource.indexOf('Background precompute / catch-up shared backend co-occurrence');
    const coOccBlock = ctxSource.slice(coOccIdx, coOccIdx + 2400);
    expect(coOccBlock).toContain('liveSaleItems');
    expect(coOccBlock).toContain('liveSales');
    expect(coOccBlock).not.toContain('historicalSales');
    expect(coOccBlock).not.toContain('historicalSaleItems');
  });

  it('fetches exhausted supplier credits in date range without touching active/partial credits', async () => {
    setDoc('supplierCredits', 'sc_avail', { status: 'available', creditDate: '2025-06-01', remainingAmount: 200 });
    setDoc('supplierCredits', 'sc_exh_in', { status: 'exhausted', creditDate: '2025-06-15', remainingAmount: 0 });
    setDoc('supplierCredits', 'sc_exh_out', { status: 'exhausted', creditDate: '2024-01-01', remainingAmount: 0 });

    const res = await fetchSupplierCreditsInRangeByStatus(SHOP_ID, 'exhausted', '2025-01-01', '2025-12-31');
    expect(res.map((c) => c.id)).toEqual(['sc_exh_in']);
  });

  it('treats legacy StockAdjustments lacking historical cost as 0 write-off identically across client and server P&L', async () => {
    const product: Product = {
      id: 'p_legacy',
      ownerUid: SHOP_ID,
      name: 'Legacy Syrup',
      categoryId: 'c1',
      categoryName: 'Cat',
      brandId: 'b1',
      brandName: 'Brand',
      supplierId: 'sup1',
      supplierName: 'Sup',
      originType: 'local',
      storageLocation: 'Rack',
      unit: 'Bottle',
      baseUnit: 'Bottle',
      packagingUnits: [],
      purchasePrice: 500, // Mutable current price must NOT be used for legacy write-off
      salePrice: 650,
      wholesalePrice: 600,
      expiryDate: '',
      profitMarginPct: 23,
      currentStock: 5,
      minStockLevel: 1,
      maxStockLevel: 50,
      isActive: true,
    };
    const salesList: Sale[] = [
      {
        id: 's_leg',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-LEG',
        saleDate: '2026-06-10',
        paymentMethod: 'Cash',
        totalQuantity: 2,
        totalAmount: 1300,
        totalCost: 800,
        totalProfit: 500,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
    ];
    const saleItemList: SaleItem[] = [
      {
        id: 'si_leg',
        ownerUid: SHOP_ID,
        saleId: 's_leg',
        saleDate: '2026-06-10',
        productId: 'p_legacy',
        productName: 'Legacy Syrup',
        categoryId: 'c1',
        categoryName: 'Cat',
        brandId: 'b1',
        brandName: 'Brand',
        quantity: 2,
        salePricePerUnit: 650,
        purchasePriceAtSale: 400,
        lineTotal: 1300,
        lineCost: 800,
        lineProfit: 500,
        status: 'completed',
      },
    ];
    const legacyNoCostAdj: StockAdjustment = {
      id: 'adj_legacy_nocost',
      ownerUid: SHOP_ID,
      productId: 'p_legacy',
      productName: 'Legacy Syrup',
      adjustmentType: 'damaged',
      quantity: 3,
      previousStock: 8,
      newStock: 5,
      adjustmentDate: '2026-06-10',
      reason: 'Legacy damaged without cost',
      notes: '',
    };
    const modernCostAdj: StockAdjustment = {
      id: 'adj_modern_cost',
      ownerUid: SHOP_ID,
      productId: 'p_legacy',
      productName: 'Legacy Syrup',
      adjustmentType: 'expired',
      quantity: 1,
      previousStock: 5,
      newStock: 4,
      totalCost: 120,
      adjustmentDate: '2026-06-11',
      reason: 'Modern expired with FIFO cost',
      notes: '',
    };

    for (const s of salesList) setDoc('sales', s.id, s as unknown as Record<string, unknown>);
    for (const si of saleItemList) setDoc('saleItems', si.id, si as unknown as Record<string, unknown>);
    setDoc('stockAdjustments', legacyNoCostAdj.id, legacyNoCostAdj as unknown as Record<string, unknown>);
    setDoc('stockAdjustments', modernCostAdj.id, modernCostAdj as unknown as Record<string, unknown>);

    const kpis = await fetchShopLifetimeKPIs(SHOP_ID, '2026');
    const yrRows = await fetchYearTotalsUnfiltered(SHOP_ID, ['2026']);
    const moRows = await fetchMonthTotalsUnfiltered(SHOP_ID, ['2026-06']);

    const adjs = [legacyNoCostAdj, modernCostAdj];
    const localDash = computeDashboardSummary([product], salesList, saleItemList, [], [], null, {
      stockAdjustments: adjs,
    });
    const localYearly = computeYearlyComparison(salesList, [], [], '2026', adjs, [product]);
    const localPnl = buildReportData('profit_loss', {
      fromDate: '2026-06-01',
      toDate: '2026-06-30',
      settings: null,
      products: [product],
      sales: salesList,
      saleItems: saleItemList,
      purchases: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: adjs,
    });

    expect(kpis.totalDamagedExpiredMissingCost).toBe(120);
    expect(localDash.totalDamagedExpiredMissingCost).toBe(120);
    expect(kpis.overallNetProfit).toBe(380);
    expect(localDash.overallNetProfit).toBe(380);
    expect(yrRows[0].writeOffs).toBe(120);
    expect(yrRows[0].netProfit).toBe(380);
    expect(localYearly.currentProfit).toBe(380);
    expect(moRows[0].writeOffs).toBe(120);
    expect(moRows[0].netProfit).toBe(380);
    expect(localPnl.rows.find((r) => r[0] === 'Net Profit / (Loss)')?.[1]).toBe('PKR 380');
  });
});
