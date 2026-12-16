// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockState = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  rangeQueryCount: 0,
  getDocsPaths: [] as string[],
  aggregateQueryPaths: [] as string[],
  stockAdjustmentsGate: null as null | { promise: Promise<void> },
  nextError: null as Error | null,
  handleFirestoreErrorCalls: [] as Array<{ op: string; path: string | null }>,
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
  handleFirestoreError: (err: unknown, op: string, path: string | null) => {
    mockState.handleFirestoreErrorCalls.push({ op, path });
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

type MockConstraint =
  | { __type: 'where'; field: string; op: string; value: unknown }
  | { __type: 'orderBy'; field: string; dir: 'asc' | 'desc' }
  | { __type: 'limit'; count: number }
  | { __type: 'startAfter'; snap: { id: string; __docData?: Record<string, unknown> } };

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
  const startAfter = (snap: { id: string; __docData?: Record<string, unknown> }): MockConstraint => ({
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
      // Firestore appends __name__ tie-break automatically matching primary order direction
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
    mockState.getDocsPaths.push(q.path);
    if (q.path.endsWith('/stockAdjustments') && mockState.stockAdjustmentsGate) {
      await mockState.stockAdjustmentsGate.promise;
    }
    if (mockState.nextError) {
      throw mockState.nextError;
    }
    const hasRange = q.constraints.some((c) => c.__type === 'where' && (c.op === '>=' || c.op === '<='));
    if (hasRange) mockState.rangeQueryCount += 1;
    const rows = evaluateQuery(q);
    return {
      empty: rows.length === 0,
      docs: rows.map((r) => ({
        id: r.id,
        __docData: r.data,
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
    mockState.aggregateQueryPaths.push(q.path);
    if (mockState.nextError) {
      throw mockState.nextError;
    }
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

import {
  fetchAllStockAdjustmentsForExport,
  invalidateStockAdjustmentsCache,
} from './historyPaginationService';
import {
  clearCompletenessCache,
  discoverFiscalYearBounds,
  fetchAllDocsPaginated,
  fetchDateRangeCollection,
  fetchExpenseCategoryTotals,
  fetchMonthTotalsUnfiltered,
  fetchPaginatedCollectionPage,
  fetchShopLifetimeKPIs,
  fetchStaffAllTimeStats,
  fetchUndatedLedgerDocs,
  fetchYearTotalsUnfiltered,
  getHotWindowCutoffIso,
  invalidateRangeCache,
  verifyCollectionDateCompleteness,
} from './ledgerQueryService';

const SHOP_ID = 'shop_g2_1';

function setDoc(col: string, id: string, data: Record<string, unknown>) {
  mockState.docs.set(`shops/${SHOP_ID}/${col}/${id}`, { ownerUid: SHOP_ID, ...data });
}

describe('Group 2 Phase 1 ledgerQueryService & composite indexes', () => {
  beforeEach(() => {
    mockState.docs.clear();
    mockState.rangeQueryCount = 0;
    mockState.getDocsPaths = [];
    mockState.aggregateQueryPaths = [];
    mockState.stockAdjustmentsGate = null;
    mockState.nextError = null;
    mockState.handleFirestoreErrorCalls = [];
    clearCompletenessCache();
    invalidateRangeCache();
    invalidateStockAdjustmentsCache();
  });

  it('defines all 18 Group 2 composite indexes in firestore.indexes.json', () => {
    const raw = readFileSync(resolve(process.cwd(), 'firestore.indexes.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      indexes: Array<{
        collectionGroup: string;
        fields: Array<{ fieldPath: string; order: string }>;
      }>;
    };

    const hasIndex = (
      col: string,
      expected: Array<{ fieldPath: string; order: 'ASCENDING' | 'DESCENDING' }>
    ) =>
      parsed.indexes.some(
        (idx) =>
          idx.collectionGroup === col &&
          idx.fields.length === expected.length &&
          idx.fields.every(
            (f, i) => f.fieldPath === expected[i].fieldPath && f.order === expected[i].order
          )
      );

    expect(hasIndex('sales', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'saleDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('sales', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'saleDate', order: 'ASCENDING' }])).toBe(true);
    expect(hasIndex('sales', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'saleDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('sales', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'staffId', order: 'ASCENDING' }, { fieldPath: 'status', order: 'ASCENDING' }])).toBe(true);
    expect(hasIndex('sales', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'staffId', order: 'ASCENDING' }, { fieldPath: 'paymentMethod', order: 'ASCENDING' }, { fieldPath: 'status', order: 'ASCENDING' }])).toBe(true);
    expect(hasIndex('saleItems', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'saleDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('saleItems', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'saleDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('purchases', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'purchaseDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('purchases', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'purchaseDate', order: 'ASCENDING' }])).toBe(true);
    expect(hasIndex('purchases', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'status', order: 'ASCENDING' }, { fieldPath: 'purchaseDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('purchases', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'balanceDue', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('purchaseItems', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'purchaseDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('expenses', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'expenseDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('expenses', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'expenseDate', order: 'ASCENDING' }])).toBe(true);
    expect(hasIndex('expenses', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'categoryId', order: 'ASCENDING' }])).toBe(true);
    expect(hasIndex('stockMovements', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'movementDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('stockMovements', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'productId', order: 'ASCENDING' }, { fieldPath: 'movementDate', order: 'DESCENDING' }])).toBe(true);
    expect(hasIndex('storefrontCatalog', [{ fieldPath: 'ownerUid', order: 'ASCENDING' }, { fieldPath: 'isActive', order: 'ASCENDING' }, { fieldPath: 'name', order: 'ASCENDING' }])).toBe(true);
  });

  it('computes hot 90-day cutoff inclusively in YYYY-MM-DD', () => {
    expect(getHotWindowCutoffIso(90, '2026-12-05')).toBe('2026-09-07');
  });

  it('Total-minus-Cancelled preserves legacy docs missing status while excluding cancelled docs and keeps exact COGS/Profit fields', async () => {
    // Active sale with explicit status: completed
    setDoc('sales', 's1', {
      saleDate: '2025-02-10',
      status: 'completed',
      staffId: 'staff_1',
      paymentMethod: 'Cash',
      totalAmount: 1000,
      totalCost: 600,
      totalProfit: 400,
      totalQuantity: 5,
    });
    // Legacy active sale WITHOUT status field (undefined) — intentionally different totalCost vs item lineCost to test source-field preservation!
    setDoc('sales', 's2', {
      saleDate: '2026-06-15',
      staffId: 'staff_1',
      paymentMethod: 'Online',
      totalAmount: 500,
      totalCost: 300,
      totalProfit: 200,
      totalQuantity: 2,
    });
    // Cancelled sale — must be excluded
    setDoc('sales', 's3', {
      saleDate: '2026-06-20',
      status: 'cancelled',
      staffId: 'staff_1',
      paymentMethod: 'Cash',
      totalAmount: 999,
      totalCost: 500,
      totalProfit: 499,
      totalQuantity: 9,
    });

    // SaleItems: lineCost sums to 915 (whereas sales.totalCost summed to 900)
    setDoc('saleItems', 'si1', { saleId: 's1', saleDate: '2025-02-10', status: 'completed', lineCost: 610 });
    setDoc('saleItems', 'si2', { saleId: 's2', saleDate: '2026-06-15', lineCost: 305 }); // undefined status
    setDoc('saleItems', 'si3', { saleId: 's3', saleDate: '2026-06-20', status: 'cancelled', lineCost: 500 });

    // Purchases & expenses
    setDoc('purchases', 'p1', { purchaseDate: '2026-03-01', totalAmount: 800 });
    setDoc('purchases', 'p2', { purchaseDate: '2026-03-02', status: 'cancelled', totalAmount: 300 });
    setDoc('expenses', 'e1', { expenseDate: '2026-04-01', categoryId: 'c1', amount: 150 });

    const kpis = await fetchShopLifetimeKPIs(SHOP_ID, '2026');
    expect(kpis.overallRevenue).toBe(1500);
    expect(kpis.overallCogs).toBe(915); // Strictly uses saleItems.lineCost, NOT sales.totalCost!
    expect(kpis.overallGrossProfit).toBe(585);
    expect(kpis.totalExpenses).toBe(150);
    expect(kpis.overallNetProfit).toBe(435);
    expect(kpis.totalPurchases).toBe(800);
    expect(kpis.yearlySales).toBe(500);
    expect(kpis.yearlyPurchases).toBe(800);
    expect(kpis.yearlyExpenses).toBe(150);
    expect(kpis.totalSalesCount).toBe(2);

    // Fiscal year totals must strictly use sales.totalCost
    const bounds = await discoverFiscalYearBounds(SHOP_ID);
    expect(bounds.years).toEqual(['2025', '2026']);
    const yrTotals = await fetchYearTotalsUnfiltered(SHOP_ID, bounds.years);
    expect(yrTotals[0]).toMatchObject({ period: '2025', sales: 1000, cogs: 600, units: 5 });
    expect(yrTotals[1]).toMatchObject({ period: '2026', sales: 500, cogs: 300, expenses: 150, purchases: 800, units: 2 });

    // Staff stats use sales.totalProfit
    const staffStats = await fetchStaffAllTimeStats(SHOP_ID, ['staff_1']);
    expect(staffStats.staff_1).toEqual({
      staffId: 'staff_1',
      totalOrders: 2,
      allTimeRevenue: 1500,
      allTimeProfit: 600,
      cashTotal: 1000,
      onlineTotal: 500,
    });
  });

  it('detects missing-date legacy documents via verifyCollectionDateCompleteness and recovers them cleanly', async () => {
    setDoc('sales', 's_valid', { saleDate: '2026-12-01', totalAmount: 100 });
    setDoc('sales', 's_missing_date', { totalAmount: 250 }); // missing saleDate!

    const status = await verifyCollectionDateCompleteness(SHOP_ID);
    expect(status.allComplete).toBe(false);
    expect(status.collections.sales).toEqual({ allCount: 2, datedCount: 1, missingCount: 1 });

    const undated = await fetchUndatedLedgerDocs<{ id: string; totalAmount: number }>(SHOP_ID, 'sales');
    expect(undated.map((d) => d.id)).toEqual(['s_missing_date']);
  });

  it('flags expense category mismatch when orphaned categories exist', async () => {
    setDoc('expenses', 'e1', { expenseDate: '2026-11-01', categoryId: 'cat_active', amount: 200 });
    setDoc('expenses', 'e2', { expenseDate: '2025-10-01', categoryId: 'cat_deleted', amount: 75 });

    const resOk = await fetchExpenseCategoryTotals(SHOP_ID, ['cat_active', 'cat_deleted'], 275);
    expect(resOk.matched).toBe(true);

    const resOrphan = await fetchExpenseCategoryTotals(SHOP_ID, ['cat_active'], 275);
    expect(resOrphan.matched).toBe(false);
    expect(resOrphan.summedCategoryExpenses).toBe(200);
  });

  it('paginates >1,200 docs with 30+ same-day rows using QueryDocumentSnapshot without drops or duplicates, and caches bounded ranges', async () => {
    for (let i = 0; i < 1205; i += 1) {
      const id = `sale_${String(i).padStart(4, '0')}`;
      const saleDate = i < 45 ? '2026-10-15' : i < 600 ? '2026-10-10' : '2026-08-05';
      setDoc('sales', id, { saleDate, totalAmount: 10 });
    }

    // 1. Export pagination (500 per page) verified against server count
    const exported = await fetchAllDocsPaginated<{ id: string }>(SHOP_ID, 'sales', 'saleDate', {
      pageSize: 500,
    });
    expect(exported.items).toHaveLength(1205);
    expect(exported.expectedCount).toBe(1205);
    expect(exported.countMatched).toBe(true);
    expect(new Set(exported.items.map((x) => x.id)).size).toBe(1205);

    // 2. Cursor pagination 50-per-page across same-day boundary (first 45 rows share 2026-10-15)
    const p1 = await fetchPaginatedCollectionPage<{ id: string; saleDate: string }>(
      SHOP_ID,
      'sales',
      'saleDate',
      { pageSize: 30 }
    );
    expect(p1.items).toHaveLength(30);
    expect(p1.hasMore).toBe(true);
    const p2 = await fetchPaginatedCollectionPage<{ id: string; saleDate: string }>(
      SHOP_ID,
      'sales',
      'saleDate',
      { pageSize: 30, afterDoc: p1.lastDoc }
    );
    expect(p2.items).toHaveLength(30);
    const combinedIds = new Set([...p1.items, ...p2.items].map((r) => r.id));
    expect(combinedIds.size).toBe(60);

    // 3. Range cache hits memory when requested interval is covered by a wider cached slice
    const sliceWide = await fetchDateRangeCollection<{ id: string }>(
      SHOP_ID,
      'sales',
      'saleDate',
      '2026-08-01',
      '2026-10-31'
    );
    expect(sliceWide).toHaveLength(1205);
    const callsAfterWide = mockState.rangeQueryCount;

    const sliceNarrow = await fetchDateRangeCollection<{ id: string }>(
      SHOP_ID,
      'sales',
      'saleDate',
      '2026-10-01',
      '2026-10-20'
    );
    expect(sliceNarrow).toHaveLength(600);
    expect(mockState.rangeQueryCount).toBe(callsAfterWide);
  });

  it('skips handleFirestoreError on transient Connection failed errors while preserving it on permission-denied', async () => {
    mockState.nextError = Object.assign(new Error('Connection failed.'), {
      code: 'unavailable',
    });

    await expect(fetchShopLifetimeKPIs(SHOP_ID, '2026')).rejects.toThrow('Connection failed.');
    await expect(
      fetchDateRangeCollection<{ id: string }>(SHOP_ID, 'sales', 'saleDate', '2026-01-01', '2026-01-31')
    ).rejects.toThrow('Connection failed.');
    expect(mockState.handleFirestoreErrorCalls).toHaveLength(0);

    mockState.nextError = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied',
    });
    await expect(fetchShopLifetimeKPIs(SHOP_ID, '2026')).rejects.toThrow(
      'Missing or insufficient permissions.'
    );
    expect(mockState.handleFirestoreErrorCalls.length).toBeGreaterThan(0);
  });

  it('deduplicates concurrent full stockAdjustments reads, serves from cache, and blocks stale mid-flight writes after invalidation', async () => {
    setDoc('sales', 's1', { saleDate: '2026-06-10', status: 'completed', totalAmount: 1000, totalCost: 600, totalQuantity: 2 });
    setDoc('saleItems', 'si1', { saleId: 's1', saleDate: '2026-06-10', status: 'completed', lineCost: 600 });
    setDoc('stockAdjustments', 'adj1', {
      adjustmentType: 'damaged',
      adjustmentDate: '2026-06-11',
      quantity: 1,
      totalCost: 100,
      createdAt: '2026-06-11T10:00:00Z',
    });

    const countAdjQueries = () =>
      mockState.getDocsPaths.filter((p) => p === `shops/${SHOP_ID}/stockAdjustments`).length;

    // Concurrent calls across KPI, Year, Month, and Export paths execute only 1 stockAdjustments scan
    const [kpis, yearTotals, monthTotals, directExport] = await Promise.all([
      fetchShopLifetimeKPIs(SHOP_ID, '2026'),
      fetchYearTotalsUnfiltered(SHOP_ID, ['2026']),
      fetchMonthTotalsUnfiltered(SHOP_ID, ['2026-06']),
      fetchAllStockAdjustmentsForExport(SHOP_ID),
    ]);

    expect(countAdjQueries()).toBe(1);
    expect(kpis.totalDamagedExpiredMissingCost).toBe(100);
    expect(yearTotals[0].writeOffs).toBe(100);
    expect(monthTotals[0].writeOffs).toBe(100);
    expect(directExport).toHaveLength(1);

    // Subsequent call returns cached list with 0 additional Firestore scans
    const cachedAgain = await fetchAllStockAdjustmentsForExport(SHOP_ID);
    expect(cachedAgain).toHaveLength(1);
    expect(countAdjQueries()).toBe(1);

    // Invalidation mid-flight prevents stale pre-invalidation snapshot from poisoning cache
    invalidateStockAdjustmentsCache(SHOP_ID);
    let releaseFirst!: () => void;
    mockState.stockAdjustmentsGate = {
      promise: new Promise<void>((res) => {
        releaseFirst = res;
      }),
    };
    const inFlightStale = fetchAllStockAdjustmentsForExport(SHOP_ID);
    await Promise.resolve();

    // New adjustment written and cache invalidated while first read is still paused
    setDoc('stockAdjustments', 'adj2', {
      adjustmentType: 'expired',
      adjustmentDate: '2026-06-12',
      quantity: 1,
      totalCost: 50,
      createdAt: '2026-06-12T10:00:00Z',
    });
    invalidateStockAdjustmentsCache(SHOP_ID);
    mockState.stockAdjustmentsGate = null;
    releaseFirst();

    await inFlightStale;
    const freshAfterInvalidation = await fetchAllStockAdjustmentsForExport(SHOP_ID);
    expect(freshAfterInvalidation).toHaveLength(2);
    expect(countAdjQueries()).toBe(3);
  });

  it('starts per-year aggregate queries in parallel with stockAdjustments scan in fetchYearTotalsUnfiltered', async () => {
    setDoc('sales', 's_2025', { saleDate: '2025-05-01', status: 'completed', totalAmount: 500, totalCost: 300, totalQuantity: 2 });
    setDoc('sales', 's_2026', { saleDate: '2026-05-01', status: 'completed', totalAmount: 800, totalCost: 400, totalQuantity: 4 });
    setDoc('expenses', 'e_2025', { expenseDate: '2025-05-02', amount: 50 });
    setDoc('stockAdjustments', 'adj_2025', {
      adjustmentType: 'missing',
      adjustmentDate: '2025-05-03',
      quantity: 1,
      totalCost: 25,
      createdAt: '2025-05-03T10:00:00Z',
    });

    let releaseAdj!: () => void;
    mockState.stockAdjustmentsGate = {
      promise: new Promise<void>((res) => {
        releaseAdj = res;
      }),
    };

    const yearPromise = fetchYearTotalsUnfiltered(SHOP_ID, ['2025', '2026']);
    await Promise.resolve();
    await Promise.resolve();

    // While stockAdjustments scan is still blocked, year aggregate queries have already fired concurrently
    expect(mockState.aggregateQueryPaths.some((p) => p.endsWith('/sales'))).toBe(true);
    expect(mockState.aggregateQueryPaths.some((p) => p.endsWith('/expenses'))).toBe(true);
    expect(mockState.aggregateQueryPaths.some((p) => p.endsWith('/purchases'))).toBe(true);

    mockState.stockAdjustmentsGate = null;
    releaseAdj();
    const rows = await yearPromise;
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ period: '2025', writeOffs: 25, netProfit: 125 });
    expect(rows[1]).toMatchObject({ period: '2026', writeOffs: 0, netProfit: 400 });
  });

  it('scopes invalidateRangeCache to overlapping dates and preserves older cached slices when hot-window invalidation runs', async () => {
    setDoc('sales', 's_2024', { saleDate: '2024-01-15', totalAmount: 100 });
    setDoc('sales', 's_2025', { saleDate: '2025-05-10', totalAmount: 200 });
    setDoc('sales', 's_hot', { saleDate: '2026-12-01', totalAmount: 300 });

    await fetchDateRangeCollection(SHOP_ID, 'sales', 'saleDate', '2024-01-01', '2024-01-31');
    await fetchDateRangeCollection(SHOP_ID, 'sales', 'saleDate', '2025-05-01', '2025-05-31');
    await fetchDateRangeCollection(SHOP_ID, 'sales', 'saleDate', '2026-10-01', '2026-12-16');
    const readsAfterWarm = mockState.rangeQueryCount;

    // Hot-window invalidation (>= 2026-09-18) must only drop 2026-10-01..2026-12-16
    invalidateRangeCache(SHOP_ID, 'sales', { fromDate: '2026-09-18' });

    const cached2024 = await fetchDateRangeCollection(
      SHOP_ID,
      'sales',
      'saleDate',
      '2024-01-01',
      '2024-01-31'
    );
    const cached2025 = await fetchDateRangeCollection(
      SHOP_ID,
      'sales',
      'saleDate',
      '2025-05-01',
      '2025-05-31'
    );
    expect(cached2024).toHaveLength(1);
    expect(cached2025).toHaveLength(1);
    expect(mockState.rangeQueryCount).toBe(readsAfterWarm);

    // Date-scoped invalidation on 2025-05-10 drops 2025-05-01..2025-05-31 while keeping 2024 cached
    invalidateRangeCache(SHOP_ID, 'sales', { fromDate: '2025-05-10', toDate: '2025-05-10' });
    await fetchDateRangeCollection(SHOP_ID, 'sales', 'saleDate', '2024-01-01', '2024-01-31');
    expect(mockState.rangeQueryCount).toBe(readsAfterWarm);
    await fetchDateRangeCollection(SHOP_ID, 'sales', 'saleDate', '2025-05-01', '2025-05-31');
    expect(mockState.rangeQueryCount).toBe(readsAfterWarm + 1);
  });

  it('deduplicates and session-caches verifyCollectionDateCompleteness and fetchUndatedLedgerDocs until cleared', async () => {
    setDoc('sales', 's_valid', { saleDate: '2026-12-01', totalAmount: 100 });
    setDoc('sales', 's_missing', { totalAmount: 250 });

    const countAgg = () => mockState.aggregateQueryPaths.length;
    const countSalesGetDocs = () =>
      mockState.getDocsPaths.filter((p) => p === `shops/${SHOP_ID}/sales`).length;

    const [st1, st2] = await Promise.all([
      verifyCollectionDateCompleteness(SHOP_ID),
      verifyCollectionDateCompleteness(SHOP_ID),
    ]);
    expect(st1).toEqual(st2);
    const aggsAfterFirst = countAgg();

    await verifyCollectionDateCompleteness(SHOP_ID);
    expect(countAgg()).toBe(aggsAfterFirst);

    const [u1, u2] = await Promise.all([
      fetchUndatedLedgerDocs<{ id: string }>(SHOP_ID, 'sales'),
      fetchUndatedLedgerDocs<{ id: string }>(SHOP_ID, 'sales'),
    ]);
    expect(u1.map((d) => d.id)).toEqual(['s_missing']);
    expect(u2).toEqual(u1);
    expect(countSalesGetDocs()).toBe(1);

    // Repeat call hits session cache with zero extra scans
    const u3 = await fetchUndatedLedgerDocs<{ id: string }>(SHOP_ID, 'sales');
    expect(u3).toEqual(u1);
    expect(countSalesGetDocs()).toBe(1);

    // Explicit clear allows fresh scan
    clearCompletenessCache(SHOP_ID);
    await fetchUndatedLedgerDocs<{ id: string }>(SHOP_ID, 'sales');
    expect(countSalesGetDocs()).toBe(2);
  });

  it('skips stockAdjustments Firestore scan in fetchShopLifetimeKPIs when complete adjustments are provided', async () => {
    setDoc('sales', 's1', { saleDate: '2026-06-10', status: 'completed', totalAmount: 500, totalCost: 300 });
    setDoc('stockAdjustments', 'adj1', {
      adjustmentType: 'damaged',
      adjustmentDate: '2026-06-11',
      quantity: 1,
      totalCost: 40,
      createdAt: '2026-06-11T10:00:00Z',
    });

    const kpis = await fetchShopLifetimeKPIs(SHOP_ID, '2026', {
      stockAdjustments: [
        {
          id: 'adj1',
          ownerUid: SHOP_ID,
          productId: 'p1',
          productName: 'Item',
          adjustmentType: 'damaged',
          quantity: 1,
          previousStock: 10,
          newStock: 9,
          totalCost: 40,
          adjustmentDate: '2026-06-11',
          reason: 'Damaged',
          notes: '',
        },
      ],
    });
    expect(kpis.totalDamagedExpiredMissingCost).toBe(40);
    expect(mockState.getDocsPaths.filter((p) => p === `shops/${SHOP_ID}/stockAdjustments`)).toHaveLength(0);
  });
});
