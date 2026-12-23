// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Timestamp } from 'firebase/firestore';
import { SHEET_TAB_MAP } from '../../shared/googleSheetsSchema';
import type {
  Customer,
  CustomerPayment,
  InventoryBatch,
  Product,
  Sale,
  SaleItem,
  StaffCatalogItem,
  StaffMember,
  StaffSale,
} from '../types/shop';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  getDocsLog: [] as Array<{
    path: string;
    wheres: Array<{ field: string; op: string; value: unknown }>;
    orderBys: Array<{ field: string; dir: 'asc' | 'desc' }>;
    limitCount?: number;
    hasStartAfter: boolean;
    returned: number;
  }>,
  getDocPaths: [] as string[],
  beforeTxPhaseRead: null as null | ((docs: Map<string, Record<string, unknown>>) => void),
}));

vi.mock('../lib/firebase', () => ({
  auth: {
    currentUser: {
      uid: 'shop_ws_1',
      displayName: 'CareMart Owner',
      email: 'owner@caremart.test',
      getIdToken: async () => 'tok',
    },
  },
  db: { __mockDb: true },
  getStaffProvisionAuth: () => ({}),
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

vi.mock('./backgroundTaskQueue', () => ({
  enqueueSheetsBackgroundTask: vi.fn(),
}));

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(),
}));

vi.mock('./catalogProjectionService', () => ({
  scheduleCatalogProjectionSync: vi.fn(),
  syncCatalogProjectionsForProducts: vi.fn(async () => undefined),
  enqueueCatalogProjectionRetry: vi.fn(),
}));

vi.mock('./upsellCooccurrenceService', () => ({
  enqueueSaleCooccurrenceUpdate: vi.fn(),
  enqueueCooccurrenceMutationReconcile: vi.fn(),
}));

vi.mock('./auditService', () => ({
  logAuditAction: vi.fn(),
  buildBatchAuditEntry: () => null,
}));

vi.mock('firebase/firestore', () => {
  const collection = (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  });

  const doc = (parentOrDb: unknown, ...segments: string[]) => {
    if (
      parentOrDb &&
      typeof parentOrDb === 'object' &&
      (parentOrDb as { __type?: string }).__type === 'collection' &&
      segments.length === 0
    ) {
      const id = `auto_${state.autoIdSeq++}`;
      const base = (parentOrDb as { path: string }).path;
      return { __type: 'doc', id, path: `${base}/${id}` };
    }
    const path = segments.join('/');
    const parts = path.split('/');
    return { __type: 'doc', id: parts[parts.length - 1], path };
  };

  const where = (field: string, op: string, value: unknown) => ({
    __type: 'where',
    field,
    op,
    value,
  });
  const orderBy = (field: string, dir: 'asc' | 'desc' = 'asc') => ({
    __type: 'orderBy',
    field,
    dir,
  });
  const startAfter = (cursorDoc: { id: string; ref?: { path: string } }) => ({
    __type: 'startAfter',
    cursorId: cursorDoc.id,
  });
  const limit = (count: number) => ({ __type: 'limit', count });
  const documentId = () => '__name__';
  const query = (
    colRef: { __type: string; path: string },
    ...constraints: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      count?: number;
      dir?: 'asc' | 'desc';
      cursorId?: string;
    }>
  ) => ({
    __type: 'query',
    path: colRef.path,
    constraints,
  });

  const makeSnap = (docPath: string, data: Record<string, unknown> | undefined) => {
    const id = docPath.split('/').pop() || '';
    return {
      id,
      ref: { __type: 'doc', id, path: docPath },
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const applyPayload = (
    existing: Record<string, unknown> | undefined,
    payload: Record<string, unknown>
  ) => {
    const next: Record<string, unknown> = existing ? { ...existing } : {};
    for (const [k, v] of Object.entries(payload)) {
      if (v && typeof v === 'object' && '__deleteField' in v) {
        delete next[k];
      } else {
        next[k] = structuredClone(v);
      }
    }
    return next;
  };

  const getDoc = async (ref: { path: string }) => {
    state.getDocPaths.push(ref.path);
    return makeSnap(ref.path, state.docs.get(ref.path));
  };

  const getDocs = async (q: {
    path: string;
    constraints?: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      count?: number;
      dir?: 'asc' | 'desc';
      cursorId?: string;
    }>;
  }) => {
    const prefix = `${q.path}/`;
    const wheres: Array<{ field: string; op: string; value: unknown }> = [];
    const orderBys: Array<{ field: string; dir: 'asc' | 'desc' }> = [];
    for (const c of q.constraints || []) {
      if (c.__type === 'where' && c.field && c.op) {
        wheres.push({ field: c.field, op: c.op, value: c.value });
      }
      if (c.__type === 'orderBy' && c.field) {
        orderBys.push({ field: c.field, dir: c.dir || 'asc' });
      }
    }

    let matches: Array<{ snap: ReturnType<typeof makeSnap>; raw: Record<string, unknown> }> = [];
    for (const [docPath, raw] of state.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;
      let ok = true;
      for (const w of wheres) {
        const val = w.field === '__name__' ? remainder : raw[w.field];
        if (w.op === '==' && val !== w.value) ok = false;
        if (w.op === 'in' && Array.isArray(w.value) && !w.value.includes(val)) ok = false;
        if (w.op === '>' && !(typeof val === 'number' && typeof w.value === 'number' && val > w.value)) {
          ok = false;
        }
        if (w.op === '>=' && !(String(val ?? '') >= String(w.value ?? ''))) ok = false;
        if (w.op === '<=' && !(String(val ?? '') <= String(w.value ?? ''))) ok = false;
        if (!ok) break;
      }
      if (ok) {
        matches.push({ snap: makeSnap(docPath, raw), raw });
      }
    }

    if (orderBys.length > 0) {
      matches.sort((a, b) => {
        for (const ob of orderBys) {
          const av = ob.field === '__name__' ? a.snap.id : a.raw[ob.field];
          const bv = ob.field === '__name__' ? b.snap.id : b.raw[ob.field];
          let cmp = 0;
          if (typeof av === 'number' && typeof bv === 'number') {
            cmp = av - bv;
          } else {
            cmp = String(av ?? '').localeCompare(String(bv ?? ''));
          }
          if (cmp !== 0) return ob.dir === 'desc' ? -cmp : cmp;
        }
        return 0;
      });
    }

    const startAfterC = (q.constraints || []).find((c) => c.__type === 'startAfter');
    if (startAfterC?.cursorId) {
      const idx = matches.findIndex((m) => m.snap.id === startAfterC.cursorId);
      matches = idx >= 0 ? matches.slice(idx + 1) : [];
    }

    const limitC = (q.constraints || []).find((c) => c.__type === 'limit');
    const sliced = (limitC?.count !== undefined ? matches.slice(0, limitC.count) : matches).map(
      (m) => m.snap
    );
    state.getDocsLog.push({
      path: q.path,
      wheres,
      orderBys,
      limitCount: limitC?.count,
      hasStartAfter: Boolean(startAfterC),
      returned: sliced.length,
    });
    return {
      empty: sliced.length === 0,
      size: sliced.length,
      docs: sliced,
    };
  };

  const runTransaction = async (_db: unknown, updateFn: (tx: unknown) => Promise<unknown>) => {
    if (state.beforeTxPhaseRead) {
      const hook = state.beforeTxPhaseRead;
      state.beforeTxPhaseRead = null;
      hook(state.docs);
    }
    const ops: Array<() => void> = [];
    const tx = {
      get: async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path)),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => state.docs.set(ref.path, applyPayload(undefined, data)));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        ops.push(() => {
          const cur = state.docs.get(ref.path);
          if (!cur) throw new Error(`Missing doc for update: ${ref.path}`);
          state.docs.set(ref.path, applyPayload(cur, patch));
        });
      },
      delete: (ref: { path: string }) => {
        ops.push(() => state.docs.delete(ref.path));
      },
    };
    const result = await updateFn(tx);
    for (const op of ops) op();
    return result;
  };

  const writeBatch = () => {
    const ops: Array<() => void> = [];
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => state.docs.set(ref.path, applyPayload(undefined, data)));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        ops.push(() => {
          const cur = state.docs.get(ref.path) || {};
          state.docs.set(ref.path, applyPayload(cur, patch));
        });
      },
      delete: (ref: { path: string }) => {
        ops.push(() => state.docs.delete(ref.path));
      },
      commit: async () => {
        for (const op of ops) op();
      },
    };
  };

  return {
    collection,
    deleteDoc: async (ref: { path: string }) => {
      state.docs.delete(ref.path);
    },
    deleteField: () => ({ __deleteField: true }),
    doc,
    documentId,
    getDoc,
    getDocs,
    limit,
    orderBy,
    query,
    runTransaction,
    serverTimestamp: () => ({ __serverTimestamp: true, seconds: 1796119200, nanoseconds: 0 }),
    setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
      state.docs.set(ref.path, applyPayload(undefined, data));
    },
    startAfter,
    updateDoc: async (ref: { path: string }, patch: Record<string, unknown>) => {
      const cur = state.docs.get(ref.path);
      if (!cur) throw new Error(`Missing doc for updateDoc: ${ref.path}`);
      state.docs.set(ref.path, applyPayload(cur, patch));
    },
    where,
    writeBatch,
  };
});

import {
  createCustomer,
  deleteCustomer,
  recordCustomerPayment,
  updateCustomer,
} from './customerService';
import { mapCustomerPaymentsRows, mapCustomersRows } from './googleSheetsMapper';
import { cancelSale, createSale, editSale } from './salesService';
import { createStaffSale, reconcileStaffSaleToOwnerLedger } from './staffService';
import { computeDashboardSummary } from '../utils/analytics';
import {
  getKarachiDateIso,
  validateOptionalCustomerWhatsapp,
  validateRequiredCustomerPhone,
} from '../utils/formatters';
import {
  validateSaleLineForSaleType,
  validateWholesaleMoqAndMultiple,
} from '../utils/packaging';
import { buildReportData } from '../utils/reports';

const SHOP_ID = 'shop_ws_1';

const mockTs = (iso: string): Timestamp =>
  ({
    seconds: Math.floor(new Date(iso).getTime() / 1000),
    nanoseconds: 0,
    toDate: () => new Date(iso),
  }) as unknown as Timestamp;

function seedProductWithPackaging(overrides: Partial<Product> = {}): Product {
  const id = overrides.id || 'prod_ws_1';
  const prod: Product = {
    id,
    ownerUid: SHOP_ID,
    name: 'Diaper Jumbo Pack',
    categoryId: 'cat_1',
    categoryName: 'Baby Care',
    brandId: 'br_1',
    brandName: 'CareDry',
    purchasePrice: 800,
    salePrice: 1200,
    wholesalePrice: 1000,
    wholesaleMinQty: 3,
    wholesaleMultipleQty: 3,
    currentStock: 120,
    minStockLevel: 5,
    maxStockLevel: 500,
    unit: 'Pack',
    baseUnit: 'Pack',
    packagingUnits: [
      {
        unitName: 'Carton',
        conversionQty: 6,
        containsQty: 6,
        parentUnitName: 'Pack',
        allowPurchase: true,
        allowSale: true,
        purchasePrice: 4800,
        salePrice: 7000,
        wholesalePrice: 5800,
        wholesaleMinQty: 2,
        wholesaleMultipleQty: 1,
      },
    ],
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    expiryDate: '',
    profitMarginPct: 33.3,
    isActive: true,
    ...overrides,
  };

  state.docs.set(`shops/${SHOP_ID}/products/${id}`, prod as unknown as Record<string, unknown>);
  state.docs.set(`shops/${SHOP_ID}/inventoryBatches/batch_${id}`, {
    ownerUid: SHOP_ID,
    productId: id,
    productName: prod.name,
    purchaseId: 'po_1',
    purchaseNumber: 'PO-001',
    purchaseDate: '2026-11-01',
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    initialBaseQty: prod.currentStock,
    remainingBaseQty: prod.currentStock,
    unitCostInBase: prod.purchasePrice,
    expiryDate: '',
    status: 'active',
  } satisfies Omit<InventoryBatch, 'id'> as unknown as Record<string, unknown>);

  const staffItem: StaffCatalogItem = {
    id,
    ownerUid: SHOP_ID,
    productId: id,
    name: prod.name,
    categoryName: prod.categoryName,
    brandName: prod.brandName,
    salePrice: prod.salePrice,
    wholesalePrice: prod.wholesalePrice,
    wholesaleMinQty: prod.wholesaleMinQty,
    wholesaleMultipleQty: prod.wholesaleMultipleQty,
    currentStock: prod.currentStock,
    unit: prod.unit,
    baseUnit: prod.baseUnit,
    packagingUnits: prod.packagingUnits?.map((u) => ({
      unitName: u.unitName,
      conversionQty: u.conversionQty,
      allowSale: u.allowSale,
      salePrice: u.salePrice,
      wholesalePrice: u.wholesalePrice,
      wholesaleMinQty: u.wholesaleMinQty,
      wholesaleMultipleQty: u.wholesaleMultipleQty,
      isDefaultSale: u.isDefaultSale,
    })),
    isActive: true,
    allowedStaffUids: ['staff_auth_ws'],
  };
  state.docs.set(`shops/${SHOP_ID}/staffCatalog/${id}`, staffItem as unknown as Record<string, unknown>);
  return prod;
}

const STAFF_MEMBER: StaffMember = {
  id: 'staff_ws_1',
  ownerUid: SHOP_ID,
  shopId: SHOP_ID,
  shopCode: 'SHWS',
  name: 'Bilal Cashier',
  phone: '03001112233',
  username: 'bilal',
  usernameLower: 'bilal',
  authUid: 'staff_auth_ws',
  loginVersion: 1,
  role: 'sales_staff',
  isActive: true,
  permissions: {
    canAddSales: true,
    canViewOwnSales: true,
    canViewStock: true,
  },
};

describe('Wholesale + Retail Sales, Packaging Rules & Customer Receivables', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.getDocsLog = [];
    state.getDocPaths = [];
    state.beforeTxPhaseRead = null;
  });

  it('enforces wholesale price (no fallback to retail), min qty, and multiple qty per unit level', () => {
    const withRules = seedProductWithPackaging();
    const missingWholesale = seedProductWithPackaging({
      id: 'prod_no_ws',
      name: 'Baby Cream',
      wholesalePrice: 0,
      wholesaleMinQty: undefined,
      wholesaleMultipleQty: undefined,
      packagingUnits: [
        {
          unitName: 'Box',
          conversionQty: 10,
          allowPurchase: true,
          allowSale: true,
          purchasePrice: 1500,
          salePrice: 2000,
          wholesalePrice: 0,
        },
      ],
    });

    // Retail ignores wholesale rules
    expect(validateSaleLineForSaleType(withRules, 'Pack', 1, 'retail')).toMatchObject({
      valid: true,
      meta: { unitPrice: 1200 },
    });

    // Wholesale requires wholesalePrice > 0 (zero fallback to retail salePrice)
    const noWsRes = validateSaleLineForSaleType(missingWholesale, 'Pack', 1, 'wholesale');
    expect(noWsRes.valid).toBe(false);
    if (!noWsRes.valid) expect(noWsRes.error).toMatch(/Wholesale price is missing or zero/i);

    const noWsBoxRes = validateSaleLineForSaleType(missingWholesale, 'Box', 1, 'wholesale');
    expect(noWsBoxRes.valid).toBe(false);
    if (!noWsBoxRes.valid) expect(noWsBoxRes.error).toMatch(/Wholesale price is missing or zero/i);

    // Base unit min=3, multiple=3
    const belowMin = validateSaleLineForSaleType(withRules, 'Pack', 2, 'wholesale');
    expect(belowMin.valid).toBe(false);
    if (!belowMin.valid) expect(belowMin.error).toMatch(/minimum wholesale quantity/i);

    const badMult = validateSaleLineForSaleType(withRules, 'Pack', 4, 'wholesale');
    expect(badMult.valid).toBe(false);
    if (!badMult.valid) expect(badMult.error).toMatch(/multiples of 3/i);

    expect(validateSaleLineForSaleType(withRules, 'Pack', 6, 'wholesale')).toMatchObject({
      valid: true,
      meta: { unitPrice: 1000, conversionQty: 1 },
    });

    // Carton level min=2, multiple=1
    const cartonLow = validateSaleLineForSaleType(withRules, 'Carton', 1, 'wholesale');
    expect(cartonLow.valid).toBe(false);
    expect(validateSaleLineForSaleType(withRules, 'Carton', 2, 'wholesale')).toMatchObject({
      valid: true,
      meta: { unitPrice: 5800, conversionQty: 6 },
    });
  });

  it('tracks credit wholesale sales, credit limits, FIFO/targeted payments, idempotency, edit/cancel locks, and unpaid cancel rollback', async () => {
    seedProductWithPackaging();
    const custId = await createCustomer(SHOP_ID, {
      name: 'Al-Noor Pharmacy',
      phone: '03211234567',
      address: 'Main Market',
      creditLimit: 10000,
    });

    // Unpaid/partial sale requires a customer
    await expect(
      createSale(SHOP_ID, {
        saleDate: '2026-12-01',
        saleType: 'wholesale',
        paymentMethod: 'Cash',
        paymentMode: 'unpaid',
        notes: 'Missing customer',
        items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
      })
    ).rejects.toThrow(/select a customer/i);

    // Sale #1: Wholesale 6 packs @ 1000 = 6000, Paid 1000, Balance Due 5000
    const sale1Id = await createSale(SHOP_ID, {
      saleDate: '2026-12-01',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'partial',
      amountPaid: 1000,
      notes: 'Invoice 1',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 6, salePricePerUnit: 1000 }],
    });

    // Sale #2: Wholesale 6 packs @ 1000 = 6000, Unpaid -> exceeds creditLimit 10000 (5000 + 6000 = 11000)
    await expect(
      createSale(SHOP_ID, {
        saleDate: '2026-12-02',
        saleType: 'wholesale',
        paymentMethod: 'Cash',
        customerId: custId,
        paymentMode: 'unpaid',
        notes: 'Exceeds limit',
        items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 6, salePricePerUnit: 1000 }],
      })
    ).rejects.toThrow(/credit limit/i);

    // Sale #2 valid: 3 packs @ 1000 = 3000 unpaid (total outstanding = 8000 <= 10000)
    const sale2Id = await createSale(SHOP_ID, {
      saleDate: '2026-12-02',
      saleType: 'wholesale',
      paymentMethod: 'Online',
      customerId: custId,
      paymentMode: 'unpaid',
      notes: 'Invoice 2',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });

    const custAfterSales = state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as unknown as Customer;
    expect(custAfterSales.totalBilled).toBe(9000);
    expect(custAfterSales.totalPaid).toBe(1000);
    expect(custAfterSales.outstandingBalance).toBe(8000);

    // Cannot delete customer with non-zero history/balance
    await expect(deleteCustomer(SHOP_ID, custId)).rejects.toThrow(/Cannot delete customer/i);

    // Overpayment rejected
    await expect(
      recordCustomerPayment(SHOP_ID, {
        customerId: custId,
        paymentDate: '2026-12-03',
        amount: 9000,
        paymentMethod: 'Cash',
      })
    ).rejects.toThrow(/exceed customer outstanding balance/i);

    // FIFO payment of 6500 settles Sale #1 (5000 due) completely + 1500 of Sale #2 (leaving 1500 due)
    const pay1Id = await recordCustomerPayment(SHOP_ID, {
      customerId: custId,
      paymentDate: '2026-12-03',
      amount: 6500,
      paymentMethod: 'Online',
      notes: 'Bank transfer',
      clientRequestId: 'fifo_req_1',
    });
    // Idempotent duplicate clientRequestId returns same payment ID without double-applying
    const pay1DupId = await recordCustomerPayment(SHOP_ID, {
      customerId: custId,
      paymentDate: '2026-12-03',
      amount: 6500,
      paymentMethod: 'Online',
      clientRequestId: 'fifo_req_1',
    });
    expect(pay1DupId).toBe(pay1Id);

    const s1AfterPay = {
      id: sale1Id,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${sale1Id}`) as Record<string, unknown>),
    } as unknown as Sale;
    const s2AfterPay = {
      id: sale2Id,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${sale2Id}`) as Record<string, unknown>),
    } as unknown as Sale;
    const custAfterFifo = state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as unknown as Customer;

    expect(s1AfterPay.paymentStatus).toBe('paid');
    expect(s1AfterPay.balanceDue).toBe(0);
    expect(s2AfterPay.paymentStatus).toBe('unpaid');
    expect(s2AfterPay.amountPaid).toBe(1500);
    expect(s2AfterPay.balanceDue).toBe(1500);
    expect(custAfterFifo.totalPaid).toBe(7500);
    expect(custAfterFifo.outstandingBalance).toBe(1500);

    // Edit & cancel blocked on Sale #2 because CustomerPayment allocations exist
    await expect(
      editSale(SHOP_ID, s2AfterPay, [], {
        saleDate: '2026-12-02',
        paymentMethod: 'Cash',
        notes: 'Try edit',
        items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
      })
    ).rejects.toThrow(/payments have already been collected/i);
    await expect(cancelSale(SHOP_ID, s2AfterPay)).rejects.toThrow(/payments have already been collected/i);

    // Targeted payment settles remaining 1500 on Sale #2
    await recordCustomerPayment(SHOP_ID, {
      customerId: custId,
      paymentDate: '2026-12-04',
      amount: 1500,
      paymentMethod: 'Cash',
      saleId: sale2Id,
    });
    expect((state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as unknown as Customer).outstandingBalance).toBe(0);

    // Unpaid credit Sale #3 with ZERO collected payments CAN be cancelled and rolls back customer totals cleanly
    const sale3Id = await createSale(SHOP_ID, {
      saleDate: '2026-12-05',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'unpaid',
      notes: 'Wrong credit bill',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });
    const s3Doc = {
      id: sale3Id,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${sale3Id}`) as Record<string, unknown>),
    } as unknown as Sale;
    await cancelSale(SHOP_ID, s3Doc);

    const custAfterCancel = state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as unknown as Customer;
    expect(custAfterCancel.totalBilled).toBe(9000);
    expect(custAfterCancel.outstandingBalance).toBe(0);
    expect((state.docs.get(`shops/${SHOP_ID}/sales/${sale3Id}`) as unknown as Sale).status).toBe('cancelled');
  });

  it('locks staff wholesale prices from staffCatalog and reconciles saleType + wholesale metrics into owner ledger', async () => {
    seedProductWithPackaging();

    // Staff sale in wholesale mode uses locked wholesale catalog price (5800 per Carton) even for Carton qty=2
    const staffSaleId = await createStaffSale(SHOP_ID, STAFF_MEMBER, {
      saleDate: '2026-12-05',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      notes: 'Staff wholesale order',
      items: [{ productId: 'prod_ws_1', unitName: 'Carton', conversionFactor: 6, quantity: 2 }],
    });

    const savedStaffSale = {
      id: staffSaleId,
      ...(state.docs.get(`shops/${SHOP_ID}/staffSales/${staffSaleId}`) as Record<string, unknown>),
    } as unknown as StaffSale;

    expect(savedStaffSale.saleType).toBe('wholesale');
    expect(savedStaffSale.totalAmount).toBe(11600); // 2 * 5800 wholesale Carton price (NOT 7000 retail!)
    expect(savedStaffSale.totalQuantity).toBe(12); // 2 Cartons * 6 = 12 Packs
    expect(savedStaffSale.items[0].salePricePerUnit).toBe(5800);

    // Reconcile into owner Sales & SaleItems ledger with FIFO costing
    await reconcileStaffSaleToOwnerLedger(SHOP_ID, savedStaffSale);
    const syncedSale = state.docs.get(`shops/${SHOP_ID}/sales/${staffSaleId}`) as unknown as Sale;
    expect(syncedSale.saleType).toBe('wholesale');
    expect(syncedSale.totalAmount).toBe(11600);
    expect(syncedSale.totalCost).toBe(9600); // 12 Packs * 800 FIFO batch cost
    expect(syncedSale.totalProfit).toBe(2000);
  });

  it('separates retail vs wholesale analytics/reports, never double-counts customerPayments as revenue, and maps 16 sheet tabs cleanly', () => {
    const todayIso = getKarachiDateIso();
    const products = [seedProductWithPackaging()];
    const sales: Sale[] = [
      {
        id: 's_ret',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-R1',
        saleDate: todayIso,
        saleDateTime: '05-12-2026 10:00',
        saleType: 'retail',
        paymentMethod: 'Cash',
        amountPaid: 1200,
        balanceDue: 0,
        paymentStatus: 'paid',
        totalAmount: 1200,
        totalCost: 800,
        totalProfit: 400,
        totalQuantity: 1,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 's_ws',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-W1',
        saleDate: todayIso,
        saleDateTime: '05-12-2026 11:00',
        saleType: 'wholesale',
        customerId: 'cust_1',
        customerName: 'Wholesale Buyer',
        paymentMethod: 'Online',
        amountPaid: 4000,
        balanceDue: 2000,
        paymentStatus: 'partial',
        totalAmount: 6000,
        totalCost: 4800,
        totalProfit: 1200,
        totalQuantity: 6,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
    ];
    const saleItems: SaleItem[] = [
      {
        id: 'si_ret',
        ownerUid: SHOP_ID,
        saleId: 's_ret',
        saleDate: todayIso,
        saleType: 'retail',
        productId: 'prod_ws_1',
        productName: 'Diaper Jumbo Pack',
        categoryId: 'cat_1',
        categoryName: 'Baby Care',
        brandId: 'br_1',
        brandName: 'CareDry',
        quantity: 1,
        salePricePerUnit: 1200,
        purchasePriceAtSale: 800,
        lineTotal: 1200,
        lineCost: 800,
        lineProfit: 400,
        status: 'completed',
      },
      {
        id: 'si_ws',
        ownerUid: SHOP_ID,
        saleId: 's_ws',
        saleDate: todayIso,
        saleType: 'wholesale',
        productId: 'prod_ws_1',
        productName: 'Diaper Jumbo Pack',
        categoryId: 'cat_1',
        categoryName: 'Baby Care',
        brandId: 'br_1',
        brandName: 'CareDry',
        quantity: 6,
        salePricePerUnit: 1000,
        purchasePriceAtSale: 800,
        lineTotal: 6000,
        lineCost: 4800,
        lineProfit: 1200,
        status: 'completed',
      },
    ];
    const customers: Customer[] = [
      {
        id: 'cust_1',
        ownerUid: SHOP_ID,
        name: 'Wholesale Buyer',
        phone: '03001111111',
        address: 'Lahore',
        creditLimit: 25000,
        totalBilled: 6000,
        totalPaid: 4000,
        outstandingBalance: 2000,
        notes: '',
        isActive: true,
        createdAt: mockTs('2026-12-01T10:00:00Z'),
        updatedAt: mockTs('2026-12-05T11:00:00Z'),
      },
    ];
    const customerPayments: CustomerPayment[] = [
      {
        id: 'pay_cust_1',
        ownerUid: SHOP_ID,
        paymentNumber: 'CP-001',
        paymentDate: todayIso,
        customerId: 'cust_1',
        customerName: 'Wholesale Buyer',
        amount: 3000,
        paymentMethod: 'Cash',
        saleId: 's_ws',
        saleNumber: 'SL-W1',
        allocations: [{ saleId: 's_ws', saleNumber: 'SL-W1', amountApplied: 3000 }],
        notes: 'Partial settlement',
        createdAt: mockTs('2026-12-05T12:00:00Z'),
      },
    ];

    const summary = computeDashboardSummary(products, sales, saleItems, [], [], null, {
      customers,
      customerPayments,
    });
    // Revenue = 1200 + 6000 = 7200 (NEVER + 3000 from customerPayments!)
    expect(summary.overallRevenue).toBe(7200);
    expect(summary.overallGrossProfit).toBe(1600);
    expect(summary.retailSales).toBe(1200);
    expect(summary.retailProfit).toBe(400);
    expect(summary.wholesaleSales).toBe(6000);
    expect(summary.wholesaleProfit).toBe(1200);
    expect(summary.totalCustomerReceivables).toBe(2000);
    expect(summary.totalCustomerCollections).toBe(3000);

    const pnlReport = buildReportData('profit_loss', {
      fromDate: todayIso,
      toDate: todayIso,
      settings: null,
      products,
      sales,
      saleItems,
      purchases: [],
      expenses: [],
      stockMovements: [],
      customers,
      customerPayments,
    });
    expect(pnlReport.summaryLines.find((l) => l.label === 'Revenue')?.value).toContain('7,200');
    expect(
      pnlReport.rows.some(
        (r) => String(r[0]).includes('Retail Sales Revenue') && String(r[1]).includes('1,200')
      )
    ).toBe(true);
    expect(
      pnlReport.rows.some(
        (r) => String(r[0]).includes('Wholesale Sales Revenue') && String(r[1]).includes('6,000')
      )
    ).toBe(true);

    const receivablesReport = buildReportData('customer_receivables', {
      fromDate: todayIso,
      toDate: todayIso,
      settings: null,
      products,
      sales,
      saleItems,
      purchases: [],
      expenses: [],
      stockMovements: [],
      customers,
      customerPayments,
    });
    expect(receivablesReport.rows[0][0]).toBe('Wholesale Buyer');
    expect(receivablesReport.rows[0][5]).toBe(2000);
    expect(receivablesReport.rows[0][6]).toBe(3000);

    const customerSheetRows = mapCustomersRows(customers, sales, customerPayments);
    expect(customerSheetRows[0]).toHaveLength(SHEET_TAB_MAP['Customers'].headers.length);
    const paymentSheetRows = mapCustomerPaymentsRows(customerPayments);
    expect(paymentSheetRows[0]).toHaveLength(SHEET_TAB_MAP['Customer Payments'].headers.length);
  });

  it('settles >50 and >100 open invoices FIFO without 50-invoice cap, filters paid/cancelled via indexed query, and stays idempotent on chunk retries', async () => {
    const custId = await createCustomer(SHOP_ID, {
      name: 'High Volume Distributor',
      phone: '03009876543',
      address: 'Wholesale Market',
    });

    // Seed 105 open invoices (1000 each = 105,000), plus 10 paid and 5 cancelled bills
    for (let i = 1; i <= 105; i += 1) {
      const day = String(((i - 1) % 28) + 1).padStart(2, '0');
      const month = i <= 28 ? '09' : i <= 56 ? '10' : i <= 84 ? '11' : '12';
      state.docs.set(`shops/${SHOP_ID}/sales/open_${String(i).padStart(3, '0')}`, {
        ownerUid: SHOP_ID,
        saleNumber: `SL-${String(i).padStart(4, '0')}`,
        saleDate: `2026-${month}-${day}`,
        saleType: 'wholesale',
        customerId: custId,
        customerName: 'High Volume Distributor',
        paymentMethod: 'Cash',
        totalAmount: 1000,
        amountPaid: 0,
        balanceDue: 1000,
        paymentStatus: 'unpaid',
        status: 'completed',
      });
    }
    for (let i = 1; i <= 10; i += 1) {
      state.docs.set(`shops/${SHOP_ID}/sales/paid_${i}`, {
        ownerUid: SHOP_ID,
        saleNumber: `SL-P${i}`,
        saleDate: '2026-08-01',
        customerId: custId,
        totalAmount: 500,
        amountPaid: 500,
        balanceDue: 0,
        paymentStatus: 'paid',
        status: 'completed',
      });
    }
    for (let i = 1; i <= 5; i += 1) {
      state.docs.set(`shops/${SHOP_ID}/sales/canc_${i}`, {
        ownerUid: SHOP_ID,
        saleNumber: `SL-C${i}`,
        saleDate: '2026-08-02',
        customerId: custId,
        totalAmount: 500,
        amountPaid: 0,
        balanceDue: 0,
        paymentStatus: 'paid',
        status: 'cancelled',
      });
    }
    state.docs.set(`shops/${SHOP_ID}/customers/${custId}`, {
      ...(state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as Record<string, unknown>),
      totalBilled: 110000,
      totalPaid: 5000,
      outstandingBalance: 105000,
    });

    state.getDocsLog = [];
    // Pay 105,000 across all 105 open invoices -> splits into <=100-allocation atomic chunks
    const primaryPayId = await recordCustomerPayment(SHOP_ID, {
      customerId: custId,
      paymentDate: '2026-12-10',
      amount: 105000,
      paymentMethod: 'Online',
      clientRequestId: 'bulk_pay_105',
    });

    // Verify indexed query used balanceDue > 0 (paid & cancelled docs excluded from server results)
    const openSalesQuery = state.getDocsLog.find((l) => l.path === `shops/${SHOP_ID}/sales`);
    expect(openSalesQuery?.wheres).toContainEqual({ field: 'balanceDue', op: '>', value: 0 });
    expect(openSalesQuery?.returned).toBe(105);

    // Every open invoice should be settled to paid
    for (let i = 1; i <= 105; i += 1) {
      const s = state.docs.get(`shops/${SHOP_ID}/sales/open_${String(i).padStart(3, '0')}`) as unknown as Sale;
      expect(s.balanceDue).toBe(0);
      expect(s.paymentStatus).toBe('paid');
    }

    const custFinal = state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as unknown as Customer;
    expect(custFinal.outstandingBalance).toBe(0);
    expect(custFinal.totalPaid).toBe(110000);

    // Two CustomerPayment documents created: 100 allocations + 5 allocations (matching rule limit <= 100)
    const paymentDocs = Array.from(state.docs.entries())
      .filter(([k]) => k.startsWith(`shops/${SHOP_ID}/customerPayments/`))
      .map(([, v]) => v as unknown as CustomerPayment);
    expect(paymentDocs).toHaveLength(2);
    expect(paymentDocs.map((p) => p.allocations?.length).sort((a, b) => (b || 0) - (a || 0))).toEqual([100, 5]);

    // Deterministic clientRequestId replay does not double-apply when primary payment exists
    state.docs.set(`shops/${SHOP_ID}/customers/${custId}`, {
      ...(state.docs.get(`shops/${SHOP_ID}/customers/${custId}`) as Record<string, unknown>),
      outstandingBalance: 500,
    });
    const replayId = await recordCustomerPayment(SHOP_ID, {
      customerId: custId,
      paymentDate: '2026-12-10',
      amount: 100000,
      paymentMethod: 'Online',
      clientRequestId: 'bulk_pay_105',
    });
    expect(replayId).toBe(primaryPayId);
  });

  it('blocks concurrent TOCTOU race between CustomerPayment and editSale / cancelSale inside transaction', async () => {
    seedProductWithPackaging();
    const custId = await createCustomer(SHOP_ID, {
      name: 'Concurrent Pharmacy',
      phone: '03001234567',
      address: 'Mall Road',
    });

    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-01',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'unpaid',
      notes: 'Unpaid bill',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });

    const staleSaleSnapshot = {
      id: saleId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as Record<string, unknown>),
    } as unknown as Sale;

    // Simulate a payment committed right after hasCollectedPaymentsForSale passes & before editSale tx reads liveSale
    state.beforeTxPhaseRead = (docs) => {
      const cur = docs.get(`shops/${SHOP_ID}/sales/${saleId}`)!;
      docs.set(`shops/${SHOP_ID}/sales/${saleId}`, {
        ...cur,
        amountPaid: 1000,
        balanceDue: 2000,
        paymentStatus: 'partial',
      });
    };

    await expect(
      editSale(SHOP_ID, staleSaleSnapshot, [], {
        saleDate: '2026-12-01',
        saleType: 'wholesale',
        paymentMethod: 'Cash',
        customerId: custId,
        paymentMode: 'unpaid',
        notes: 'Stale edit',
        items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 6, salePricePerUnit: 1000 }],
      })
    ).rejects.toThrow(/changed concurrently/i);

    // Same concurrency guard for cancelSale
    state.beforeTxPhaseRead = (docs) => {
      const cur = docs.get(`shops/${SHOP_ID}/sales/${saleId}`)!;
      docs.set(`shops/${SHOP_ID}/sales/${saleId}`, {
        ...cur,
        amountPaid: 1500,
        balanceDue: 1500,
        paymentStatus: 'partial',
      });
    };

    await expect(cancelSale(SHOP_ID, staleSaleSnapshot)).rejects.toThrow(/changed concurrently/i);
    const liveSaleAfterAbort = state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as unknown as Sale;
    expect(liveSaleAfterAbort.status).toBe('completed');
  });

  it('requires valid customer phone for partial/unpaid sales (create & edit) while keeping paid walk-in sales phone-optional', async () => {
    seedProductWithPackaging();
    const custWithoutPhoneId = await createCustomer(SHOP_ID, {
      name: 'No Phone Customer',
      phone: '',
      address: 'Lahore',
    });
    const custWithPhoneId = await createCustomer(SHOP_ID, {
      name: 'Valid Phone Customer',
      phone: '03217778899',
      address: 'Karachi',
    });

    // Helper checks
    expect(validateRequiredCustomerPhone('', '')).toMatch(/required/i);
    expect(validateRequiredCustomerPhone('123', '')).toMatch(/valid/i);
    expect(validateRequiredCustomerPhone('', '03001234567')).toBeNull();
    expect(validateOptionalCustomerWhatsapp('')).toBeNull();
    expect(validateOptionalCustomerWhatsapp('abc')).toMatch(/valid/i);

    // 1) Paid walk-in sale succeeds with no customer & no phone
    const paidWalkinId = await createSale(SHOP_ID, {
      saleDate: '2026-12-06',
      saleType: 'retail',
      paymentMethod: 'Cash',
      paymentMode: 'paid',
      notes: 'Walk-in cash',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 1, salePricePerUnit: 1200 }],
    });
    expect(paidWalkinId).toBeTruthy();

    // 2) Unpaid sale fails if neither sale WhatsApp nor customer.phone is valid
    await expect(
      createSale(SHOP_ID, {
        saleDate: '2026-12-06',
        saleType: 'wholesale',
        paymentMethod: 'Cash',
        customerId: custWithoutPhoneId,
        paymentMode: 'unpaid',
        notes: 'Missing phone',
        items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
      })
    ).rejects.toThrow(/phone|WhatsApp/i);

    // 3) Partial sale succeeds when customer.phone is valid even if sale.customerWhatsapp is omitted
    const creditSaleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-06',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custWithPhoneId,
      paymentMode: 'partial',
      amountPaid: 500,
      notes: 'Has profile phone',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });

    // 4) Edit sale to unpaid customer without phone rejects unless customerWhatsapp is provided
    const creditSale = {
      id: creditSaleId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${creditSaleId}`) as Record<string, unknown>),
    } as unknown as Sale;
    await expect(
      editSale(SHOP_ID, creditSale, [], {
        saleDate: '2026-12-06',
        saleType: 'wholesale',
        paymentMethod: 'Cash',
        customerId: custWithoutPhoneId,
        paymentMode: 'unpaid',
        notes: 'Reassign without phone',
        items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
      })
    ).rejects.toThrow(/phone|WhatsApp/i);

    // Providing customerWhatsapp directly on edit succeeds
    await editSale(SHOP_ID, creditSale, [], {
      saleDate: '2026-12-06',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custWithoutPhoneId,
      paymentMode: 'unpaid',
      customerWhatsapp: '+92 300 5556677',
      notes: 'Reassign with sale WhatsApp',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });
    expect(
      (state.docs.get(`shops/${SHOP_ID}/sales/${creditSaleId}`) as unknown as Sale).customerWhatsapp
    ).toBe('+923005556677');
  });

  it('prevents duplicate customer creation/update by normalized WhatsApp number using bounded indexed queries without full collection scan', async () => {
    for (let i = 1; i <= 25; i += 1) {
      state.docs.set(`shops/${SHOP_ID}/customers/c_${i}`, {
        ownerUid: SHOP_ID,
        name: `Existing Shop ${i}`,
        phone: `0300111${String(i).padStart(4, '0')}`,
        phoneNormalized: `+92300111${String(i).padStart(4, '0')}`,
        address: '',
        totalBilled: 0,
        totalPaid: 0,
        outstandingBalance: 0,
      });
    }

    state.getDocsLog = [];
    const targetId = await createCustomer(SHOP_ID, {
      name: 'Medplus Store',
      phone: '03001234567',
      address: 'Lahore',
    });

    // Verify bounded queries (phoneNormalized == +92... limit(5) and phone in candidates limit(10)), NOT unbounded full scan returning 25 docs
    const custQueries = state.getDocsLog.filter((q) => q.path === `shops/${SHOP_ID}/customers`);
    expect(custQueries).toHaveLength(2);
    expect(custQueries[0].limitCount).toBe(5);
    expect(custQueries[0].wheres.some((w) => w.field === 'phoneNormalized' && w.op === '==')).toBe(true);
    expect(custQueries[1].limitCount).toBe(10);
    expect(custQueries[1].wheres.some((w) => w.field === 'phone' && w.op === 'in')).toBe(true);

    // Same WhatsApp in different format blocked cleanly even when customer name differs
    await expect(
      createCustomer(SHOP_ID, {
        name: 'Different Name Pharmacy',
        phone: '+92 300-1234567',
        address: 'Karachi',
      })
    ).rejects.toThrow(/already exists/i);

    // Same customer name with a distinct WhatsApp number IS allowed (dedupe key is normalized WhatsApp, not name)
    const otherId = await createCustomer(SHOP_ID, {
      name: 'Medplus Store',
      phone: '03002223333',
      address: 'Islamabad',
    });
    expect(otherId).toBeTruthy();

    await expect(
      updateCustomer(SHOP_ID, otherId, {
        name: 'Medplus Store Branch 2',
        phone: '0300 1234567',
        address: 'Islamabad',
      })
    ).rejects.toThrow(/already exists/i);

    // Passed existingCustomers option detects normalized WhatsApp duplicates in O(n) memory without extra queries
    state.getDocsLog = [];
    await expect(
      createCustomer(
        SHOP_ID,
        { name: 'Another Store', phone: '+92 300 1234567', address: '' },
        { existingCustomers: [{ id: targetId, name: 'Medplus Store', phone: '+923001234567' }] }
      )
    ).rejects.toThrow(/already exists/i);
    expect(state.getDocsLog).toHaveLength(0);
  });

  it('short-circuits hasCollectedPaymentsForSale on unpaid bills and uses targeted + paginated lookups without full payment dump', async () => {
    seedProductWithPackaging();
    const custId = await createCustomer(SHOP_ID, {
      name: 'Fast Check Store',
      phone: '03004445566',
      address: 'Multan',
    });

    const unpaidId = await createSale(SHOP_ID, {
      saleDate: '2026-12-07',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'unpaid',
      notes: 'Zero paid',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });
    const unpaidSale = {
      id: unpaidId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${unpaidId}`) as Record<string, unknown>),
    } as unknown as Sale;

    // Short-circuit: amountPaid === 0 -> 0 customerPayments queries!
    state.getDocsLog = [];
    state.getDocPaths = [];
    await editSale(SHOP_ID, unpaidSale, [], {
      saleDate: '2026-12-07',
      saleType: 'wholesale',
      paymentMethod: 'Online',
      customerId: custId,
      paymentMode: 'unpaid',
      notes: 'Edited safely',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });
    expect(
      state.getDocsLog.filter((q) => q.path === `shops/${SHOP_ID}/customerPayments`)
    ).toHaveLength(0);

    // Seed 120 older FIFO customerPayments, with a matching allocation on the oldest page (page 2)
    const partialId = await createSale(SHOP_ID, {
      saleDate: '2026-12-08',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'partial',
      amountPaid: 500,
      notes: 'Settled FIFO',
      items: [{ productId: 'prod_ws_1', unitName: 'Pack', conversionFactor: 1, quantity: 3, salePricePerUnit: 1000 }],
    });
    for (let i = 1; i <= 115; i += 1) {
      const m = i <= 30 ? '09' : i <= 60 ? '10' : i <= 90 ? '11' : '12';
      const d = String(((i - 1) % 28) + 1).padStart(2, '0');
      state.docs.set(`shops/${SHOP_ID}/customerPayments/cp_hist_${String(i).padStart(3, '0')}`, {
        ownerUid: SHOP_ID,
        paymentNumber: `CP-${i}`,
        paymentDate: `2026-${m}-${d}`,
        customerId: custId,
        customerName: 'Fast Check Store',
        amount: 100,
        paymentMethod: 'Cash',
        allocations:
          i === 5
            ? [{ saleId: partialId, saleNumber: 'SL-X', amountApplied: 100 }]
            : [{ saleId: 'other_sale', saleNumber: 'SL-O', amountApplied: 100 }],
      });
    }
    const partialSale = {
      id: partialId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${partialId}`) as Record<string, unknown>),
    } as unknown as Sale;

    state.getDocsLog = [];
    await expect(cancelSale(SHOP_ID, partialSale)).rejects.toThrow(/already been collected/i);

    const cpQueries = state.getDocsLog.filter(
      (q) => q.path === `shops/${SHOP_ID}/customerPayments`
    );
    // 1 targeted limit(1) query + 2 descending paginated queries (limit 100, then startAfter limit 100)
    expect(cpQueries[0].limitCount).toBe(1);
    expect(cpQueries[0].wheres).toContainEqual({ field: 'saleId', op: '==', value: partialId });
    expect(cpQueries[1].limitCount).toBe(100);
    expect(cpQueries[1].orderBys).toContainEqual({ field: 'paymentDate', dir: 'desc' });
    expect(cpQueries[2].hasStartAfter).toBe(true);
    expect(cpQueries[2].limitCount).toBe(100);
  });

  it('allows owner POS wholesale custom price > 0 when catalog wholesalePrice is 0 while keeping staff catalog prices locked', async () => {
    const customProd = seedProductWithPackaging({
      id: 'prod_custom_ws',
      name: 'Loose Milk Powder',
      salePrice: 1200,
      wholesalePrice: 0,
      wholesaleMinQty: 2,
      wholesaleMultipleQty: 1,
      packagingUnits: [],
    });

    // Default (staff / website): strictly rejected when catalog wholesalePrice is 0
    expect(validateSaleLineForSaleType(customProd, 'Pack', 2, 'wholesale').valid).toBe(false);
    await expect(
      createStaffSale(SHOP_ID, STAFF_MEMBER, {
        saleDate: '2026-12-09',
        saleType: 'wholesale',
        paymentMethod: 'Cash',
        notes: 'Staff cannot bypass missing wholesale price',
        items: [{ productId: 'prod_custom_ws', unitName: 'Pack', conversionFactor: 1, quantity: 2 }],
      })
    ).rejects.toThrow(/Wholesale price is missing or zero/i);

    // Owner custom pricing: allowed when customUnitPrice > 0, still rejects 0 and MOQ violations
    expect(
      validateSaleLineForSaleType(customProd, 'Pack', 2, 'wholesale', {
        allowCustomPrice: true,
        customUnitPrice: 0,
      }).valid
    ).toBe(false);
    expect(
      validateSaleLineForSaleType(customProd, 'Pack', 1, 'wholesale', {
        allowCustomPrice: true,
        customUnitPrice: 950,
      }).valid
    ).toBe(false);
    expect(
      validateSaleLineForSaleType(customProd, 'Pack', 2, 'wholesale', {
        allowCustomPrice: true,
        customUnitPrice: 950,
      }).valid
    ).toBe(true);

    // End-to-end owner createSale & editSale succeed with custom wholesale price
    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-09',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      notes: 'Owner custom wholesale',
      items: [
        {
          productId: 'prod_custom_ws',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 2,
          salePricePerUnit: 950,
        },
      ],
    });
    const saved = {
      id: saleId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as Record<string, unknown>),
    } as unknown as Sale;
    expect(saved.totalAmount).toBe(1900);

    await editSale(SHOP_ID, saved, [], {
      saleDate: '2026-12-09',
      saleType: 'wholesale',
      paymentMethod: 'Cash',
      notes: 'Edited custom price',
      items: [
        {
          productId: 'prod_custom_ws',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 4,
          salePricePerUnit: 925,
        },
      ],
    });
    expect(
      (state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as unknown as Sale).totalAmount
    ).toBe(3700);
  });

  it('validates wholesale MOQ >= Multiple and exact divisibility including decimal rules and counts Open Bills accurately in customer_receivables report', () => {
    expect(validateWholesaleMoqAndMultiple('Pack', 6, 3)).toBeNull();
    expect(validateWholesaleMoqAndMultiple('Kg', 1.5, 0.5)).toBeNull();
    expect(validateWholesaleMoqAndMultiple('Pack', 2, 3)).toMatch(/greater than or equal/i);
    expect(validateWholesaleMoqAndMultiple('Kg', 1.0, 0.3)).toMatch(/exact multiple/i);

    const todayIso = getKarachiDateIso();
    const customers: Customer[] = [
      {
        id: 'c1',
        ownerUid: SHOP_ID,
        name: 'Alpha Medical',
        phone: '03001112233',
        address: '',
        totalBilled: 5000,
        totalPaid: 2000,
        outstandingBalance: 3000,
        notes: '',
        isActive: true,
        createdAt: mockTs('2026-12-01T00:00:00Z'),
        updatedAt: mockTs('2026-12-01T00:00:00Z'),
      },
    ];
    const sales = [
      {
        id: 's_open_1',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-1',
        saleDate: todayIso,
        saleDateTime: '01-12-2026 10:00',
        customerId: 'c1',
        paymentMethod: 'Cash',
        totalAmount: 2000,
        amountPaid: 500,
        balanceDue: 1500,
        totalCost: 1200,
        totalProfit: 800,
        totalQuantity: 1,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 's_open_legacy',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-2',
        saleDate: todayIso,
        saleDateTime: '02-12-2026 10:00',
        customerId: 'c1',
        paymentMethod: 'Cash',
        totalAmount: 2000,
        amountPaid: 500,
        // balanceDue omitted to test fallback computation
        totalCost: 1200,
        totalProfit: 800,
        totalQuantity: 1,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 's_paid',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-3',
        saleDate: todayIso,
        saleDateTime: '03-12-2026 10:00',
        customerId: 'c1',
        paymentMethod: 'Cash',
        totalAmount: 1000,
        amountPaid: 1000,
        balanceDue: 0,
        totalCost: 600,
        totalProfit: 400,
        totalQuantity: 1,
        itemCount: 1,
        notes: '',
        status: 'completed',
      },
      {
        id: 's_cancelled',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-4',
        saleDate: todayIso,
        saleDateTime: '04-12-2026 10:00',
        customerId: 'c1',
        paymentMethod: 'Cash',
        totalAmount: 1000,
        amountPaid: 0,
        balanceDue: 1000,
        totalCost: 0,
        totalProfit: 0,
        totalQuantity: 1,
        itemCount: 1,
        notes: '',
        status: 'cancelled',
      },
    ] as unknown as Sale[];

    const rep = buildReportData('customer_receivables', {
      fromDate: todayIso,
      toDate: todayIso,
      settings: null,
      products: [],
      sales,
      saleItems: [],
      purchases: [],
      expenses: [],
      stockMovements: [],
      customers,
      customerPayments: [],
    });
    expect(rep.rows[0][5]).toBe(3000); // Outstanding (PKR)
    expect(rep.rows[0][7]).toBe(2); // Open Bills = s_open_1 + s_open_legacy (excludes s_paid and s_cancelled)
  });

  it('preserves isValidSale payment equation and customer totals when editing a sale with creditApplied > 0', async () => {
    state.docs.set(`shops/${SHOP_ID}/products/prod_ws_1`, {
      ownerUid: SHOP_ID,
      name: 'Credit Test Pack',
      categoryId: 'cat_1',
      categoryName: 'Diapers',
      brandId: 'b_1',
      brandName: 'Brand',
      purchasePrice: 700,
      salePrice: 1200,
      wholesalePrice: 1000,
      currentStock: 50,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Sup',
      expiryDate: '',
      profitMarginPct: 40,
      isActive: true,
    });
    const custId = await createCustomer(SHOP_ID, {
      name: 'Credit Buyer',
      phone: '0300-7778899',
    });
    const otherCustId = await createCustomer(SHOP_ID, {
      name: 'Other Buyer',
      phone: '0300-1112233',
    });

    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-10',
      saleType: 'retail',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'paid',
      notes: 'Original credit-applied sale',
      items: [
        {
          productId: 'prod_ws_1',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 1200,
        },
      ],
    });

    // Simulate store credit applied to this sale: total 1200 = amountPaid 900 + creditApplied 300 + balanceDue 0
    const saleKey = `shops/${SHOP_ID}/sales/${saleId}`;
    const existingSaleDoc = state.docs.get(saleKey) as Record<string, unknown>;
    state.docs.set(saleKey, {
      ...existingSaleDoc,
      totalAmount: 1200,
      amountPaid: 900,
      creditApplied: 300,
      balanceDue: 0,
      paymentStatus: 'paid',
    });
    const custKey = `shops/${SHOP_ID}/customers/${custId}`;
    const existingCustDoc = state.docs.get(custKey) as Record<string, unknown>;
    state.docs.set(custKey, {
      ...existingCustDoc,
      totalBilled: 1200,
      totalPaid: 900,
      outstandingBalance: 0,
    });

    const creditAppliedSale = { id: saleId, ...(state.docs.get(saleKey) as Record<string, unknown>) } as unknown as Sale;

    // Changing customer on a sale with applied credit must be rejected cleanly
    await expect(
      editSale(SHOP_ID, creditAppliedSale, [], {
        saleDate: '2026-12-11',
        saleType: 'retail',
        paymentMethod: 'Cash',
        customerId: otherCustId,
        paymentMode: 'paid',
        amountPaid: 1200,
        notes: 'Attempted customer switch',
        items: [
          {
            productId: 'prod_ws_1',
            unitName: 'Pack',
            conversionFactor: 1,
            quantity: 1,
            salePricePerUnit: 1200,
          },
        ],
      })
    ).rejects.toThrow(/customer credit applied/i);

    // Editing date/notes with same customer (even if caller passes full amountPaid=1200) must clamp to 900 so 900 + 0 + 300 == 1200
    await editSale(SHOP_ID, creditAppliedSale, [], {
      saleDate: '2026-12-11',
      saleType: 'retail',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'paid',
      amountPaid: 1200,
      notes: 'Date updated',
      items: [
        {
          productId: 'prod_ws_1',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 1200,
        },
      ],
    });

    const updatedSale = {
      id: saleId,
      ...(state.docs.get(saleKey) as Record<string, unknown>),
    } as unknown as Sale;
    expect(updatedSale.saleDate).toBe('2026-12-11');
    expect(updatedSale.totalAmount).toBe(1200);
    expect(updatedSale.amountPaid).toBe(900);
    expect(updatedSale.creditApplied).toBe(300);
    expect(updatedSale.balanceDue).toBe(0);
    expect((updatedSale.amountPaid || 0) + (updatedSale.balanceDue || 0) + (updatedSale.creditApplied || 0)).toBe(
      updatedSale.totalAmount
    );

    const updatedCust = state.docs.get(custKey) as unknown as Customer;
    expect(updatedCust.totalBilled).toBe(1200);
    expect(updatedCust.totalPaid).toBe(900);
    expect(updatedCust.outstandingBalance).toBe(0);

    // Reducing sale total below creditApplied must be rejected
    await expect(
      editSale(SHOP_ID, updatedSale, [], {
        saleDate: '2026-12-11',
        saleType: 'retail',
        paymentMethod: 'Cash',
        customerId: custId,
        paymentMode: 'paid',
        notes: 'Too small total',
        items: [
          {
            productId: 'prod_ws_1',
            unitName: 'Pack',
            conversionFactor: 1,
            quantity: 1,
            salePricePerUnit: 200,
          },
        ],
      })
    ).rejects.toThrow(/cannot be less than applied customer credit/i);
  });

  it('logs exact staged write paths and field names when editSale transaction fails with permission-denied', async () => {
    state.docs.set(`shops/${SHOP_ID}/products/prod_ws_1`, {
      ownerUid: SHOP_ID,
      name: 'Perm Test Pack',
      categoryId: 'cat_1',
      categoryName: 'Diapers',
      brandId: 'b_1',
      brandName: 'Brand',
      purchasePrice: 700,
      salePrice: 1200,
      wholesalePrice: 1000,
      currentStock: 50,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Sup',
      expiryDate: '',
      profitMarginPct: 40,
      isActive: true,
    });
    const custId = await createCustomer(SHOP_ID, {
      name: 'Perm Buyer',
      phone: '0300-4445566',
    });
    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-12',
      saleType: 'retail',
      paymentMethod: 'Cash',
      customerId: custId,
      paymentMode: 'paid',
      notes: 'Base',
      items: [
        {
          productId: 'prod_ws_1',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 1200,
        },
      ],
    });
    const sale = {
      id: saleId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as Record<string, unknown>),
    } as unknown as Sale;

    const consoleSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const firestoreMod = await import('firebase/firestore');
    const origRunTx = firestoreMod.runTransaction;
    const permErr = Object.assign(new Error('Missing or insufficient permissions.'), {
      code: 'permission-denied',
    });
    vi.spyOn(firestoreMod, 'runTransaction').mockImplementationOnce(async (dbArg, fn) => {
      await origRunTx(dbArg, fn);
      throw permErr;
    });

    try {
      await expect(
        editSale(SHOP_ID, sale, [], {
          saleDate: '2026-12-13',
          saleType: 'retail',
          paymentMethod: 'Cash',
          customerId: custId,
          paymentMode: 'paid',
          notes: 'Retry',
          items: [
            {
              productId: 'prod_ws_1',
              unitName: 'Pack',
              conversionFactor: 1,
              quantity: 1,
              salePricePerUnit: 1200,
            },
          ],
        })
      ).rejects.toThrow(/Missing or insufficient permissions/i);

      expect(consoleSpy).toHaveBeenCalledWith(
        '[editSale] Transaction failed',
        expect.objectContaining({
          saleId,
          code: 'permission-denied',
          stagedWrites: expect.arrayContaining([
            expect.objectContaining({
              op: 'update',
              path: `shops/${SHOP_ID}/sales/${saleId}`,
            }),
            expect.objectContaining({
              op: 'update',
              path: `shops/${SHOP_ID}/customers/${custId}`,
            }),
          ]),
        })
      );
    } finally {
      consoleSpy.mockRestore();
    }
  });

  it('sets backdated saleDateTime on createSale and updates sales + staffSales saleDateTime in editSale when saleDate changes', async () => {
    state.docs.set(`shops/${SHOP_ID}/products/prod_ws_1`, {
      ownerUid: SHOP_ID,
      name: 'Backdate Pack',
      categoryId: 'cat_1',
      categoryName: 'Diapers',
      brandId: 'b_1',
      brandName: 'Brand',
      purchasePrice: 700,
      salePrice: 1200,
      wholesalePrice: 1000,
      currentStock: 50,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Sup',
      expiryDate: '',
      profitMarginPct: 40,
      isActive: true,
    });

    const backdatedSaleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-22',
      saleType: 'retail',
      paymentMethod: 'Cash',
      paymentMode: 'paid',
      notes: 'Backdated create',
      items: [
        {
          productId: 'prod_ws_1',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 1200,
        },
      ],
    });
    const createdSale = state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as {
      saleDateTime: string;
    };
    expect(createdSale.saleDateTime.startsWith('22-12-2026 ')).toBe(true);

    // Seed matching staffSales doc with today's date/time to verify editSale syncs both
    state.docs.set(`shops/${SHOP_ID}/sales/${backdatedSaleId}`, {
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as Record<string, unknown>),
      saleDate: '2026-12-23',
      saleDateTime: '23-12-2026 14:20',
      createdAt: 'ORIG_CREATED_AT',
    });
    state.docs.set(`shops/${SHOP_ID}/staffSales/${backdatedSaleId}`, {
      ownerUid: SHOP_ID,
      shopId: SHOP_ID,
      saleNumber: 'STF-100',
      saleDate: '2026-12-23',
      saleDateTime: '23-12-2026 14:20',
      paymentMethod: 'Cash',
      totalAmount: 1200,
      totalQuantity: 1,
      itemCount: 1,
      items: [],
      staffId: 'stf_1',
      staffAuthUid: 'stf_auth_1',
      staffName: 'Ali',
      staffUsername: 'ali',
      notes: '',
      status: 'completed',
      syncedToLedger: true,
      createdAt: 'ORIG_CREATED_AT',
      updatedAt: 'ORIG_UPDATED_AT',
    });

    const beforeEdit = {
      id: backdatedSaleId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as Record<string, unknown>),
    } as unknown as Sale;

    await editSale(SHOP_ID, beforeEdit, [], {
      saleDate: '2026-12-22',
      saleType: 'retail',
      paymentMethod: 'Cash',
      paymentMode: 'paid',
      notes: 'Backdated edit',
      items: [
        {
          productId: 'prod_ws_1',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 1200,
        },
      ],
    });

    const editedSale = state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as {
      saleDateTime: string;
      createdAt: string;
      updatedAt: string;
    };
    const editedStaffSale = state.docs.get(`shops/${SHOP_ID}/staffSales/${backdatedSaleId}`) as {
      saleDateTime: string;
      createdAt: string;
      updatedAt: string;
    };
    expect(editedSale.saleDateTime).toBe('22-12-2026 14:20');
    expect(editedSale.createdAt).toBe('ORIG_CREATED_AT');
    expect(editedStaffSale.saleDateTime).toBe('22-12-2026 14:20');
    expect(editedStaffSale.createdAt).toBe('ORIG_CREATED_AT');

    // Simulate older mismatched sale where saleDate is already 2026-12-22 but saleDateTime still shows 23-12-2026
    state.docs.set(`shops/${SHOP_ID}/sales/${backdatedSaleId}`, {
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as Record<string, unknown>),
      saleDate: '2026-12-22',
      saleDateTime: '23-12-2026 09:45',
    });
    state.docs.set(`shops/${SHOP_ID}/staffSales/${backdatedSaleId}`, {
      ...(state.docs.get(`shops/${SHOP_ID}/staffSales/${backdatedSaleId}`) as Record<
        string,
        unknown
      >),
      saleDate: '2026-12-22',
      saleDateTime: '23-12-2026 09:45',
    });
    const mismatchedBefore = {
      id: backdatedSaleId,
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as Record<string, unknown>),
    } as unknown as Sale;

    await editSale(SHOP_ID, mismatchedBefore, [], {
      saleDate: '2026-12-22',
      saleType: 'retail',
      paymentMethod: 'Cash',
      paymentMode: 'paid',
      notes: 'Repair mismatched timestamp',
      items: [
        {
          productId: 'prod_ws_1',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 1200,
        },
      ],
    });

    expect(
      (state.docs.get(`shops/${SHOP_ID}/sales/${backdatedSaleId}`) as { saleDateTime: string })
        .saleDateTime
    ).toBe('22-12-2026 09:45');
    expect(
      (
        state.docs.get(`shops/${SHOP_ID}/staffSales/${backdatedSaleId}`) as {
          saleDateTime: string;
        }
      ).saleDateTime
    ).toBe('22-12-2026 09:45');
  });
});
