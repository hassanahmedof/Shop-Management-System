import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timestamp } from 'firebase/firestore';

const mockFs = vi.hoisted(() => {
  // Keyed by collectionPath (e.g. "shops/shop_1/products") -> Map<docId, data>
  const collections = new Map<string, Map<string, Record<string, unknown>>>();
  const countOverrides = new Map<string, number>();
  const startAfterCursors: Array<{ col: string; cursorId: string }> = [];
  const committedBatches: Array<{ ops: Array<{ type: 'set' | 'update'; path: string; data: Record<string, unknown> }> }> = [];
  const singletonWriteAttempts: Array<{
    type: 'batch.set' | 'batch.update' | 'tx.set' | 'tx.update' | 'setDoc';
    path: string;
  }> = [];
  let beforeTransactionGet: ((path: string) => void) | null = null;
  let failOnCommitNumber: number | null = null;
  let commitCounter = 0;

  function ensureCol(colPath: string): Map<string, Record<string, unknown>> {
    let map = collections.get(colPath);
    if (!map) {
      map = new Map<string, Record<string, unknown>>();
      collections.set(colPath, map);
    }
    return map;
  }

  function recordIfSingleton(
    type: 'batch.set' | 'batch.update' | 'tx.set' | 'tx.update' | 'setDoc',
    path: string
  ) {
    if (path.endsWith('/settings/general') || path.endsWith('/storefront/meta')) {
      singletonWriteAttempts.push({ type, path });
    }
  }

  return {
    collections,
    countOverrides,
    startAfterCursors,
    committedBatches,
    singletonWriteAttempts,
    recordIfSingleton,
    setBeforeTransactionGet(fn: ((path: string) => void) | null) {
      beforeTransactionGet = fn;
    },
    runBeforeTransactionGet(path: string) {
      beforeTransactionGet?.(path);
    },
    get failOnCommitNumber() {
      return failOnCommitNumber;
    },
    setFailOnCommitNumber(n: number | null) {
      failOnCommitNumber = n;
    },
    nextCommitNumber() {
      commitCounter += 1;
      return commitCounter;
    },
    setDocAt(colPath: string, docId: string, data: Record<string, unknown>) {
      ensureCol(colPath).set(docId, { ...data });
    },
    getDocAt(colPath: string, docId: string) {
      return collections.get(colPath)?.get(docId);
    },
    getColEntries(colPath: string) {
      return Array.from((collections.get(colPath) || new Map()).entries()).map(([id, data]) => ({
        id,
        data: { ...data },
      }));
    },
    reset() {
      collections.clear();
      countOverrides.clear();
      startAfterCursors.length = 0;
      committedBatches.length = 0;
      singletonWriteAttempts.length = 0;
      beforeTransactionGet = null;
      failOnCommitNumber = null;
      commitCounter = 0;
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

vi.mock('./catalogProjectionService', () => ({
  syncCatalogProjectionsForProducts: vi.fn(async () => undefined),
  enqueueCatalogProjectionRetry: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  serverTimestamp: () => ({ __serverTimestamp: true, seconds: 1700000000, nanoseconds: 0 }),
  documentId: () => '__name__',
  collection: (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
    colName: segments[segments.length - 1] || '',
  }),
  doc: (...args: unknown[]) => {
    const rest = args.slice(1) as string[];
    // Support doc(collectionRef) or doc(db, 'shops', shopId, ...)
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null && 'path' in args[0]) {
      const colRef = args[0] as { path: string };
      const autoId = `auto_${Math.random().toString(36).slice(2, 10)}`;
      return {
        __type: 'doc',
        colPath: colRef.path,
        id: autoId,
        path: `${colRef.path}/${autoId}`,
      };
    }
    const id = rest[rest.length - 1] || '';
    const colPath = rest.slice(0, -1).join('/');
    return {
      __type: 'doc',
      colPath,
      id,
      path: rest.join('/'),
    };
  },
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
  query: (colRef: { path: string; colName: string }, ...constraints: unknown[]) => ({
    __type: 'query',
    path: colRef.path,
    colName: colRef.colName,
    constraints,
  }),
  getDoc: async (docRef: { colPath: string; id: string }) => {
    const data = mockFs.getDocAt(docRef.colPath, docRef.id);
    return {
      exists: () => Boolean(data),
      id: docRef.id,
      data: () => (data ? { ...data } : undefined),
    };
  },
  setDoc: async (
    docRef: { colPath: string; id: string; path: string },
    data: Record<string, unknown>
  ) => {
    mockFs.recordIfSingleton('setDoc', docRef.path);
    mockFs.setDocAt(docRef.colPath, docRef.id, data);
  },
  runTransaction: async (
    _db: unknown,
    updateFn: (tx: {
      get: (docRef: { colPath: string; id: string; path: string }) => Promise<{
        exists: () => boolean;
        id: string;
        data: () => Record<string, unknown> | undefined;
      }>;
      set: (
        docRef: { colPath: string; id: string; path: string },
        data: Record<string, unknown>
      ) => void;
      update: (
        docRef: { colPath: string; id: string; path: string },
        data: Record<string, unknown>
      ) => void;
    }) => Promise<unknown>
  ) => {
    const txOps: Array<{
      type: 'set' | 'update';
      colPath: string;
      id: string;
      path: string;
      data: Record<string, unknown>;
    }> = [];
    const tx = {
      async get(docRef: { colPath: string; id: string; path: string }) {
        mockFs.runBeforeTransactionGet(docRef.path);
        const data = mockFs.getDocAt(docRef.colPath, docRef.id);
        return {
          exists: () => Boolean(data),
          id: docRef.id,
          data: () => (data ? { ...data } : undefined),
        };
      },
      set(docRef: { colPath: string; id: string; path: string }, data: Record<string, unknown>) {
        mockFs.recordIfSingleton('tx.set', docRef.path);
        txOps.push({ type: 'set', colPath: docRef.colPath, id: docRef.id, path: docRef.path, data });
      },
      update(docRef: { colPath: string; id: string; path: string }, data: Record<string, unknown>) {
        mockFs.recordIfSingleton('tx.update', docRef.path);
        txOps.push({ type: 'update', colPath: docRef.colPath, id: docRef.id, path: docRef.path, data });
      },
    };
    const result = await updateFn(tx);
    for (const op of txOps) {
      if (op.type === 'set') {
        mockFs.setDocAt(op.colPath, op.id, op.data);
      } else {
        const existing = mockFs.getDocAt(op.colPath, op.id) || {};
        mockFs.setDocAt(op.colPath, op.id, { ...existing, ...op.data });
      }
    }
    return result;
  },
  getCountFromServer: async (q: { path: string; colName: string }) => {
    const override = mockFs.countOverrides.get(q.colName) ?? mockFs.countOverrides.get(q.path);
    const entries = mockFs.getColEntries(q.path);
    return {
      data: () => ({
        count: override !== undefined ? override : entries.length,
      }),
    };
  },
  getDocs: async (q: {
    path: string;
    colName: string;
    constraints: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      n?: number;
      cursor?: { id: string };
      direction?: 'asc' | 'desc';
    }>;
  }) => {
    let entries = mockFs.getColEntries(q.path);

    for (const c of q.constraints) {
      if (c.__type === 'where') {
        if (c.field === '__name__' && c.op === 'in' && Array.isArray(c.value)) {
          const allowed = new Set(c.value as string[]);
          entries = entries.filter((e) => allowed.has(e.id));
        } else if (c.op === '==' && c.field) {
          entries = entries.filter((e) => e.data[c.field!] === c.value);
        }
      }
    }

    const orderConstraint = q.constraints.find((c) => c.__type === 'orderBy');
    if (orderConstraint?.direction === 'desc') {
      entries = [...entries].reverse();
    }

    const startAfterConstraint = q.constraints.find((c) => c.__type === 'startAfter');
    let startIndex = 0;
    if (startAfterConstraint?.cursor?.id) {
      mockFs.startAfterCursors.push({
        col: q.colName,
        cursorId: startAfterConstraint.cursor.id,
      });
      const idx = entries.findIndex((d) => d.id === startAfterConstraint.cursor!.id);
      startIndex = idx >= 0 ? idx + 1 : entries.length;
    }

    const limitConstraint = q.constraints.find((c) => c.__type === 'limit');
    const pageSize = limitConstraint?.n ?? entries.length;
    const slice = entries.slice(startIndex, startIndex + pageSize);

    return {
      empty: slice.length === 0,
      size: slice.length,
      docs: slice.map((item) => ({
        id: item.id,
        data: () => ({ ...item.data }),
      })),
    };
  },
  writeBatch: () => {
    const ops: Array<{
      type: 'set' | 'update';
      colPath: string;
      id: string;
      path: string;
      data: Record<string, unknown>;
    }> = [];
    return {
      set(docRef: { colPath: string; id: string; path: string }, data: Record<string, unknown>) {
        mockFs.recordIfSingleton('batch.set', docRef.path);
        ops.push({ type: 'set', colPath: docRef.colPath, id: docRef.id, path: docRef.path, data });
      },
      update(docRef: { colPath: string; id: string; path: string }, data: Record<string, unknown>) {
        mockFs.recordIfSingleton('batch.update', docRef.path);
        ops.push({ type: 'update', colPath: docRef.colPath, id: docRef.id, path: docRef.path, data });
      },
      async commit() {
        const num = mockFs.nextCommitNumber();
        if (mockFs.failOnCommitNumber !== null && num === mockFs.failOnCommitNumber) {
          throw new Error(`Simulated commit failure on batch #${num}`);
        }
        mockFs.committedBatches.push({
          ops: ops.map(({ type, path, data }) => ({ type, path, data })),
        });
        for (const op of ops) {
          if (op.type === 'set') {
            mockFs.setDocAt(op.colPath, op.id, op.data);
          } else {
            const existing = mockFs.getDocAt(op.colPath, op.id) || {};
            mockFs.setDocAt(op.colPath, op.id, { ...existing, ...op.data });
          }
        }
      },
    };
  },
}));

import { buildPaginatedManualBackupPayload } from '../utils/sheetsWorkbookExport';
import {
  executeBackupRestorePlan,
  prepareBackupRestorePlan,
  RESTORE_BATCH_LIMIT,
} from './backupRestoreService';

const SHOP_ID = 'owner_shop_1';

const mockTs = (iso: string): Timestamp =>
  ({
    seconds: Math.floor(new Date(iso).getTime() / 1000),
    nanoseconds: 0,
    toDate: () => new Date(iso),
  }) as unknown as Timestamp;

function seedCompleteShopFixture(shopId = SHOP_ID) {
  mockFs.setDocAt(`shops/${shopId}/settings`, 'general', {
    ownerUid: shopId,
    shopName: 'CareMart Hygiene',
    ownerName: 'Umar',
    phone: '03001112233',
    address: 'Gulberg, Lahore',
    currency: 'PKR',
    timezone: 'Asia/Karachi',
    dateFormat: 'DD-MM-YYYY',
    language: 'English',
    expiryAlertDays: 30,
    autoBackupEnabled: true,
    lastBackupAt: '2026-04-01',
    createdAt: mockTs('2026-01-01T00:00:00Z'),
    updatedAt: mockTs('2026-04-01T00:00:00Z'),
  });

  mockFs.setDocAt(`shops/${shopId}/storefront`, 'meta', {
    ownerUid: shopId,
    shopName: 'CareMart Hygiene',
    phone: '03001112233',
    address: 'Gulberg, Lahore',
    currency: 'PKR',
    updatedAt: mockTs('2026-04-01T00:00:00Z'),
  });

  mockFs.setDocAt(`shops/${shopId}/categories`, 'cat_1', {
    ownerUid: shopId,
    name: 'Baby Care',
    description: 'Wipes & diapers',
  });

  mockFs.setDocAt(`shops/${shopId}/brands`, 'br_1', {
    ownerUid: shopId,
    name: 'LEO',
    categoryIds: ['cat_1'],
    isActive: true,
  });

  mockFs.setDocAt(`shops/${shopId}/productTemplates`, 'tpl_1', {
    ownerUid: shopId,
    name: 'LEO Baby Wipes',
    categoryId: 'cat_1',
    categoryName: 'Baby Care',
    brandId: 'br_1',
    brandName: 'LEO',
    variant: '80 sheets',
    baseUnit: 'Pack',
    isActive: true,
    isCustom: true,
  });

  mockFs.setDocAt(`shops/${shopId}/suppliers`, 'sup_1', {
    ownerUid: shopId,
    name: 'Metro Distributors',
    phone: '03009998877',
    address: 'Lahore',
    email: 'metro@example.com',
    totalPurchased: 2000,
    totalPaid: 1500,
    outstandingBalance: 500,
    notes: 'Net 7',
  });

  mockFs.setDocAt(`shops/${shopId}/products`, 'prod_1', {
    ownerUid: shopId,
    name: 'LEO Baby Wipes',
    categoryId: 'cat_1',
    categoryName: 'Baby Care',
    brandId: 'br_1',
    brandName: 'LEO',
    purchasePrice: 120,
    salePrice: 200,
    wholesalePrice: 180,
    currentStock: 7,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Pack',
    baseUnit: 'Pack',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    expiryDate: '2027-01-01',
    profitMarginPct: 40,
    isActive: true,
  });

  mockFs.setDocAt(`shops/${shopId}/expenseCategories`, 'ec_1', {
    ownerUid: shopId,
    name: 'Electricity',
    isDefault: true,
  });

  mockFs.setDocAt(`shops/${shopId}/purchases`, 'po_1', {
    ownerUid: shopId,
    purchaseNumber: 'PO-0001',
    purchaseDate: '2026-03-01',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    totalAmount: 1000,
    amountPaid: 1000,
    balanceDue: 0,
    paymentMethod: 'Cash',
    totalQuantity: 10,
    itemCount: 1,
    notes: '',
    status: 'completed',
  });
  mockFs.setDocAt(`shops/${shopId}/purchases`, 'po_cancelled', {
    ownerUid: shopId,
    purchaseNumber: 'PO-0002',
    purchaseDate: '2026-03-02',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    totalAmount: 500,
    amountPaid: 0,
    balanceDue: 500,
    paymentMethod: 'Cash',
    totalQuantity: 5,
    itemCount: 1,
    notes: 'Cancelled PO',
    status: 'cancelled',
  });

  mockFs.setDocAt(`shops/${shopId}/purchaseItems`, 'pi_1', {
    ownerUid: shopId,
    purchaseId: 'po_1',
    purchaseDate: '2026-03-01',
    supplierId: 'sup_1',
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    quantity: 10,
    purchasePricePerUnit: 100,
    lineTotal: 1000,
    status: 'completed',
  });

  // FIFO inventory batches across all 3 statuses (active, exhausted, cancelled)
  mockFs.setDocAt(`shops/${shopId}/inventoryBatches`, 'batch_exhausted', {
    ownerUid: shopId,
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    purchaseId: 'po_1',
    purchaseNumber: 'PO-0001',
    purchaseDate: '2026-02-01',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    initialBaseQty: 5,
    remainingBaseQty: 0,
    unitCostInBase: 90,
    expiryDate: '',
    status: 'exhausted',
  });
  mockFs.setDocAt(`shops/${shopId}/inventoryBatches`, 'batch_active', {
    ownerUid: shopId,
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    purchaseId: 'po_1',
    purchaseNumber: 'PO-0001',
    purchaseDate: '2026-03-01',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    initialBaseQty: 10,
    remainingBaseQty: 7,
    unitCostInBase: 100,
    expiryDate: '',
    status: 'active',
  });
  mockFs.setDocAt(`shops/${shopId}/inventoryBatches`, 'batch_cancelled', {
    ownerUid: shopId,
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    purchaseId: 'po_cancelled',
    purchaseNumber: 'PO-0002',
    purchaseDate: '2026-03-02',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    initialBaseQty: 5,
    remainingBaseQty: 0,
    unitCostInBase: 100,
    expiryDate: '',
    status: 'cancelled',
  });

  mockFs.setDocAt(`shops/${shopId}/sales`, 'sale_1', {
    ownerUid: shopId,
    saleNumber: 'SL-0001',
    saleDate: '2026-03-10',
    paymentMethod: 'Cash',
    totalAmount: 1600,
    totalCost: 750,
    totalProfit: 850,
    totalQuantity: 8,
    itemCount: 1,
    notes: '',
    status: 'completed',
  });
  mockFs.setDocAt(`shops/${shopId}/sales`, 'sale_cancelled', {
    ownerUid: shopId,
    saleNumber: 'SL-0002',
    saleDate: '2026-03-11',
    paymentMethod: 'Cash',
    totalAmount: 200,
    totalCost: 100,
    totalProfit: 100,
    totalQuantity: 1,
    itemCount: 1,
    notes: 'Voided',
    status: 'cancelled',
  });

  mockFs.setDocAt(`shops/${shopId}/saleItems`, 'si_1', {
    ownerUid: shopId,
    saleId: 'sale_1',
    saleDate: '2026-03-10',
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    categoryId: 'cat_1',
    categoryName: 'Baby Care',
    brandId: 'br_1',
    brandName: 'LEO',
    quantity: 8,
    salePricePerUnit: 200,
    purchasePriceAtSale: 93.75,
    lineTotal: 1600,
    lineCost: 750,
    lineProfit: 850,
    batchAllocations: [
      { batchId: 'batch_exhausted', consumedBaseQty: 5, unitCostInBase: 90 },
      { batchId: 'batch_active', consumedBaseQty: 3, unitCostInBase: 100 },
    ],
    status: 'completed',
  });

  mockFs.setDocAt(`shops/${shopId}/expenses`, 'exp_1', {
    ownerUid: shopId,
    title: 'WAPDA Bill',
    categoryId: 'ec_1',
    categoryName: 'Electricity',
    amount: 2500,
    expenseDate: '2026-03-12',
    paymentMethod: 'Cash',
    notes: '',
  });

  mockFs.setDocAt(`shops/${shopId}/stockMovements`, 'mov_1', {
    ownerUid: shopId,
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    movementDate: '2026-03-10',
    movementType: 'sale',
    quantityChange: -8,
    previousStock: 15,
    newStock: 7,
    referenceId: 'sale_1',
    notes: '',
  });

  mockFs.setDocAt(`shops/${shopId}/stockAdjustments`, 'adj_1', {
    ownerUid: shopId,
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    adjustmentDate: '2026-03-13',
    adjustmentType: 'add',
    quantity: 1,
    reason: 'Recount',
    notes: '',
    previousStock: 6,
    newStock: 7,
  });

  // Website orders: 1 pending confirmation (with child subcollection item) + 1 delivered (blocked on create by rules)
  mockFs.setDocAt(`shops/${shopId}/websiteOrders`, 'wo_pending', {
    ownerUid: shopId,
    shopId,
    orderNumber: 'WEB-001',
    customerName: 'Ayesha',
    customerPhone: '03001234567',
    customerAddress: 'Model Town, Lahore',
    customerNotes: '',
    paymentMethod: 'Cash on Delivery',
    status: 'Pending Confirmation',
    itemCount: 1,
    totalQuantity: 2,
    subtotal: 400,
    deliveryFee: 0,
    totalAmount: 400,
  });
  mockFs.setDocAt(`shops/${shopId}/websiteOrders/wo_pending/items`, 'woi_1', {
    ownerUid: shopId,
    shopId,
    orderId: 'wo_pending',
    productId: 'prod_1',
    productName: 'LEO Baby Wipes',
    unitName: 'Pack',
    conversionFactor: 1,
    quantity: 2,
    baseQuantity: 2,
    unitPrice: 200,
    lineTotal: 400,
  });
  mockFs.setDocAt(`shops/${shopId}/websiteOrders`, 'wo_delivered', {
    ownerUid: shopId,
    shopId,
    orderNumber: 'WEB-002',
    customerName: 'Bilal',
    customerPhone: '03219876543',
    customerAddress: 'DHA Phase 5, Lahore',
    customerNotes: '',
    paymentMethod: 'Cash on Delivery',
    status: 'Delivered',
    itemCount: 1,
    totalQuantity: 1,
    subtotal: 200,
    deliveryFee: 0,
    totalAmount: 200,
  });

  // Security-sensitive collections that MUST NEVER appear in backups
  mockFs.setDocAt(`shops/${shopId}/staff`, 'st_1', {
    ownerUid: shopId,
    username: 'cashier1',
    passwordHash: 'secret_hash',
  });
  mockFs.setDocAt(`shops/${shopId}/adminMembers`, 'adm_1', {
    ownerUid: shopId,
    username: 'admin2',
    loginVersion: 1,
  });
  mockFs.setDocAt(`shops/${shopId}/integrations`, 'google_sheets', {
    ownerUid: shopId,
    spreadsheetId: 'sheet_123',
  });
}

describe('Backup Export & Non-Destructive Owner-Only Restore', () => {
  beforeEach(() => {
    mockFs.reset();
    vi.clearAllMocks();
  });

  it('exports all recoverable collections including exhausted/active/cancelled batches, productTemplates, websiteOrders, storefrontMeta while excluding credentials', async () => {
    seedCompleteShopFixture();

    const progressSteps: number[] = [];
    const res = await buildPaginatedManualBackupPayload(
      SHOP_ID,
      {
        settings: null,
        categories: [],
        brands: [],
        suppliers: [],
        products: [],
        expenseCategories: [],
        baseLedger: {},
      },
      {
        onProgress: (p) => progressSteps.push(p.step),
      }
    );

    const p = res.payload;
    expect(p.schemaVersion).toBe(2);
    expect(p.shopId).toBe(SHOP_ID);
    expect((p.settings as Record<string, unknown>).shopName).toBe('CareMart Hygiene');
    expect((p.storefrontMeta as Record<string, unknown>).shopName).toBe('CareMart Hygiene');
    expect((p.productTemplates as unknown[]).length).toBe(1);
    expect((p.inventoryBatches as unknown[]).length).toBe(3); // active + exhausted + cancelled
    expect((p.websiteOrders as Array<{ id: string; items: unknown[] }>)).toHaveLength(2);
    expect(
      (p.websiteOrders as Array<{ id: string; items: unknown[] }>).find(
        (o) => o.id === 'wo_pending'
      )?.items
    ).toHaveLength(1);
    expect((p.saleItems as Array<{ batchAllocations?: unknown[] }>)[0].batchAllocations).toHaveLength(2);

    // Ensure no credentials / auth collections leaked into payload
    expect(p.staff).toBeUndefined();
    expect(p.adminMembers).toBeUndefined();
    expect(p.integrations).toBeUndefined();
    expect(p.staffAuthMap).toBeUndefined();
    expect(p.adminAuthMap).toBeUndefined();

    // Check progress reporting ran for all collections
    expect(progressSteps.length).toBeGreaterThanOrEqual(15);
  });

  it('cursor-paginates large >500 collections for products, templates, and inventoryBatches and fails on count mismatch', async () => {
    for (let i = 0; i < 550; i += 1) {
      mockFs.setDocAt(`shops/${SHOP_ID}/products`, `prod_${i}`, {
        ownerUid: SHOP_ID,
        name: `Product ${i}`,
        categoryId: 'cat_1',
        categoryName: 'Cat',
        brandId: 'br_1',
        brandName: 'Brand',
        purchasePrice: 10,
        salePrice: 20,
        wholesalePrice: 18,
        currentStock: 5,
        minStockLevel: 1,
        maxStockLevel: 50,
        unit: 'Piece',
        supplierId: 'sup_1',
        supplierName: 'Sup',
        expiryDate: '',
        profitMarginPct: 50,
        isActive: true,
      });
      mockFs.setDocAt(`shops/${SHOP_ID}/inventoryBatches`, `batch_${i}`, {
        ownerUid: SHOP_ID,
        productId: `prod_${i}`,
        productName: `Product ${i}`,
        purchaseId: 'opening',
        purchaseNumber: 'OPENING',
        purchaseDate: '2026-03-01',
        supplierId: 'sup_1',
        supplierName: 'Sup',
        initialBaseQty: 5,
        remainingBaseQty: 5,
        unitCostInBase: 10,
        expiryDate: '',
        status: 'active',
      });
    }

    const res = await buildPaginatedManualBackupPayload(
      SHOP_ID,
      {
        settings: null,
        categories: [],
        brands: [],
        suppliers: [],
        products: [],
        expenseCategories: [],
        baseLedger: {},
      },
      { pageSize: 200 }
    );

    expect((res.payload.products as unknown[]).length).toBe(550);
    expect((res.payload.inventoryBatches as unknown[]).length).toBe(550);
    expect(mockFs.startAfterCursors.filter((c) => c.col === 'products').length).toBe(2);
    expect(mockFs.startAfterCursors.filter((c) => c.col === 'inventoryBatches').length).toBe(2);

    // Simulate incomplete export count mismatch -> must fail clearly
    mockFs.countOverrides.set('inventoryBatches', 555);
    await expect(
      buildPaginatedManualBackupPayload(SHOP_ID, {
        settings: null,
        categories: [],
        brands: [],
        suppliers: [],
        products: [],
        expenseCategories: [],
        baseLedger: {},
      })
    ).rejects.toThrow(/inventoryBatches/i);
  });

  it('restores complete backup cleanly onto an empty shop preserving IDs, FIFO batches (active + exhausted), sale batchAllocations, and skips rules-blocked cancelled records', async () => {
    seedCompleteShopFixture();
    const exported = await buildPaginatedManualBackupPayload(SHOP_ID, {
      settings: null,
      categories: [],
      brands: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      baseLedger: {},
    });
    const rawJson = JSON.stringify(exported.payload);

    // Wipe Firestore into an initialized shop that ALREADY has settings/general (simulate restore target)
    mockFs.reset();
    mockFs.setDocAt(`shops/${SHOP_ID}/settings`, 'general', {
      ownerUid: SHOP_ID,
      shopName: 'Existing Init Shop',
      ownerName: 'Umar',
      phone: '',
      address: '',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      dateFormat: 'DD-MM-YYYY',
      language: 'English',
      expiryAlertDays: 30,
      autoBackupEnabled: true,
      lastBackupAt: '',
    });

    const plan = await prepareBackupRestorePlan(rawJson, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.canProceed).toBe(true);
    expect(plan.conflicts).toHaveLength(0);
    expect(plan.fifoStats).toEqual({
      activeBatchesToRestore: 1,
      exhaustedBatchesToRestore: 1,
      skippedCancelledBatches: 1,
      saleItemsWithBatchAllocations: 1,
    });
    // Cancelled po_cancelled, batch_cancelled, sale_cancelled + Delivered wo_delivered + existing settings/general should be skipped
    expect(plan.skippedItems.map((s) => `${s.collection}:${s.id}`)).toEqual(
      expect.arrayContaining([
        'settings:general',
        'purchases:po_cancelled',
        'inventoryBatches:batch_cancelled',
        'sales:sale_cancelled',
        'websiteOrders:wo_delivered',
      ])
    );

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(execRes.success).toBe(true);
    expect(execRes.verified).toBe(true);
    // Existing settings/general was NOT overwritten
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/settings`, 'general')?.shopName).toBe(
      'Existing Init Shop'
    );
    // Exhausted FIFO batch ended in 'exhausted' status with 0 remainingBaseQty & original cost
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/inventoryBatches`, 'batch_exhausted')).toMatchObject({
      status: 'exhausted',
      initialBaseQty: 5,
      remainingBaseQty: 0,
      unitCostInBase: 90,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/inventoryBatches`, 'batch_active')).toMatchObject({
      status: 'active',
      remainingBaseQty: 7,
      unitCostInBase: 100,
    });
    // Sale item batchAllocations preserved
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/saleItems`, 'si_1')?.batchAllocations).toEqual([
      { batchId: 'batch_exhausted', consumedBaseQty: 5, unitCostInBase: 90 },
      { batchId: 'batch_active', consumedBaseQty: 3, unitCostInBase: 100 },
    ]);
    // Pending website order + child item restored
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/websiteOrders`, 'wo_pending')?.status).toBe(
      'Pending Confirmation'
    );
    expect(
      mockFs.getDocAt(`shops/${SHOP_ID}/websiteOrders/wo_pending/items`, 'woi_1')?.quantity
    ).toBe(2);
    // Blocked cancelled docs & delivered website order were NOT written
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/sales`, 'sale_cancelled')).toBeUndefined();
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/websiteOrders`, 'wo_delivered')).toBeUndefined();
  });

  it('supports legacy v1 backups without schemaVersion or productTemplates/inventoryBatches', async () => {
    const legacyV1 = {
      exportedAt: '2026-01-15T10:00:00Z',
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      dateFormat: 'DD-MM-YYYY',
      settings: null,
      categories: [{ id: 'cat_v1', ownerUid: SHOP_ID, name: 'Baby Food', description: '' }],
      brands: [],
      suppliers: [],
      products: [
        {
          id: 'prod_v1',
          ownerUid: SHOP_ID,
          name: 'Cerelac Wheat',
          categoryId: 'cat_v1',
          categoryName: 'Baby Food',
          brandId: '',
          brandName: '',
          purchasePrice: 300,
          salePrice: 350,
          wholesalePrice: 340,
          currentStock: 12,
          minStockLevel: 3,
          maxStockLevel: 50,
          unit: 'Box',
          supplierId: '',
          supplierName: '',
          expiryDate: '',
          profitMarginPct: 14.2,
          // intentionally omit isActive to verify v1 defaulting
        },
      ],
      sales: [],
      saleItems: [],
      purchases: [],
      purchaseItems: [],
      expenseCategories: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(legacyV1), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.schemaVersion).toBe(1);
    expect(plan.canProceed).toBe(true);
    const exec = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });
    expect(exec.success).toBe(true);
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/products`, 'prod_v1')?.isActive).toBe(true);
  });

  it('rejects invalid JSON, wrong shop, missing collection, duplicate IDs, credentials, invalid IDs, whole-money errors, broken refs, and non-owner callers', async () => {
    const baseValid = () => ({
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      categories: [{ id: 'cat_1', ownerUid: SHOP_ID, name: 'Baby', description: '' }],
      brands: [],
      productTemplates: [],
      suppliers: [{ id: 'sup_1', ownerUid: SHOP_ID, name: 'Sup', phone: '', address: '', totalPurchased: 0, totalPaid: 0, outstandingBalance: 0, notes: '' }],
      products: [
        {
          id: 'prod_1',
          ownerUid: SHOP_ID,
          name: 'Item',
          categoryId: 'cat_1',
          categoryName: 'Baby',
          brandId: '',
          brandName: '',
          purchasePrice: 10,
          salePrice: 20,
          wholesalePrice: 18,
          currentStock: 1,
          minStockLevel: 0,
          maxStockLevel: 10,
          unit: 'Pc',
          supplierId: 'sup_1',
          supplierName: 'Sup',
          expiryDate: '',
          profitMarginPct: 50,
          isActive: true,
        },
      ],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    });

    // Non-owner blocked
    await expect(
      prepareBackupRestorePlan(JSON.stringify(baseValid()), {
        shopId: SHOP_ID,
        actorUid: 'staff_uid',
        sessionRole: 'sales_staff',
      })
    ).rejects.toThrow(/Unauthorized/i);

    // Invalid JSON
    await expect(
      prepareBackupRestorePlan('{bad json', { shopId: SHOP_ID, actorUid: SHOP_ID, sessionRole: 'owner' })
    ).rejects.toThrow(/Invalid JSON/i);

    // Service account key rejected
    await expect(
      prepareBackupRestorePlan(
        JSON.stringify({ type: 'service_account', private_key: '---KEY---' }),
        { shopId: SHOP_ID, actorUid: SHOP_ID, sessionRole: 'owner' }
      )
    ).rejects.toThrow(/Service account/i);

    // Credential collection injected
    const withCreds = { ...baseValid(), staff: [{ id: 'st_1' }] };
    await expect(
      prepareBackupRestorePlan(JSON.stringify(withCreds), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/Credential or auth collection/i);

    // Wrong shop
    const wrongShop = { ...baseValid(), shopId: 'other_shop_99' };
    await expect(
      prepareBackupRestorePlan(JSON.stringify(wrongShop), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/Wrong shop ownership/i);

    // Missing required v2 collection
    const missingBatches = baseValid() as Record<string, unknown>;
    delete missingBatches.inventoryBatches;
    await expect(
      prepareBackupRestorePlan(JSON.stringify(missingBatches), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/missing collection "inventoryBatches"/i);

    // Duplicate ID in same collection
    const dupIds = baseValid();
    dupIds.categories.push({ id: 'cat_1', ownerUid: SHOP_ID, name: 'Dup', description: '' });
    await expect(
      prepareBackupRestorePlan(JSON.stringify(dupIds), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/Duplicate document ID/i);

    // Invalid document ID characters
    const badDocId = baseValid();
    badDocId.categories[0].id = 'cat$bad/id';
    await expect(
      prepareBackupRestorePlan(JSON.stringify(badDocId), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/invalid document ID/i);

    // Fractional PKR money field rejected by isWholeMoney
    const floatPrice = baseValid();
    floatPrice.products[0].salePrice = 20.5;
    await expect(
      prepareBackupRestorePlan(JSON.stringify(floatPrice), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/whole integer/i);

    // Broken reference (saleItem pointing to nonexistent sale)
    const brokenRef = baseValid();
    brokenRef.saleItems.push({
      id: 'si_orphan',
      ownerUid: SHOP_ID,
      saleId: 'sale_missing',
      saleDate: '2026-03-01',
      productId: 'prod_1',
      productName: 'Item',
      categoryId: 'cat_1',
      categoryName: 'Baby',
      brandId: '',
      brandName: '',
      quantity: 1,
      salePricePerUnit: 20,
      purchasePriceAtSale: 10,
      lineTotal: 20,
      lineCost: 10,
      lineProfit: 10,
      status: 'completed',
    } as never);
    await expect(
      prepareBackupRestorePlan(JSON.stringify(brokenRef), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/Broken sale references/i);
  });

  it('aborts non-destructively on existing document ID conflict without overwriting or deleting existing records', async () => {
    mockFs.setDocAt(`shops/${SHOP_ID}/products`, 'prod_existing', {
      ownerUid: SHOP_ID,
      name: 'LIVE PRODUCTION PRODUCT',
      salePrice: 999,
    });

    const backupPayload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      categories: [],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: [
        {
          id: 'prod_existing',
          ownerUid: SHOP_ID,
          name: 'OVERWRITE ATTEMPT',
          categoryId: '',
          categoryName: '',
          brandId: '',
          brandName: '',
          purchasePrice: 10,
          salePrice: 20,
          wholesalePrice: 18,
          currentStock: 1,
          minStockLevel: 0,
          maxStockLevel: 10,
          unit: 'Pc',
          supplierId: '',
          supplierName: '',
          expiryDate: '',
          profitMarginPct: 50,
          isActive: true,
        },
      ],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(backupPayload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.canProceed).toBe(false);
    expect(plan.conflicts).toEqual([{ collection: 'products', id: 'prod_existing' }]);
    expect(plan.blockingReason).toMatch(/already exist in Firestore/i);

    await expect(
      executeBackupRestorePlan(plan, {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/already exist/i);

    expect(mockFs.committedBatches).toHaveLength(0);
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/products`, 'prod_existing')?.name).toBe(
      'LIVE PRODUCTION PRODUCT'
    );
  });

  it('chunks large restores safely under 400 ops/batch and reports exact succeeded vs failed collections on chunk failure', async () => {
    const manyProducts = Array.from({ length: 450 }, (_, i) => ({
      id: `prod_bulk_${i}`,
      ownerUid: SHOP_ID,
      name: `Bulk Product ${i}`,
      categoryId: '',
      categoryName: '',
      brandId: '',
      brandName: '',
      purchasePrice: 10,
      salePrice: 20,
      wholesalePrice: 18,
      currentStock: 1,
      minStockLevel: 0,
      maxStockLevel: 10,
      unit: 'Pc',
      supplierId: '',
      supplierName: '',
      expiryDate: '',
      profitMarginPct: 50,
      isActive: true,
    }));

    const payload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      categories: [],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: manyProducts,
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.canProceed).toBe(true);
    // Simulate failure on chunk #2 (first chunk of 400 succeeds, second chunk of 50 fails)
    mockFs.setFailOnCommitNumber(2);

    const result = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(result.success).toBe(false);
    expect(result.verified).toBe(false);
    expect(result.totalPlanned).toBe(450);
    expect(result.totalWritten).toBe(RESTORE_BATCH_LIMIT);
    expect(result.succeededCollections).toEqual({ products: RESTORE_BATCH_LIMIT });
    expect(result.failedCollections).toEqual({ products: 50 });
    expect(result.chunks).toHaveLength(2);
    expect(result.chunks[0].status).toBe('succeeded');
    expect(result.chunks[0].opCount).toBe(RESTORE_BATCH_LIMIT);
    expect(result.chunks[1].status).toBe('failed');
    expect(result.failedError).toMatch(/Simulated commit failure on batch #2/i);
  });

  it('preserves existing settings/general and storefront/meta without any overwrite attempt and reports both as preserved', async () => {
    mockFs.setDocAt(`shops/${SHOP_ID}/settings`, 'general', {
      ownerUid: SHOP_ID,
      shopName: 'Live Settings Must Stay',
      ownerName: 'Live Owner',
      phone: '03000000001',
      address: 'Existing Street 1',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      dateFormat: 'DD-MM-YYYY',
      language: 'English',
      expiryAlertDays: 45,
      autoBackupEnabled: false,
      lastBackupAt: '2026-04-02',
      createdAt: mockTs('2026-01-01T00:00:00Z'),
      updatedAt: mockTs('2026-04-02T00:00:00Z'),
    });
    mockFs.setDocAt(`shops/${SHOP_ID}/storefront`, 'meta', {
      ownerUid: SHOP_ID,
      shopName: 'Live Storefront Must Stay',
      phone: '03000000002',
      address: 'Existing Storefront Blvd',
      currency: 'PKR',
      updatedAt: mockTs('2026-04-02T00:00:00Z'),
    });

    const payload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      settings: {
        ownerUid: SHOP_ID,
        shopName: 'Backup Overwrite Settings',
        ownerName: 'Backup Owner',
        phone: '03111111111',
        address: 'Backup Address',
        expiryAlertDays: 10,
        autoBackupEnabled: true,
        lastBackupAt: '',
      },
      storefrontMeta: {
        ownerUid: SHOP_ID,
        shopName: 'Backup Overwrite Storefront',
        phone: '03222222222',
        address: 'Backup Storefront Address',
      },
      categories: [{ id: 'cat_new', ownerUid: SHOP_ID, name: 'Vitamins', description: '' }],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.canProceed).toBe(true);
    expect(plan.singletonStatus).toEqual({
      settings: 'exists_preserve',
      storefrontMeta: 'exists_preserve',
    });
    expect(plan.operations.some((o) => o.collection === 'settings' || o.collection === 'storefrontMeta')).toBe(false);
    expect(plan.collections.find((c) => c.collection === 'settings')).toMatchObject({
      totalInFile: 1,
      toRestore: 0,
      skippedCount: 1,
    });
    expect(plan.collections.find((c) => c.collection === 'storefrontMeta')).toMatchObject({
      totalInFile: 1,
      toRestore: 0,
      skippedCount: 1,
    });
    expect(plan.skippedItems.map((s) => `${s.collection}:${s.id}`)).toEqual(
      expect.arrayContaining(['settings:general', 'storefrontMeta:meta'])
    );

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(execRes.success).toBe(true);
    expect(execRes.verified).toBe(true);
    // ZERO write/overwrite attempts of any kind targeted settings/general or storefront/meta
    expect(mockFs.singletonWriteAttempts).toHaveLength(0);
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/settings`, 'general')).toMatchObject({
      shopName: 'Live Settings Must Stay',
      expiryAlertDays: 45,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/storefront`, 'meta')).toMatchObject({
      shopName: 'Live Storefront Must Stay',
      address: 'Existing Storefront Blvd',
    });
    expect(execRes.singletonResults).toEqual({
      settings: 'preserved',
      storefrontMeta: 'preserved',
    });
    expect(execRes.preservedCollections).toEqual({
      settings: 1,
      storefrontMeta: 1,
    });
    expect(execRes.createdCollections).toEqual({
      categories: 1,
    });
  });

  it('creates missing settings/general and storefront/meta atomically via runTransaction (never batch.set) and reports them as created', async () => {
    const payload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      settings: {
        ownerUid: SHOP_ID,
        shopName: 'Restored Shop Settings',
        ownerName: 'Umar',
        phone: '03001234567',
        address: 'Model Town, Lahore',
        expiryAlertDays: 30,
        autoBackupEnabled: true,
        lastBackupAt: '2026-04-01',
      },
      storefrontMeta: {
        ownerUid: SHOP_ID,
        shopName: 'Restored Storefront',
        phone: '03001234567',
        address: 'Model Town, Lahore',
      },
      categories: [],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.canProceed).toBe(true);
    expect(plan.singletonStatus).toEqual({
      settings: 'missing_create',
      storefrontMeta: 'missing_create',
    });

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(execRes.success).toBe(true);
    expect(execRes.verified).toBe(true);
    expect(execRes.singletonResults).toEqual({
      settings: 'created',
      storefrontMeta: 'created',
    });
    expect(execRes.createdCollections).toEqual({
      settings: 1,
      storefrontMeta: 1,
    });
    expect(execRes.preservedCollections).toEqual({});
    // Confirmed created exclusively via tx.set and never batch.set
    expect(mockFs.singletonWriteAttempts).toEqual([
      { type: 'tx.set', path: `shops/${SHOP_ID}/settings/general` },
      { type: 'tx.set', path: `shops/${SHOP_ID}/storefront/meta` },
    ]);
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/settings`, 'general')).toMatchObject({
      ownerUid: SHOP_ID,
      shopName: 'Restored Shop Settings',
      currency: 'PKR',
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/storefront`, 'meta')).toMatchObject({
      ownerUid: SHOP_ID,
      shopName: 'Restored Storefront',
      currency: 'PKR',
    });
  });

  it('prevents race-condition overwrites when settings/general or storefront/meta is created between inspection and transaction write', async () => {
    const payload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      settings: {
        ownerUid: SHOP_ID,
        shopName: 'Backup Settings Stale',
        ownerName: 'Old Owner',
        phone: '03009990000',
        address: 'Old Address',
        expiryAlertDays: 15,
        autoBackupEnabled: true,
        lastBackupAt: '',
      },
      storefrontMeta: {
        ownerUid: SHOP_ID,
        shopName: 'Backup Storefront Stale',
        phone: '03009990000',
        address: 'Old Storefront',
      },
      categories: [{ id: 'cat_after', ownerUid: SHOP_ID, name: 'Personal Care', description: '' }],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    // During prepareBackupRestorePlan, neither document exists yet
    const plan = await prepareBackupRestorePlan(JSON.stringify(payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.canProceed).toBe(true);
    expect(plan.singletonStatus).toEqual({
      settings: 'missing_create',
      storefrontMeta: 'missing_create',
    });

    // Simulate another process creating settings/general after pre-restore inspection
    mockFs.setDocAt(`shops/${SHOP_ID}/settings`, 'general', {
      ownerUid: SHOP_ID,
      shopName: 'Concurrent Tab Settings',
      ownerName: 'Live Owner',
      phone: '03007778888',
      address: 'Fresh Live Address',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      dateFormat: 'DD-MM-YYYY',
      language: 'English',
      expiryAlertDays: 60,
      autoBackupEnabled: true,
      lastBackupAt: '2026-04-03',
    });

    // Simulate another process creating storefront/meta right inside transaction read window before tx.get completes
    mockFs.setBeforeTransactionGet((path) => {
      if (path === `shops/${SHOP_ID}/storefront/meta`) {
        mockFs.setDocAt(`shops/${SHOP_ID}/storefront`, 'meta', {
          ownerUid: SHOP_ID,
          shopName: 'Concurrent Tab Storefront',
          phone: '03007778889',
          address: 'Fresh Storefront Address',
          currency: 'PKR',
        });
      }
    });

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(execRes.success).toBe(true);
    expect(execRes.verified).toBe(true);
    // Neither singleton document received a tx.set or batch.set write attempt
    expect(mockFs.singletonWriteAttempts).toHaveLength(0);
    // Both concurrently created documents remain completely intact
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/settings`, 'general')).toMatchObject({
      shopName: 'Concurrent Tab Settings',
      expiryAlertDays: 60,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/storefront`, 'meta')).toMatchObject({
      shopName: 'Concurrent Tab Storefront',
      address: 'Fresh Storefront Address',
    });
    // Regular array collection still restored cleanly
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/categories`, 'cat_after')?.name).toBe('Personal Care');
    expect(execRes.singletonResults).toEqual({
      settings: 'preserved',
      storefrontMeta: 'preserved',
    });
    expect(execRes.preservedCollections).toEqual({
      settings: 1,
      storefrontMeta: 1,
    });
    expect(execRes.createdCollections).toEqual({
      categories: 1,
    });
    expect(execRes.warnings.join(' ')).toMatch(/settings\/general/i);
    expect(execRes.warnings.join(' ')).toMatch(/storefront\/meta/i);
  });

  it('accurately reports mixed singleton outcomes when one singleton is created and the other is preserved', async () => {
    mockFs.setDocAt(`shops/${SHOP_ID}/settings`, 'general', {
      ownerUid: SHOP_ID,
      shopName: 'Already Present Settings',
      ownerName: 'Umar',
      phone: '',
      address: '',
      currency: 'PKR',
      timezone: 'Asia/Karachi',
      dateFormat: 'DD-MM-YYYY',
      language: 'English',
      expiryAlertDays: 30,
      autoBackupEnabled: true,
      lastBackupAt: '',
    });

    const payload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      settings: {
        ownerUid: SHOP_ID,
        shopName: 'Should Be Skipped',
        ownerName: '',
        phone: '',
        address: '',
        expiryAlertDays: 10,
        autoBackupEnabled: false,
        lastBackupAt: '',
      },
      storefrontMeta: {
        ownerUid: SHOP_ID,
        shopName: 'Created Storefront Meta',
        phone: '03001111111',
        address: 'Lahore',
      },
      categories: [],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(plan.singletonStatus).toEqual({
      settings: 'exists_preserve',
      storefrontMeta: 'missing_create',
    });

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(execRes.success).toBe(true);
    expect(execRes.verified).toBe(true);
    expect(execRes.singletonResults).toEqual({
      settings: 'preserved',
      storefrontMeta: 'created',
    });
    expect(execRes.preservedCollections).toEqual({ settings: 1 });
    expect(execRes.createdCollections).toEqual({ storefrontMeta: 1 });
    expect(mockFs.singletonWriteAttempts).toEqual([
      { type: 'tx.set', path: `shops/${SHOP_ID}/storefront/meta` },
    ]);
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/settings`, 'general')?.shopName).toBe(
      'Already Present Settings'
    );
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/storefront`, 'meta')?.shopName).toBe(
      'Created Storefront Meta'
    );
  });

  it('exports and restores purchaseReturns, supplierCredits (available/partial/exhausted), ownerWithdrawals, and extended supplier/purchase/adjustment fields', async () => {
    seedCompleteShopFixture();

    // Seed extended fields on supplier, purchase, purchaseItem, stockAdjustment
    mockFs.setDocAt(`shops/${SHOP_ID}/suppliers`, 'sup_1', {
      ownerUid: SHOP_ID,
      name: 'Pak Hygiene Distributors',
      phone: '03009998877',
      address: 'Shahdara, Lahore',
      totalPurchased: 2000,
      totalPaid: 1200,
      outstandingBalance: 300,
      creditBalance: 450,
      totalReturned: 800,
      totalRefundedCash: 100,
      totalCreditIssued: 600,
      totalCreditApplied: 150,
      notes: '',
    });
    mockFs.setDocAt(`shops/${SHOP_ID}/purchases`, 'pur_1', {
      ownerUid: SHOP_ID,
      purchaseNumber: 'PO-001',
      purchaseDate: '2026-03-01',
      supplierId: 'sup_1',
      supplierName: 'Pak Hygiene Distributors',
      totalAmount: 1000,
      amountPaid: 500,
      balanceDue: 300,
      creditApplied: 100,
      appliedCreditIds: ['sc_partial'],
      returnedAmount: 200,
      cashRefunded: 100,
      creditIssued: 200,
      paymentMethod: 'Cash',
      totalQuantity: 10,
      itemCount: 1,
      notes: '',
      status: 'completed',
    });
    mockFs.setDocAt(`shops/${SHOP_ID}/purchaseItems`, 'pi_1', {
      ownerUid: SHOP_ID,
      purchaseId: 'pur_1',
      purchaseDate: '2026-03-01',
      supplierId: 'sup_1',
      productId: 'prod_1',
      productName: 'LEO Baby Wipes',
      quantity: 10,
      purchasePricePerUnit: 100,
      lineTotal: 1000,
      returnedBaseQty: 2,
      returnedAmount: 200,
      status: 'completed',
    });
    mockFs.setDocAt(`shops/${SHOP_ID}/stockAdjustments`, 'adj_1', {
      ownerUid: SHOP_ID,
      productId: 'prod_1',
      productName: 'LEO Baby Wipes',
      adjustmentDate: '2026-03-13',
      adjustmentType: 'damaged',
      quantity: 1,
      unitName: 'Pack',
      unitQuantity: 1,
      conversionFactor: 1,
      baseQuantity: 1,
      unitCost: 100,
      totalCost: 100,
      batchAllocations: [{ batchId: 'batch_active', consumedBaseQty: 1, unitCostInBase: 100 }],
      reason: 'Water leak',
      notes: '',
      previousStock: 7,
      newStock: 6,
    });

    // Seed purchaseReturns (split settlement)
    mockFs.setDocAt(`shops/${SHOP_ID}/purchaseReturns`, 'pr_1', {
      ownerUid: SHOP_ID,
      returnNumber: 'PRET-001',
      returnDate: '2026-03-14',
      purchaseId: 'pur_1',
      purchaseNumber: 'PO-001',
      supplierId: 'sup_1',
      supplierName: 'Pak Hygiene Distributors',
      refundMethod: 'mixed',
      paymentMethod: 'Cash',
      totalReturnAmount: 500,
      payableReductionAmount: 100,
      cashRefundAmount: 100,
      supplierCreditAmount: 300,
      supplierCreditId: 'sc_available',
      totalBaseQuantity: 5,
      itemCount: 1,
      items: [
        {
          productId: 'prod_1',
          productName: 'LEO Baby Wipes',
          batchId: 'batch_active',
          returnedBaseQty: 5,
          unitCostInBase: 100,
          lineTotal: 500,
        },
      ],
      notes: 'Low demand split return',
      status: 'completed',
    });

    // Seed supplierCredits across all 3 lifecycle states
    mockFs.setDocAt(`shops/${SHOP_ID}/supplierCredits`, 'sc_available', {
      ownerUid: SHOP_ID,
      creditNumber: 'SCRED-001',
      creditDate: '2026-03-14',
      supplierId: 'sup_1',
      supplierName: 'Pak Hygiene Distributors',
      sourceReturnId: 'pr_1',
      sourceReturnNumber: 'PRET-001',
      sourcePurchaseId: 'pur_1',
      sourcePurchaseNumber: 'PO-001',
      originalAmount: 300,
      remainingAmount: 300,
      usedAmount: 0,
      status: 'available',
      appliedPurchaseIds: [],
      notes: '',
    });
    mockFs.setDocAt(`shops/${SHOP_ID}/supplierCredits`, 'sc_partial', {
      ownerUid: SHOP_ID,
      creditNumber: 'SCRED-002',
      creditDate: '2026-03-14',
      supplierId: 'sup_1',
      supplierName: 'Pak Hygiene Distributors',
      sourceReturnId: 'pr_1',
      sourceReturnNumber: 'PRET-001',
      sourcePurchaseId: 'pur_1',
      sourcePurchaseNumber: 'PO-001',
      originalAmount: 250,
      remainingAmount: 150,
      usedAmount: 100,
      status: 'partial',
      appliedPurchaseIds: ['pur_1'],
      notes: 'Partially used on PO-001',
    });
    mockFs.setDocAt(`shops/${SHOP_ID}/supplierCredits`, 'sc_exhausted', {
      ownerUid: SHOP_ID,
      creditNumber: 'SCRED-003',
      creditDate: '2026-03-14',
      supplierId: 'sup_1',
      supplierName: 'Pak Hygiene Distributors',
      sourceReturnId: 'pr_1',
      sourceReturnNumber: 'PRET-001',
      sourcePurchaseId: 'pur_1',
      sourcePurchaseNumber: 'PO-001',
      originalAmount: 50,
      remainingAmount: 0,
      usedAmount: 50,
      status: 'exhausted',
      appliedPurchaseIds: ['pur_1'],
      notes: 'Fully redeemed',
    });

    // Seed ownerWithdrawals (immutable)
    mockFs.setDocAt(`shops/${SHOP_ID}/ownerWithdrawals`, 'ow_1', {
      ownerUid: SHOP_ID,
      withdrawalNumber: 'OWN-001',
      withdrawalDate: '2026-03-15',
      productId: 'prod_1',
      productName: 'LEO Baby Wipes',
      quantity: 2,
      unitName: 'Pack',
      unitQuantity: 2,
      conversionFactor: 1,
      baseQuantity: 2,
      unitCost: 100,
      totalCost: 200,
      batchAllocations: [{ batchId: 'batch_active', consumedBaseQty: 2, unitCostInBase: 100 }],
      withdrawnBy: 'Umar',
      reason: 'Home personal use',
      notes: '',
      previousStock: 6,
      newStock: 4,
    });

    const exported = await buildPaginatedManualBackupPayload(SHOP_ID, {
      settings: null,
      categories: [],
      brands: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      baseLedger: {},
    });

    const payload = exported.payload as Record<string, unknown>;
    expect((payload.purchaseReturns as unknown[]).length).toBe(1);
    expect((payload.supplierCredits as unknown[]).length).toBe(3);
    expect((payload.ownerWithdrawals as unknown[]).length).toBe(1);

    // Wipe shop and restore non-destructively into empty shop
    mockFs.reset();
    const plan = await prepareBackupRestorePlan(JSON.stringify(payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });
    expect(plan.canProceed).toBe(true);

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });

    expect(execRes.success).toBe(true);
    expect(execRes.verified).toBe(true);
    expect(execRes.succeededCollections.purchaseReturns).toBe(1);
    expect(execRes.succeededCollections.supplierCredits).toBe(3);
    expect(execRes.succeededCollections.ownerWithdrawals).toBe(1);

    // Verify monotonic two-step creation->finalization on partial/exhausted credits
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/supplierCredits`, 'sc_available')).toMatchObject({
      status: 'available',
      remainingAmount: 300,
      usedAmount: 0,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/supplierCredits`, 'sc_partial')).toMatchObject({
      status: 'partial',
      remainingAmount: 150,
      usedAmount: 100,
      appliedPurchaseIds: ['pur_1'],
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/supplierCredits`, 'sc_exhausted')).toMatchObject({
      status: 'exhausted',
      remainingAmount: 0,
      usedAmount: 50,
      appliedPurchaseIds: ['pur_1'],
    });

    // Verify immutable docs (purchaseReturns & ownerWithdrawals) were created with createdAt only, no updatedAt
    const restoredReturn = mockFs.getDocAt(`shops/${SHOP_ID}/purchaseReturns`, 'pr_1');
    expect(restoredReturn?.totalReturnAmount).toBe(500);
    expect(restoredReturn?.updatedAt).toBeUndefined();
    const restoredWithdrawal = mockFs.getDocAt(`shops/${SHOP_ID}/ownerWithdrawals`, 'ow_1');
    expect(restoredWithdrawal?.totalCost).toBe(200);
    expect(restoredWithdrawal?.updatedAt).toBeUndefined();

    // Verify extended supplier, purchase, purchaseItem, stockAdjustment fields survived
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/suppliers`, 'sup_1')).toMatchObject({
      creditBalance: 450,
      totalReturned: 800,
      totalCreditIssued: 600,
      totalCreditApplied: 150,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/purchases`, 'pur_1')).toMatchObject({
      creditApplied: 100,
      appliedCreditIds: ['sc_partial'],
      returnedAmount: 200,
      cashRefunded: 100,
      creditIssued: 200,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/purchaseItems`, 'pi_1')).toMatchObject({
      returnedBaseQty: 2,
      returnedAmount: 200,
    });
    expect(mockFs.getDocAt(`shops/${SHOP_ID}/stockAdjustments`, 'adj_1')).toMatchObject({
      unitCost: 100,
      totalCost: 100,
      batchAllocations: [{ batchId: 'batch_active', consumedBaseQty: 1, unitCostInBase: 100 }],
    });
  });

  it('maintains backward compatibility when restoring a v2 backup that omits purchaseReturns, supplierCredits, and ownerWithdrawals', async () => {
    const legacyV2Payload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      timezone: 'Asia/Karachi',
      currency: 'PKR',
      categories: [{ id: 'cat_legacy', ownerUid: SHOP_ID, name: 'Legacy Cat', description: '' }],
      brands: [],
      productTemplates: [],
      suppliers: [],
      products: [],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [],
      purchaseItems: [],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    const plan = await prepareBackupRestorePlan(JSON.stringify(legacyV2Payload), {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });
    expect(plan.canProceed).toBe(true);

    const execRes = await executeBackupRestorePlan(plan, {
      shopId: SHOP_ID,
      actorUid: SHOP_ID,
      sessionRole: 'owner',
    });
    expect(execRes.success).toBe(true);
    expect(execRes.succeededCollections.categories).toBe(1);
  });

  it('rejects malformed purchaseReturns split sums and inconsistent supplierCredits math during restore validation', async () => {
    const badReturnPayload = {
      schemaVersion: 2,
      shopId: SHOP_ID,
      categories: [],
      brands: [],
      productTemplates: [],
      suppliers: [
        {
          id: 'sup_1',
          ownerUid: SHOP_ID,
          name: 'Sup 1',
          totalPurchased: 1000,
          totalPaid: 500,
          outstandingBalance: 500,
        },
      ],
      products: [
        {
          id: 'prod_1',
          ownerUid: SHOP_ID,
          name: 'Wipes',
          categoryId: 'cat_1',
          categoryName: 'Cat',
          brandId: 'br_1',
          brandName: 'Brand',
          purchasePrice: 100,
          salePrice: 200,
          wholesalePrice: 180,
          currentStock: 5,
          minStockLevel: 2,
          maxStockLevel: 50,
          profitMarginPct: 50,
          reorderLevel: 2,
          unit: 'Pack',
        },
      ],
      expenseCategories: [],
      inventoryBatches: [],
      purchases: [
        {
          id: 'pur_1',
          ownerUid: SHOP_ID,
          purchaseNumber: 'PO-1',
          purchaseDate: '2026-03-01',
          supplierId: 'sup_1',
          supplierName: 'Sup 1',
          totalAmount: 1000,
          amountPaid: 500,
          balanceDue: 500,
          paymentMethod: 'Cash',
          totalQuantity: 10,
          itemCount: 1,
          status: 'completed',
        },
      ],
      purchaseItems: [],
      purchaseReturns: [
        {
          id: 'pr_bad',
          ownerUid: SHOP_ID,
          returnNumber: 'PRET-BAD',
          returnDate: '2026-03-05',
          purchaseId: 'pur_1',
          purchaseNumber: 'PO-1',
          supplierId: 'sup_1',
          supplierName: 'Sup 1',
          refundMethod: 'mixed',
          paymentMethod: 'Cash',
          totalReturnAmount: 500,
          payableReductionAmount: 200,
          cashRefundAmount: 100,
          supplierCreditAmount: 100, // sums to 400 != 500
          totalBaseQuantity: 5,
          itemCount: 1,
          items: [{ productId: 'prod_1', returnedBaseQty: 5 }],
          status: 'completed',
        },
      ],
      sales: [],
      saleItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
    };

    await expect(
      prepareBackupRestorePlan(JSON.stringify(badReturnPayload), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/invalid purchase return refund breakdown amounts/i);

    const badCreditPayload = {
      ...badReturnPayload,
      purchaseReturns: [],
      supplierCredits: [
        {
          id: 'sc_bad',
          ownerUid: SHOP_ID,
          creditNumber: 'SCRED-BAD',
          creditDate: '2026-03-05',
          supplierId: 'sup_1',
          supplierName: 'Sup 1',
          sourceReturnId: 'pr_1',
          sourceReturnNumber: 'PRET-1',
          sourcePurchaseId: 'pur_1',
          sourcePurchaseNumber: 'PO-1',
          originalAmount: 500,
          remainingAmount: 200,
          usedAmount: 100, // 200 + 100 != 500
          status: 'partial',
          appliedPurchaseIds: ['pur_1'],
        },
      ],
    };

    await expect(
      prepareBackupRestorePlan(JSON.stringify(badCreditPayload), {
        shopId: SHOP_ID,
        actorUid: SHOP_ID,
        sessionRole: 'owner',
      })
    ).rejects.toThrow(/invalid supplier credit amounts/i);
  });
});

