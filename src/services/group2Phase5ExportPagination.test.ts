import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timestamp } from 'firebase/firestore';

const exportMock = vi.hoisted(() => {
  const collections = new Map<string, Array<{ id: string; data: Record<string, unknown> }>>();
  const countOverrides = new Map<string, number>();
  const startAfterCursors: Array<{ col: string; cursorId: string }> = [];
  const writtenWorkbooks: Array<{
    filename: string;
    sheetNames: string[];
    sheets: Record<string, unknown[][]>;
  }> = [];

  return {
    collections,
    countOverrides,
    startAfterCursors,
    writtenWorkbooks,
    reset() {
      this.collections.clear();
      this.countOverrides.clear();
      this.startAfterCursors.length = 0;
      this.writtenWorkbooks.length = 0;
    },
  };
});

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
    colName: segments[segments.length - 1] || '',
  }),
  where: (field: string, op: string, value: unknown) => ({
    __type: 'where',
    field,
    op,
    value,
  }),
  orderBy: (field: string, direction: 'asc' | 'desc' = 'asc') => ({
    __type: 'orderBy',
    field,
    direction,
  }),
  limit: (n: number) => ({
    __type: 'limit',
    n,
  }),
  startAfter: (cursor: { id: string }) => ({
    __type: 'startAfter',
    cursor,
  }),
  documentId: () => '__name__',
  query: (colRef: { path: string; colName: string }, ...constraints: unknown[]) => ({
    __type: 'query',
    path: colRef.path,
    colName: colRef.colName,
    constraints,
  }),
  getCountFromServer: async (q: { colName: string }) => {
    const override = exportMock.countOverrides.get(q.colName);
    const docs = exportMock.collections.get(q.colName) || [];
    return {
      data: () => ({
        count: override !== undefined ? override : docs.length,
      }),
    };
  },
  getDocs: async (q: {
    colName: string;
    constraints: Array<{
      __type: string;
      n?: number;
      cursor?: { id: string };
      direction?: 'asc' | 'desc';
    }>;
  }) => {
    const allDocs = exportMock.collections.get(q.colName) || [];
    let ordered = [...allDocs];

    const orderConstraint = q.constraints.find((c) => c.__type === 'orderBy');
    if (orderConstraint?.direction === 'desc') {
      ordered = [...ordered].reverse();
    }

    const startAfterConstraint = q.constraints.find((c) => c.__type === 'startAfter');
    let startIndex = 0;
    if (startAfterConstraint?.cursor?.id) {
      exportMock.startAfterCursors.push({
        col: q.colName,
        cursorId: startAfterConstraint.cursor.id,
      });
      const idx = ordered.findIndex((d) => d.id === startAfterConstraint.cursor!.id);
      startIndex = idx >= 0 ? idx + 1 : ordered.length;
    }

    const limitConstraint = q.constraints.find((c) => c.__type === 'limit');
    const pageSize = limitConstraint?.n ?? ordered.length;
    const slice = ordered.slice(startIndex, startIndex + pageSize);

    return {
      empty: slice.length === 0,
      size: slice.length,
      docs: slice.map((item) => ({
        id: item.id,
        data: () => ({ ...item.data }),
      })),
    };
  },
}));

vi.mock('xlsx', () => ({
  utils: {
    book_new: () => ({ SheetNames: [] as string[], Sheets: {} as Record<string, unknown[][]> }),
    aoa_to_sheet: (aoa: unknown[][]) => ({ __aoa: aoa }),
    book_append_sheet: (
      wb: { SheetNames: string[]; Sheets: Record<string, unknown[][]> },
      ws: { __aoa: unknown[][] },
      name: string
    ) => {
      wb.SheetNames.push(name);
      wb.Sheets[name] = ws.__aoa;
    },
  },
  writeFile: (
    wb: { SheetNames: string[]; Sheets: Record<string, unknown[][]> },
    filename: string
  ) => {
    exportMock.writtenWorkbooks.push({
      filename,
      sheetNames: wb.SheetNames,
      sheets: wb.Sheets,
    });
  },
}));

import { fetchFullShopSnapshotPaginated } from './ledgerQueryService';
import { buildPaginatedManualBackupPayload, exportAllTabsWorkbook } from '../utils/sheetsWorkbookExport';

const mockTs = (iso: string): Timestamp =>
  ({
    seconds: Math.floor(new Date(iso).getTime() / 1000),
    nanoseconds: 0,
    toDate: () => new Date(iso),
    toMillis: () => new Date(iso).getTime(),
  }) as unknown as Timestamp;

function seedLargeLedgerFixtures() {
  const shopId = 'shop_paginated_1';

  // 620 sales across 2024..2026 (> 500 single page limit)
  const sales = Array.from({ length: 620 }, (_, i) => {
    const isOld = i < 400;
    const date = isOld ? '2024-06-15' : '2026-04-01';
    return {
      id: `sale_${String(i).padStart(4, '0')}`,
      data: {
        ownerUid: shopId,
        saleNumber: `SAL-${i + 1}`,
        saleDate: date,
        saleDateTime: `${date} 10:00`,
        staffId: 'st_1',
        staffName: 'Ali',
        recordedByRole: 'staff',
        totalAmount: 100,
        totalCost: 60,
        totalProfit: 40,
        totalQuantity: 1,
        itemCount: 1,
        paymentMethod: 'Cash',
        notes: '',
        status: 'completed',
        createdAt: mockTs(`${date}T10:00:00Z`),
        updatedAt: mockTs(`${date}T10:00:00Z`),
      },
    };
  });

  // 1150 saleItems (> 2 pages of 500)
  const saleItems = Array.from({ length: 1150 }, (_, i) => {
    const saleIdx = i % 620;
    const date = saleIdx < 400 ? '2024-06-15' : '2026-04-01';
    return {
      id: `sitem_${String(i).padStart(4, '0')}`,
      data: {
        ownerUid: shopId,
        saleId: `sale_${String(saleIdx).padStart(4, '0')}`,
        saleDate: date,
        productId: 'prod_1',
        productName: 'Vitamin C',
        quantity: 1,
        salePricePerUnit: 100,
        purchasePriceAtSale: 60,
        lineTotal: 100,
        lineCost: 60,
        lineProfit: 40,
        staffId: 'st_1',
        staffName: 'Ali',
        status: 'completed',
      },
    };
  });

  // 510 purchases
  const purchases = Array.from({ length: 510 }, (_, i) => ({
    id: `pur_${String(i).padStart(4, '0')}`,
    data: {
      ownerUid: shopId,
      purchaseNumber: `PUR-${i + 1}`,
      purchaseDate: i < 300 ? '2024-05-10' : '2026-03-20',
      supplierId: 'sup_1',
      supplierName: 'Main Supplier',
      totalAmount: 200,
      amountPaid: 200,
      balanceDue: 0,
      totalQuantity: 5,
      itemCount: 1,
      paymentMethod: 'Cash',
      notes: '',
      status: 'completed',
    },
  }));

  // 520 purchaseItems
  const purchaseItems = Array.from({ length: 520 }, (_, i) => ({
    id: `pitem_${String(i).padStart(4, '0')}`,
    data: {
      ownerUid: shopId,
      purchaseId: `pur_${String(i % 510).padStart(4, '0')}`,
      purchaseDate: i < 300 ? '2024-05-10' : '2026-03-20',
      productId: 'prod_1',
      productName: 'Vitamin C',
      quantity: 5,
      purchasePricePerUnit: 40,
      lineTotal: 200,
      status: 'completed',
    },
  }));

  // 540 expenses
  const expenses = Array.from({ length: 540 }, (_, i) => ({
    id: `exp_${String(i).padStart(4, '0')}`,
    data: {
      ownerUid: shopId,
      title: `Utility ${i}`,
      categoryId: 'ec_1',
      categoryName: 'Utilities',
      amount: 10,
      expenseDate: i < 300 ? '2024-06-15' : '2026-04-01',
      paymentMethod: 'Cash',
      notes: '',
    },
  }));

  // 1050 stockMovements
  const stockMovements = Array.from({ length: 1050 }, (_, i) => ({
    id: `mov_${String(i).padStart(4, '0')}`,
    data: {
      ownerUid: shopId,
      productId: 'prod_1',
      productName: 'Vitamin C',
      movementType: 'sale',
      quantityChange: -1,
      previousStock: 100,
      newStock: 99,
      referenceId: `sale_${String(i % 620).padStart(4, '0')}`,
      notes: '',
      movementDate: i < 500 ? '2024-06-15' : '2026-04-01',
    },
  }));

  // 530 stockAdjustments
  const stockAdjustments = Array.from({ length: 530 }, (_, i) => ({
    id: `adj_${String(i).padStart(4, '0')}`,
    data: {
      ownerUid: shopId,
      productId: 'prod_1',
      productName: 'Vitamin C',
      adjustmentType: 'add',
      quantity: 1,
      reason: 'Audit count',
      notes: '',
      adjustmentDate: i < 300 ? '2024-06-15' : '2026-04-01',
    },
  }));

  exportMock.collections.set('sales', sales);
  exportMock.collections.set('saleItems', saleItems);
  exportMock.collections.set('purchases', purchases);
  exportMock.collections.set('purchaseItems', purchaseItems);
  exportMock.collections.set('expenses', expenses);
  exportMock.collections.set('stockMovements', stockMovements);
  exportMock.collections.set('stockAdjustments', stockAdjustments);

  return shopId;
}

describe('Group 2 Phase 5: Paginated full-history backups & Excel workbook export', () => {
  beforeEach(() => {
    exportMock.reset();
    vi.restoreAllMocks();
  });

  it('cursor-paginates all 7 collections beyond 500 records with exact server count parity and progress updates', async () => {
    const shopId = seedLargeLedgerFixtures();
    const progressEvents: Array<{ step: number; collection: string; loaded: number }> = [];

    const res = await fetchFullShopSnapshotPaginated(
      shopId,
      {
        // Live window only holds 10 recent sales; paginated loader must retrieve all 620
        sales: [],
        saleItems: [],
        purchases: [],
        purchaseItems: [],
        expenses: [],
        stockMovements: [],
        stockAdjustments: [],
      },
      {
        pageSize: 500,
        onProgress: (p) => progressEvents.push({ step: p.step, collection: p.collection, loaded: p.loaded }),
      }
    );

    expect(res.allMatched).toBe(true);
    expect(res.collections.sales).toHaveLength(620);
    expect(res.collections.saleItems).toHaveLength(1150);
    expect(res.collections.purchases).toHaveLength(510);
    expect(res.collections.purchaseItems).toHaveLength(520);
    expect(res.collections.expenses).toHaveLength(540);
    expect(res.collections.stockMovements).toHaveLength(1050);
    expect(res.collections.stockAdjustments).toHaveLength(530);

    expect(res.verification.sales).toEqual({ loaded: 620, expected: 620, matched: true });
    expect(res.verification.saleItems).toEqual({ loaded: 1150, expected: 1150, matched: true });
    expect(res.verification.stockAdjustments).toEqual({ loaded: 530, expected: 530, matched: true });

    // Confirm startAfter cursors were used across multi-page collections
    expect(exportMock.startAfterCursors.filter((c) => c.col === 'sales')).toHaveLength(1);
    expect(exportMock.startAfterCursors.filter((c) => c.col === 'saleItems')).toHaveLength(2);
    expect(exportMock.startAfterCursors.filter((c) => c.col === 'stockMovements')).toHaveLength(2);
    expect(progressEvents.length).toBeGreaterThanOrEqual(7);

    // Export full paginated 16-tab Excel workbook and confirm 2024 historical records are present
    const wbRes = await exportAllTabsWorkbook({
      products: [],
      categories: [],
      brands: [],
      suppliers: [],
      staffMembers: [],
      ...res.collections,
    });

    expect(wbRes.tabCount).toBe(16);
    expect(exportMock.writtenWorkbooks).toHaveLength(1);
    const wb = exportMock.writtenWorkbooks[0];
    expect(wb.sheetNames).toHaveLength(16);
    // Header + 620 sales rows
    expect(wb.sheets['Sales']).toHaveLength(621);
    // Header + 1150 sale item rows
    expect(wb.sheets['Sales Details']).toHaveLength(1151);
    // Header + 530 adjustment rows
    expect(wb.sheets['Stock Adjustments']).toHaveLength(531);
    // Daily Summary includes 2024-06-15 from paginated page 1/2
    const dailyRows = wb.sheets['Daily Summary'];
    const row2024 = dailyRows.find((r) => r[0] === '15-06-2024');
    expect(row2024).toBeDefined();
    expect(row2024![1]).toBe(40000); // 400 sales * PKR 100 on 2024-06-15
  });

  it('builds verified complete manual JSON backup payload and rejects silent partial export on count mismatch', async () => {
    const shopId = seedLargeLedgerFixtures();

    const backupRes = await buildPaginatedManualBackupPayload(shopId, {
      settings: null,
      categories: [],
      brands: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      baseLedger: {},
    });

    expect((backupRes.payload.sales as unknown[]).length).toBe(620);
    expect((backupRes.payload.saleItems as unknown[]).length).toBe(1150);
    expect((backupRes.payload.stockAdjustments as unknown[]).length).toBe(530);
    expect(backupRes.recordCount).toBe(620 + 510 + 540 + 530);

    // Force server count mismatch (e.g., missed page or concurrent write discrepancy)
    exportMock.countOverrides.set('sales', 625);
    await expect(
      buildPaginatedManualBackupPayload(shopId, {
        settings: null,
        categories: [],
        brands: [],
        suppliers: [],
        products: [],
        expenseCategories: [],
        baseLedger: {},
      })
    ).rejects.toThrow(/verification failed/i);
  });
});
