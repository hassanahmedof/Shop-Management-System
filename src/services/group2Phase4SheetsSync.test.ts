import type { Timestamp } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/firebase', () => ({
  db: { __mockDb: true },
  auth: { __mockAuth: true },
  googleProvider: {},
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
  SHEET_TAB_MAP,
  type SheetCellValue,
  type SheetSyncPayload,
} from '../../shared/googleSheetsSchema';
import { computeSheetsRetryDelayMs, syncSpreadsheetTabs } from '../../server/googleSheetsService';
import {
  chunkFullSheetSyncPayload,
  computeSignaturesIncremental,
  detectHotWindowDelta,
  filterSnapshotForHotSignatures,
  getDirtyTabsFromSigDiff,
} from '../contexts/GoogleSheetsSyncContext';
import {
  __resetSheetsQueueMemoryForTest,
  collectPendingDeltaMetadata,
  enqueueSheetsBackgroundTask,
} from './backgroundTaskQueue';
import {
  buildDeltaDailySummaryRows,
  buildDeltaMonthlySummaryRows,
  buildDeltaStaffPerformanceRows,
  mapDailySummaryRows,
  mapExpensesRows,
  mapMonthlySummaryRows,
  mapStaffPerformanceRows,
  type ShopSnapshotData,
} from './googleSheetsMapper';
import { roundMoney } from '../utils/formatters';
import { calcGrowthPct } from '../utils/analytics';
import type { Expense, Product, Purchase, Sale, StaffMember, StockMovement } from '../types/shop';

const mockTs = (iso: string): Timestamp =>
  ({
    seconds: Math.floor(new Date(iso).getTime() / 1000),
    nanoseconds: 0,
    toDate: () => new Date(iso),
    toMillis: () => new Date(iso).getTime(),
  }) as unknown as Timestamp;

function makeProduct(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod_1',
    ownerUid: 'shop_1',
    name: 'Soap Bar',
    categoryId: 'cat_1',
    categoryName: 'Personal Care',
    brandId: 'brand_1',
    brandName: 'CareBrand',
    purchasePrice: 50,
    salePrice: 80,
    wholesalePrice: 70,
    currentStock: 20,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'pcs',
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    expiryDate: '',
    profitMarginPct: 37.5,
    isActive: true,
    createdAt: mockTs('2026-01-01T08:00:00+05:00'),
    updatedAt: mockTs('2026-04-01T08:00:00+05:00'),
    ...overrides,
  };
}

function makeSale(overrides: Partial<Sale> = {}): Sale {
  return {
    id: 'sale_1',
    ownerUid: 'shop_1',
    saleNumber: 'SAL-1',
    saleDate: '2026-04-01',
    saleDateTime: '01-04-2026 10:00',
    staffId: 'st_1',
    staffName: 'Ali',
    recordedByRole: 'staff',
    totalAmount: 160,
    totalCost: 100,
    totalProfit: 60,
    totalQuantity: 2,
    itemCount: 1,
    paymentMethod: 'Cash',
    notes: '',
    status: 'completed',
    createdAt: mockTs('2026-04-01T10:00:00+05:00'),
    updatedAt: mockTs('2026-04-01T10:00:00+05:00'),
    ...overrides,
  };
}

function makePurchase(overrides: Partial<Purchase> = {}): Purchase {
  return {
    id: 'pur_1',
    ownerUid: 'shop_1',
    purchaseNumber: 'PUR-1',
    purchaseDate: '2026-03-15',
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    totalAmount: 500,
    amountPaid: 500,
    balanceDue: 0,
    totalQuantity: 10,
    itemCount: 1,
    paymentMethod: 'Cash',
    notes: '',
    status: 'completed',
    createdAt: mockTs('2026-03-15T10:00:00+05:00'),
    updatedAt: mockTs('2026-03-15T10:00:00+05:00'),
    ...overrides,
  };
}

function makeExpense(overrides: Partial<Expense> = {}): Expense {
  return {
    id: 'exp_1',
    ownerUid: 'shop_1',
    title: 'Shop Electricity',
    categoryId: 'ecat_1',
    categoryName: 'Utilities',
    amount: 40,
    expenseDate: '2026-04-01',
    paymentMethod: 'Cash',
    notes: 'Monthly bill',
    createdAt: mockTs('2026-04-01T12:00:00+05:00'),
    updatedAt: mockTs('2026-04-01T12:00:00+05:00'),
    ...overrides,
  };
}

function makeMovement(overrides: Partial<StockMovement> = {}): StockMovement {
  return {
    id: 'mov_1',
    ownerUid: 'shop_1',
    productId: 'prod_1',
    productName: 'Soap Bar',
    movementType: 'sale',
    quantityChange: -2,
    previousStock: 22,
    newStock: 20,
    referenceId: 'sale_1',
    notes: 'Sale #SAL-1',
    movementDate: '2026-04-01',
    createdAt: mockTs('2026-04-01T10:00:00+05:00'),
    ...overrides,
  };
}

function makeEmptySnapshot(overrides: Partial<ShopSnapshotData> = {}): ShopSnapshotData {
  return {
    products: [],
    sales: [],
    saleItems: [],
    purchases: [],
    purchaseItems: [],
    expenses: [],
    stockMovements: [],
    stockAdjustments: [],
    suppliers: [],
    categories: [],
    brands: [],
    staffMembers: [],
    ...overrides,
  };
}

describe('Group 2 Phase 4: Google Sheets delta & chunked sync', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    __resetSheetsQueueMemoryForTest();
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.clear();
    }
  });

  describe('Mapper schemas & delta summary parity', () => {
    it('emits Status column on Expenses rows matching schema headers', () => {
      const rows = mapExpensesRows([makeExpense()]);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toHaveLength(SHEET_TAB_MAP['Expenses'].headers.length);
      expect(rows[0][SHEET_TAB_MAP['Expenses'].deletedStatusColumnIndex!]).toBe('Active');
    });

    it('buildDeltaDailySummaryRows matches mapDailySummaryRows identically including backward stock walk', () => {
      const products = [
        makeProduct({ id: 'p1', purchasePrice: 50, currentStock: 18 }), // 900 total closing stock
      ];
      const sales = [
        makeSale({ id: 's1', saleDate: '2026-03-10', totalAmount: 300, totalCost: 150, totalQuantity: 3 }),
        makeSale({ id: 's2', saleDate: '2026-03-20', totalAmount: 240, totalCost: 100, totalQuantity: 2, paymentMethod: 'Online' }),
        makeSale({ id: 's3', saleDate: '2026-04-05', totalAmount: 160, totalCost: 100, totalQuantity: 2 }),
      ];
      const purchases = [
        makePurchase({ id: 'pur1', purchaseDate: '2026-03-10', totalAmount: 500 }),
      ];
      const expenses = [
        makeExpense({ id: 'e1', expenseDate: '2026-03-20', amount: 30 }),
      ];
      const stockMovements = [
        makeMovement({ id: 'm1', productId: 'p1', movementDate: '2026-03-10', quantityChange: +7 }), // +350
        makeMovement({ id: 'm2', productId: 'p1', movementDate: '2026-03-20', quantityChange: -2 }), // -100
        makeMovement({ id: 'm3', productId: 'p1', movementDate: '2026-04-05', quantityChange: -2 }), // -100
      ];

      const fullData = makeEmptySnapshot({
        products,
        sales,
        purchases,
        expenses,
        stockMovements,
      });

      const fullRows = mapDailySummaryRows(fullData);
      const deltaRows = buildDeltaDailySummaryRows({
        products,
        sales,
        purchases,
        expenses,
        stockMovements,
        targetDates: ['2026-03-20', '2026-04-05'],
      });

      const fullRowMar20 = fullRows.find((r) => r[0] === '20-03-2026');
      const fullRowApr05 = fullRows.find((r) => r[0] === '05-04-2026');
      expect(deltaRows).toEqual([fullRowMar20, fullRowApr05]);
    });

    it('buildDeltaMonthlySummaryRows matches mapMonthlySummaryRows including growth percentages', () => {
      const sales = [
        makeSale({ id: 's1', saleDate: '2026-02-10', totalAmount: 1000, totalCost: 600, totalQuantity: 5 }),
        makeSale({ id: 's2', saleDate: '2026-03-10', totalAmount: 1500, totalCost: 900, totalQuantity: 8 }),
      ];
      const purchases = [
        makePurchase({ id: 'p1', purchaseDate: '2026-02-05', totalAmount: 700 }),
        makePurchase({ id: 'p2', purchaseDate: '2026-03-05', totalAmount: 800 }),
      ];
      const expenses = [
        makeExpense({ id: 'e1', expenseDate: '2026-02-20', amount: 100 }),
        makeExpense({ id: 'e2', expenseDate: '2026-03-20', amount: 150 }),
      ];

      const fullRows = mapMonthlySummaryRows(makeEmptySnapshot({ sales, purchases, expenses }));
      const totalsByMonth = new Map([
        [
          '2026-02',
          {
            sales: 1000,
            purchases: 700,
            expenses: 100,
            grossProfit: 400,
            netProfit: 300,
            units: 5,
          },
        ],
        [
          '2026-03',
          {
            sales: 1500,
            purchases: 800,
            expenses: 150,
            grossProfit: 600,
            netProfit: 450,
            units: 8,
          },
        ],
      ]);

      const deltaRows = buildDeltaMonthlySummaryRows({
        targetMonthKeys: ['2026-03'],
        totalsByMonth,
      });

      expect(deltaRows).toHaveLength(1);
      expect(deltaRows[0]).toEqual(fullRows[1]);
      expect(deltaRows[0][7]).toBe(roundMoney(calcGrowthPct(1500, 1000)!));
    });

    it('buildDeltaStaffPerformanceRows zeroes a row when its last sale on that date is cancelled', () => {
      const staffMembers: StaffMember[] = [
        {
          id: 'st_1',
          name: 'Ali',
          username: 'ali',
          role: 'staff',
          isActive: true,
          permissions: { canAddSales: true },
          createdAt: mockTs('2026-01-01T00:00:00Z'),
        } as StaffMember,
      ];
      const activeSale = makeSale({ id: 's1', saleDate: '2026-04-01', staffId: 'st_1', staffName: 'Ali', status: 'completed' });
      const cancelledSale = makeSale({ id: 's2', saleDate: '2026-04-02', staffId: 'st_1', staffName: 'Ali', status: 'cancelled' });

      const fullRows = mapStaffPerformanceRows(
        makeEmptySnapshot({ sales: [activeSale, cancelledSale], staffMembers })
      );
      expect(fullRows).toHaveLength(1); // mapStaffPerformanceRows excludes fully-cancelled day

      const deltaRows = buildDeltaStaffPerformanceRows({
        sales: [activeSale, cancelledSale],
        staffMembers,
        targetDates: ['2026-04-01', '2026-04-02'],
      });
      expect(deltaRows).toEqual([
        fullRows[0],
        ['st_1', 'Ali', '02-04-2026', 0, 0, 0, 0, 0],
      ]);
    });
  });

  describe('Hot-window signature filtering & chunk builder', () => {
    it('ignores historical lazy-loaded pages (< hotWindowCutoffIso) and detects zero dirty tabs', () => {
      const cutoff = '2026-01-05';
      const initial = makeEmptySnapshot({
        sales: [makeSale({ id: 'hot_1', saleDate: '2026-04-01' })],
      });
      const afterLoadOlder = makeEmptySnapshot({
        sales: [
          makeSale({ id: 'hot_1', saleDate: '2026-04-01' }),
          makeSale({ id: 'old_1', saleDate: '2024-06-15' }),
          makeSale({ id: 'old_2', saleDate: '2025-11-20' }),
        ],
        expenses: [makeExpense({ id: 'exp_old', expenseDate: '2025-01-10' })],
      });

      const hot1 = filterSnapshotForHotSignatures(initial, cutoff);
      const hot2 = filterSnapshotForHotSignatures(afterLoadOlder, cutoff);
      const sig1 = computeSignaturesIncremental(hot1, null, null);
      const sig2 = computeSignaturesIncremental(hot2, hot1, sig1);
      expect(getDirtyTabsFromSigDiff(sig1, sig2)).toEqual([]);
    });

    it('detectHotWindowDelta extracts changed entity IDs, old+new dates, and deletes inside window', () => {
      const cutoff = '2026-01-05';
      const prev = filterSnapshotForHotSignatures(
        makeEmptySnapshot({
          expenses: [
            makeExpense({ id: 'e1', expenseDate: '2026-03-01', amount: 100 }),
            makeExpense({ id: 'e2', expenseDate: '2026-03-02', amount: 200 }),
          ],
          products: [makeProduct({ id: 'p_del' })],
        }),
        cutoff
      );
      const next = filterSnapshotForHotSignatures(
        makeEmptySnapshot({
          expenses: [makeExpense({ id: 'e1', expenseDate: '2026-03-05', amount: 150 })],
          products: [],
        }),
        cutoff
      );

      const delta = detectHotWindowDelta(prev, next, cutoff);
      expect(delta.entityIdsByType.expense).toEqual(['e1']);
      expect(delta.affectedDates).toEqual(['2026-03-01', '2026-03-02', '2026-03-05']);
      expect(delta.deletedIds['Expenses']).toEqual(['e2']);
      expect(delta.deletedIds['Products']).toEqual(['p_del']);
      expect(delta.deletedIds['Inventory']).toEqual(['p_del']);
    });

    it('chunkFullSheetSyncPayload splits oversized payload into <= maxRows chunks and preserves partialTabs flags', () => {
      const salesRows: SheetCellValue[][] = Array.from({ length: 1200 }, (_, i) => [
        `sale_${i}`,
        '01-04-2026',
        'Owner',
        100,
        'Cash',
        1,
        '',
        'Completed',
        '01-04-2026 10:00',
        '',
      ]);
      const payload: SheetSyncPayload = {
        Sales: salesRows,
        'Categories & Brands': [],
        'Daily Summary': [['01-04-2026', 100, 100, 0, 0, 0, 50, 50, 1, 500]],
      };

      const chunks = chunkFullSheetSyncPayload(payload, 500);
      expect(chunks).toHaveLength(3);
      expect(chunks[0].sheets['Sales']?.length).toBe(500);
      expect(chunks[0].partialTabs).toContain('Sales');
      expect(chunks[1].sheets['Sales']?.length).toBe(500);
      expect(chunks[1].partialTabs).toContain('Sales');
      expect(chunks[2].sheets['Sales']?.length).toBe(200);
      expect(chunks[2].sheets['Categories & Brands']).toEqual([]);
      expect(chunks[2].sheets['Daily Summary']).toHaveLength(1);
      expect(chunks[2].partialTabs).toEqual([]);

      // Oversized summary tab (>500 rows): first slice is full top replace, overflow slice is partial upsert
      const largeSummaryPayload: SheetSyncPayload = {
        'Daily Summary': Array.from({ length: 650 }, (_, i) => [
          `01-01-${2000 + i}`,
          100,
          100,
          0,
          0,
          0,
          50,
          50,
          1,
          500,
        ]),
      };
      const summaryChunks = chunkFullSheetSyncPayload(largeSummaryPayload, 500);
      expect(summaryChunks).toHaveLength(2);
      expect(summaryChunks[0].sheets['Daily Summary']).toHaveLength(500);
      expect(summaryChunks[0].partialTabs).toEqual([]);
      expect(summaryChunks[1].sheets['Daily Summary']).toHaveLength(150);
      expect(summaryChunks[1].partialTabs).toEqual(['Daily Summary']);
    });

    it('collectPendingDeltaMetadata merges affectedDates, entityIds, and deletedIds from queued tasks', () => {
      enqueueSheetsBackgroundTask({
        dedupeId: 'e_del',
        shopId: 'shop_1',
        entityType: 'expense',
        entityId: 'exp_99',
        action: 'DELETE_EXPENSE',
        summary: 'Delete exp',
        targetSheets: ['Expenses', 'Daily Summary', 'Monthly Summary'],
        affectedDates: ['2026-02-14'],
        deletedIds: { Expenses: ['exp_99'] },
      });
      const meta = collectPendingDeltaMetadata('shop_1', []);
      expect(meta.affectedDates).toEqual(['2026-02-14']);
      expect(meta.entityIdsByType.expense).toEqual(['exp_99']);
      expect(meta.deletedIds).toEqual({ Expenses: ['exp_99'] });
    });
  });

  describe('Server syncSpreadsheetTabs delta, deletedIds & backoff', () => {
    it('never calls values:batchClear in delta mode and upserts summary keys while preserving historical rows', async () => {
      const fetchCalls: Array<{ url: string; method: string; body?: unknown }> = [];
      const mockMeta = {
        spreadsheetId: 'sheet_123',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_123/edit',
        properties: { title: 'CareMart Shop Manager – Business Records' },
        sheets: [
          { properties: { sheetId: 1, title: 'Daily Summary', gridProperties: { columnCount: 10 } } },
          { properties: { sheetId: 2, title: 'Expenses', gridProperties: { columnCount: 9 } } },
          { properties: { sheetId: 3, title: 'Products', gridProperties: { columnCount: 16 } } },
          { properties: { sheetId: 4, title: 'Categories & Brands', gridProperties: { columnCount: 5 } } },
        ],
      };

      const dailyHeader = [...SHEET_TAB_MAP['Daily Summary'].headers];
      const expensesHeader = [...SHEET_TAB_MAP['Expenses'].headers];
      const catHeader = [...SHEET_TAB_MAP['Categories & Brands'].headers];

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = String(input);
          const method = init?.method || 'GET';
          const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
          fetchCalls.push({ url, method, body: parsedBody });

          if (url.includes('?fields=spreadsheetId')) {
            return new Response(JSON.stringify(mockMeta), { status: 200 });
          }
          if (url.includes('/values:batchGet')) {
            return new Response(
              JSON.stringify({
                valueRanges: [
                  {
                    range: `'Expenses'!A1:I4`,
                    values: [
                      expensesHeader,
                      ['exp_old', '01-01-2024', 'Old Rent', 'Rent', 500, 'Cash', '', '01-01-2024', 'Active'],
                      ['exp_del', '01-04-2026', 'Wrong Entry', 'Misc', 100, 'Cash', '', '01-04-2026', 'Active'],
                    ],
                  },
                  {
                    range: `'Categories & Brands'!A1:E4`,
                    values: [
                      catHeader,
                      ['cat_1', 'Category', 'Dairy', '01-01-2024', 'Active'],
                      ['cat_2', 'Category', 'Snacks', '01-01-2024', 'Active'],
                    ],
                  },
                  {
                    range: `'Daily Summary'!A1:J4`,
                    values: [
                      dailyHeader,
                      ['01-01-2024', 900, 900, 0, 400, 50, 300, 250, 10, 5000],
                      ['01-04-2026', 160, 160, 0, 0, 100, 60, -40, 2, 1000],
                    ],
                  },
                ],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ responses: [] }), { status: 200 });
        })
      );

      const res = await syncSpreadsheetTabs(
        'fake_token',
        'sheet_123',
        {
          Expenses: [],
          'Categories & Brands': [['cat_1', 'Category', 'Dairy Updated', '01-01-2024', 'Active']],
          'Daily Summary': [
            ['01-04-2026', 160, 160, 0, 0, 0, 60, 60, 2, 1000], // updated row 3
            ['02-04-2026', 240, 0, 240, 0, 0, 90, 90, 3, 850], // new row 4
          ],
        },
        {
          syncMode: 'delta',
          deletedIds: { Expenses: ['exp_del'] },
        }
      );

      expect(res.syncMode).toBe('delta');
      expect(fetchCalls.some((c) => c.url.includes('values:batchClear'))).toBe(false);

      const batchUpdateCall = fetchCalls.find((c) => c.url.includes('/values:batchUpdate'));
      expect(batchUpdateCall).toBeDefined();
      const updates = (
        batchUpdateCall!.body as { data: Array<{ range: string; values: SheetCellValue[][] }> }
      ).data;

      // exp_del marked Deleted in column I (index 8)
      expect(updates).toContainEqual({
        range: `'Expenses'!I3`,
        values: [['Deleted']],
      });
      // Omitted cat_2 MUST NOT be marked Deleted in delta mode!
      expect(
        updates.find((u) => u.range.startsWith(`'Categories & Brands'!E`) && u.values[0][0] === 'Deleted')
      ).toBeUndefined();
      // Daily Summary row 3 updated in place; row 4 appended; row 2 (2024) untouched
      expect(updates).toContainEqual({
        range: `'Daily Summary'!A3:J3`,
        values: [['01-04-2026', 160, 160, 0, 0, 0, 60, 60, 2, 1000]],
      });
      expect(updates).toContainEqual({
        range: `'Daily Summary'!A4:J4`,
        values: [['02-04-2026', 240, 0, 240, 0, 0, 90, 90, 3, 850]],
      });
    });

    it('retries 429 rate limits and 503 transient errors with exponential backoff', async () => {
      expect(computeSheetsRetryDelayMs(0, '5', 1000)).toBe(5000);
      const d0 = computeSheetsRetryDelayMs(0, null, 100);
      expect(d0).toBeGreaterThanOrEqual(100);
      expect(d0).toBeLessThanOrEqual(130);

      let metaCalls = 0;
      const mockMeta = {
        spreadsheetId: 'sheet_retry',
        spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_retry/edit',
        properties: { title: 'CareMart Shop Manager – Business Records' },
        sheets: [
          { properties: { sheetId: 1, title: 'Products', gridProperties: { columnCount: 16 } } },
        ],
      };

      vi.stubGlobal(
        'fetch',
        vi.fn(async (input: RequestInfo | URL) => {
          const url = String(input);
          if (url.includes('?fields=spreadsheetId')) {
            metaCalls += 1;
            if (metaCalls === 1) {
              return new Response('Rate limit exceeded', {
                status: 429,
                headers: { 'Retry-After': '0' },
              });
            }
            if (metaCalls === 2) {
              return new Response('Backend unavailable', { status: 503 });
            }
            return new Response(JSON.stringify(mockMeta), { status: 200 });
          }
          if (url.includes('/values:batchGet')) {
            return new Response(
              JSON.stringify({
                valueRanges: [{ range: `'Products'!A1:A`, values: [['Product ID']] }],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ responses: [] }), { status: 200 });
        })
      );

      const res = await syncSpreadsheetTabs(
        'fake_token',
        'sheet_retry',
        { Products: [] },
        { syncMode: 'delta', retryDelayBaseMs: 1 }
      );
      expect(metaCalls).toBe(3);
      expect(res.spreadsheetId).toBe('sheet_retry');
    });
  });
});
