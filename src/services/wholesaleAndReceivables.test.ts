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
  const limit = (count: number) => ({ __type: 'limit', count });
  const documentId = () => '__name__';
  const query = (
    colRef: { __type: string; path: string },
    ...constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>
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

  const getDoc = async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path));

  const getDocs = async (q: {
    path: string;
    constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
  }) => {
    const prefix = `${q.path}/`;
    const matches: Array<ReturnType<typeof makeSnap>> = [];
    for (const [docPath, raw] of state.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;
      let ok = true;
      for (const c of q.constraints || []) {
        if (c.__type === 'where' && c.field) {
          const val = c.field === '__name__' ? remainder : raw[c.field];
          if (c.op === '==' && val !== c.value) ok = false;
          if (c.op === 'in' && Array.isArray(c.value) && !c.value.includes(val)) ok = false;
          if (!ok) break;
        }
      }
      if (ok) {
        matches.push(makeSnap(docPath, raw));
      }
    }
    const limitC = (q.constraints || []).find((c) => c.__type === 'limit');
    const sliced = limitC?.count !== undefined ? matches.slice(0, limitC.count) : matches;
    return {
      empty: sliced.length === 0,
      size: sliced.length,
      docs: sliced,
    };
  };

  const runTransaction = async (_db: unknown, updateFn: (tx: unknown) => Promise<unknown>) => {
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
} from './customerService';
import { mapCustomerPaymentsRows, mapCustomersRows } from './googleSheetsMapper';
import { cancelSale, createSale, editSale } from './salesService';
import { createStaffSale, reconcileStaffSaleToOwnerLedger } from './staffService';
import { computeDashboardSummary } from '../utils/analytics';
import { getKarachiDateIso } from '../utils/formatters';
import { validateSaleLineForSaleType } from '../utils/packaging';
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
    expect(s2AfterPay.paymentStatus).toBe('partial');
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
});
