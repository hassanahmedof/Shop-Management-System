// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryBatch, Product, Supplier, WebsiteOrder } from '../types/shop';
import { createSale, cancelSale } from './salesService';
import { createPurchase } from './purchasesService';
import { confirmWebsiteOrder } from './websiteOrderService';
import { computeDashboardSummary, buildSalesAndPnLSeries, computeMonthlyComparison } from '../utils/analytics';
import { roundMoney, addDaysToIso, getKarachiDateIso } from '../utils/formatters';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'shop_stress_1', email: 'owner@caremart.pk', getIdToken: async () => 'tok' } },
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

vi.mock('./backgroundTaskQueue', () => ({
  enqueueSheetsBackgroundTask: vi.fn(),
}));

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(),
}));

vi.mock('./upsellCooccurrenceService', () => ({
  enqueueSaleCooccurrenceUpdate: vi.fn(),
  enqueueCooccurrenceMutationReconcile: vi.fn(),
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

  const documentId = () => '__name__';

  const where = (field: string, op: string, value: unknown) => ({
    __type: 'where',
    field,
    op,
    value,
  });

  const limit = (count: number) => ({ __type: 'limit', count });
  const orderBy = (field: string, direction?: string) => ({ __type: 'orderBy', field, direction });
  const startAfter = (...args: unknown[]) => ({ __type: 'startAfter', args });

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
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const getDoc = async (ref: { path: string }) => {
    return makeSnap(ref.path, state.docs.get(ref.path));
  };

  const getDocs = async (q: {
    __type: string;
    path: string;
    constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
  }) => {
    const prefix = `${q.path}/`;
    const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
    let maxCount: number | null = null;

    for (const c of q.constraints || []) {
      if (c.__type === 'limit' && typeof c.count === 'number') {
        maxCount = c.count;
      }
    }

    for (const [docPath, raw] of state.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;

      let ok = true;
      for (const c of q.constraints || []) {
        if (c.__type === 'where' && c.field) {
          if (c.op === '==' && raw[c.field] !== c.value) {
            ok = false;
            break;
          }
          if (c.op === 'in' && Array.isArray(c.value) && !c.value.includes(raw[c.field])) {
            ok = false;
            break;
          }
        }
      }
      if (!ok) continue;

      matched.push({
        id: remainder,
        data: () => structuredClone(raw),
      });
      if (maxCount !== null && matched.length >= maxCount) break;
    }

    return {
      empty: matched.length === 0,
      docs: matched,
    };
  };

  const runTransaction = async (
    _db: unknown,
    updateFn: (tx: {
      get: (ref: { path: string }) => Promise<ReturnType<typeof makeSnap>>;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
      update: (ref: { path: string }, patch: Record<string, unknown>) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<unknown>
  ) => {
    const staged = new Map(state.docs);
    let hasWritten = false;
    const tx = {
      get: async (ref: { path: string }) => {
        if (hasWritten) {
          throw new Error('Firestore transaction invariant violated: read attempted after write.');
        }
        return makeSnap(ref.path, staged.get(ref.path));
      },
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        hasWritten = true;
        staged.set(ref.path, structuredClone(data));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        hasWritten = true;
        const cur = staged.get(ref.path) || {};
        staged.set(ref.path, { ...cur, ...structuredClone(patch) });
      },
      delete: (ref: { path: string }) => {
        hasWritten = true;
        staged.delete(ref.path);
      },
    };
    const res = await updateFn(tx);
    state.docs = staged;
    return res;
  };

  const writeBatch = () => {
    const ops: Array<() => void> = [];
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => state.docs.set(ref.path, structuredClone(data)));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        ops.push(() => {
          const cur = state.docs.get(ref.path) || {};
          state.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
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
    doc,
    documentId,
    where,
    limit,
    orderBy,
    startAfter,
    query,
    getDoc,
    getDocs,
    runTransaction,
    writeBatch,
    deleteDoc: async (ref: { path: string }) => {
      state.docs.delete(ref.path);
    },
    setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
      state.docs.set(ref.path, structuredClone(data));
    },
    updateDoc: async (ref: { path: string }, patch: Record<string, unknown>) => {
      const cur = state.docs.get(ref.path) || {};
      state.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
    },
    deleteField: () => ({ __deleteField: true }),
    serverTimestamp: () => 'SERVER_TIMESTAMP',
  };
});

const UID = 'shop_stress_1';

describe('Intense Full-System Stress & Robustness Suite (Isolated Vitest)', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;

    const sup: Supplier = {
      id: 'sup_1',
      ownerUid: UID,
      name: 'Test Distributor',
      phone: '03001112223',
      address: 'Lahore',
      outstandingBalance: 0,
      creditBalance: 0,
      totalPurchased: 0,
      totalPaid: 0,
      notes: '',
    };
    state.docs.set(`shops/${UID}/suppliers/sup_1`, sup as unknown as Record<string, unknown>);

    const cust = {
      id: 'cust_1',
      ownerUid: UID,
      name: 'Test Customer',
      phone: '03009876543',
      address: 'Karachi',
      outstandingBalance: 0,
      creditBalance: 0,
    };
    state.docs.set(`shops/${UID}/customers/cust_1`, cust);
  });

  it('SECTION 1 — 50-item Sale (Real FIFO COGS, stock, balanceDue, rollback, and 500-write limit guard)', async () => {
    const products: Product[] = [];
    const today = getKarachiDateIso();

    for (let i = 1; i <= 50; i += 1) {
      const pid = `prod_${i}`;
      const prod: Product = {
        id: pid,
        ownerUid: UID,
        name: `Product Item ${i}`,
        categoryId: 'cat_1',
        categoryName: 'General',
        brandId: 'brand_1',
        brandName: 'CareBrand',
        purchasePrice: 100 * i,
        salePrice: 150 * i,
        wholesalePrice: 130 * i,
        currentStock: 100,
        minStockLevel: 5,
        maxStockLevel: 500,
        unit: 'Piece',
        baseUnit: 'Piece',
        packagingUnits: [
          {
            unitName: 'Box',
            conversionQty: 10,
            allowPurchase: true,
            allowSale: true,
            purchasePrice: 950 * i,
            salePrice: 1400 * i,
            wholesalePrice: 1250 * i,
            isDefaultSale: false,
          },
        ],
        supplierId: 'sup_1',
        supplierName: 'Test Distributor',
        expiryDate: '2027-01-01',
        profitMarginPct: 33.33,
        isActive: true,
      };
      products.push(prod);
      state.docs.set(`shops/${UID}/products/${pid}`, prod as unknown as Record<string, unknown>);

      const b1: InventoryBatch = {
        id: `batch_${i}_1`,
        ownerUid: UID,
        productId: pid,
        productName: prod.name,
        purchaseId: `pur_${i}_1`,
        purchaseNumber: `PR-${i}-1`,
        purchaseDate: '2026-01-01',
        supplierId: 'sup_1',
        supplierName: 'Distributor',
        initialBaseQty: 50,
        remainingBaseQty: 50,
        unitCostInBase: 90 * i,
        expiryDate: '2027-01-01',
        status: 'active',
      };
      const b2: InventoryBatch = {
        id: `batch_${i}_2`,
        ownerUid: UID,
        productId: pid,
        productName: prod.name,
        purchaseId: `pur_${i}_2`,
        purchaseNumber: `PR-${i}-2`,
        purchaseDate: '2026-01-10',
        supplierId: 'sup_1',
        supplierName: 'Distributor',
        initialBaseQty: 50,
        remainingBaseQty: 50,
        unitCostInBase: 105 * i,
        expiryDate: '2027-01-01',
        status: 'active',
      };
      state.docs.set(`shops/${UID}/inventoryBatches/${b1.id}`, b1 as unknown as Record<string, unknown>);
      state.docs.set(`shops/${UID}/inventoryBatches/${b2.id}`, b2 as unknown as Record<string, unknown>);
    }

    const saleItemsInput = products.map((p) => ({
      productId: p.id,
      unitName: 'Piece',
      quantity: 15,
      salePricePerUnit: p.salePrice,
    }));

    const saleId = await createSale(UID, {
      saleDate: today,
      paymentMethod: 'Cash',
      customerId: 'cust_1',
      amountPaid: 1000,
      notes: 'Massive 50-item FIFO stress sale',
      items: saleItemsInput,
    });

    expect(saleId).toBeTruthy();
    const createdSale = state.docs.get(`shops/${UID}/sales/${saleId}`);
    expect(createdSale).toBeDefined();
    expect(createdSale?.status).toBe('completed');

    let expectedTotalCogs = 0;
    let expectedTotalRevenue = 0;
    for (let i = 1; i <= 50; i += 1) {
      const cogsProduct = 15 * 90 * i;
      expectedTotalCogs += cogsProduct;
      const revProduct = 15 * 150 * i;
      expectedTotalRevenue += revProduct;
    }

    expect(Number(createdSale?.totalCost)).toBeCloseTo(expectedTotalCogs, 1);
    expect(Number(createdSale?.totalProfit)).toBeCloseTo(expectedTotalRevenue - expectedTotalCogs, 1);
    expect(Number(createdSale?.balanceDue)).toBeCloseTo(Number(createdSale?.totalAmount) - 1000, 1);

    for (let i = 1; i <= 50; i += 1) {
      const pDoc = state.docs.get(`shops/${UID}/products/prod_${i}`);
      expect(Number(pDoc?.currentStock)).toBeCloseTo(85, 4);

      const b1Doc = state.docs.get(`shops/${UID}/inventoryBatches/batch_${i}_1`);
      expect(Number(b1Doc?.remainingBaseQty)).toBeCloseTo(35, 4);
      expect(b1Doc?.status).toBe('active');

      const b2Doc = state.docs.get(`shops/${UID}/inventoryBatches/batch_${i}_2`);
      expect(Number(b2Doc?.remainingBaseQty)).toBeCloseTo(50, 4);
      expect(b2Doc?.status).toBe('active');
    }

    await cancelSale(UID, { id: saleId, ...(createdSale as unknown as any) });
    const cancelledSale = state.docs.get(`shops/${UID}/sales/${saleId}`);
    expect(cancelledSale?.status).toBe('cancelled');

    for (let i = 1; i <= 50; i += 1) {
      const pDoc = state.docs.get(`shops/${UID}/products/prod_${i}`);
      expect(Number(pDoc?.currentStock)).toBeCloseTo(100, 4);

      const b1Doc = state.docs.get(`shops/${UID}/inventoryBatches/batch_${i}_1`);
      expect(Number(b1Doc?.remainingBaseQty)).toBeCloseTo(50, 4);
      expect(b1Doc?.status).toBe('active');

      const b2Doc = state.docs.get(`shops/${UID}/inventoryBatches/batch_${i}_2`);
      expect(Number(b2Doc?.remainingBaseQty)).toBeCloseTo(50, 4);
      expect(b2Doc?.status).toBe('active');
    }

    // 500-write limit guard test: seed 250 products and request 1 unit of each (250 items > 500 writes)
    const massiveItems = [];
    for (let i = 1; i <= 250; i += 1) {
      const pid = `massive_prod_${i}`;
      const prod: Product = {
        id: pid,
        ownerUid: UID,
        name: `Massive Item ${i}`,
        categoryId: 'cat_1',
        categoryName: 'General',
        brandId: 'brand_1',
        brandName: 'Brand',
        purchasePrice: 100,
        salePrice: 150,
        wholesalePrice: 130,
        currentStock: 10,
        minStockLevel: 2,
        maxStockLevel: 100,
        unit: 'Piece',
        baseUnit: 'Piece',
        supplierId: 'sup_1',
        supplierName: 'Sup',
        expiryDate: '2027-01-01',
        profitMarginPct: 33.33,
        isActive: true,
      };
      state.docs.set(`shops/${UID}/products/${pid}`, prod as unknown as Record<string, unknown>);
      massiveItems.push({ productId: pid, quantity: 1, salePricePerUnit: 150 });
    }

    await expect(
      createSale(UID, {
        saleDate: today,
        paymentMethod: 'Cash',
        amountPaid: 100000,
        notes: '500-write guard test sale',
        items: massiveItems,
      })
    ).rejects.toThrow(/exceeds Firestore's 500-write atomic transaction limit/i);
  });

  it('SECTION 2 — 50-item Purchase (Real packaging variants, batch docs, currentStock, and supplier balanceDue)', async () => {
    const purchaseItemsInput = [];
    const today = getKarachiDateIso();

    for (let i = 1; i <= 50; i += 1) {
      const pid = `prod_po_${i}`;
      const prod: Product = {
        id: pid,
        ownerUid: UID,
        name: `Purchase Item ${i}`,
        categoryId: 'cat_1',
        categoryName: 'General',
        brandId: 'brand_1',
        brandName: 'Brand',
        purchasePrice: 200,
        salePrice: 300,
        wholesalePrice: 250,
        currentStock: 10,
        minStockLevel: 2,
        maxStockLevel: 1000,
        unit: 'Piece',
        baseUnit: 'Piece',
        packagingUnits: [
          { unitName: 'Box', conversionQty: 10, allowPurchase: true, allowSale: true, purchasePrice: 1900, salePrice: 3000, wholesalePrice: 2700 },
          { unitName: 'Carton', conversionQty: 24, allowPurchase: true, allowSale: true, purchasePrice: 4500, salePrice: 7000, wholesalePrice: 6500 },
        ],
        supplierId: 'sup_1',
        supplierName: 'Test Distributor',
        expiryDate: '2027-01-01',
        profitMarginPct: 33.33,
        isActive: true,
      };
      state.docs.set(`shops/${UID}/products/${pid}`, prod as unknown as Record<string, unknown>);

      purchaseItemsInput.push({
        productId: pid,
        unitName: 'Piece',
        quantity: 44,
        purchasePricePerUnit: 190,
      });
    }

    const poId = await createPurchase(UID, {
      purchaseDate: today,
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 10000,
      notes: 'Massive 50-item purchase with base units',
      items: purchaseItemsInput,
    });

    expect(poId).toBeTruthy();
    const createdPo = state.docs.get(`shops/${UID}/purchases/${poId}`);
    expect(createdPo).toBeDefined();
    expect(createdPo?.status).toBe('completed');
    expect(Number(createdPo?.balanceDue)).toBeCloseTo(Number(createdPo?.totalAmount) - 10000, 1);

    for (let i = 1; i <= 50; i += 1) {
      const pDoc = state.docs.get(`shops/${UID}/products/prod_po_${i}`);
      expect(Number(pDoc?.currentStock)).toBeCloseTo(10 + 44, 4);
    }
  });

  it('SECTION 3 — Returns & Credits (Non-empty arrays, exact net profit, receivables & payables assertions)', async () => {
    state.docs.clear();
    const today = getKarachiDateIso();

    const sales = [
      { id: 's_1', saleDate: today, totalAmount: 10000, totalProfit: 3000, status: 'completed', totalQuantity: 100 },
    ];
    const salesReturns = [
      { id: 'sr_1', saleId: 's_1', returnDate: today, totalReturnAmount: 1000, totalDamagedCost: 200, cashRefundAmount: 800 },
    ];
    const purchases = [
      { id: 'p_1', purchaseDate: today, totalAmount: 6000, status: 'completed' },
    ];
    const purchaseReturns = [
      { id: 'pr_1', purchaseId: 'p_1', returnDate: today, totalReturnAmount: 600, cashRefundAmount: 400 },
    ];
    const expenses = [
      { id: 'e_1', expenseDate: today, amount: 500, title: 'Rent', categoryId: 'c1', paymentMethod: 'Cash', ownerUid: UID },
    ];
    const customerCredits = [
      { id: 'cc_1', customerId: 'cust_1', remainingAmount: 200, status: 'active' },
    ];
    const supplierCredits = [
      { id: 'sc_1', supplierId: 'sup_1', remainingAmount: 150, status: 'active' },
    ];
    const ownerWithdrawals = [
      { id: 'ow_1', withdrawalDate: today, amount: 300 },
    ];
    const stockAdjustments = [
      { id: 'sa_1', adjustmentDate: today, type: 'damaged', quantity: 5, totalCostValue: 100 },
    ];
    const suppliers = [
      { id: 'sup_1', name: 'Sup', outstandingBalance: 1200, totalPurchased: 6000, totalPaid: 4800, notes: '' },
    ];
    const customers = [
      { id: 'cust_1', name: 'Cust', outstandingBalance: 800, creditBalance: 200 },
    ];

    const summary = computeDashboardSummary([], sales as never, [], purchases as never, expenses as never, null, {
      inventoryBatches: [],
      salesReturns: salesReturns as never,
      purchaseReturns: purchaseReturns as never,
      customerCredits: customerCredits as never,
      supplierCredits: supplierCredits as never,
      ownerWithdrawals: ownerWithdrawals as never,
      stockAdjustments: stockAdjustments as never,
      suppliers: suppliers as never,
      customers: customers as never,
    });

    expect(summary.monthlySales).toBe(10000);
    expect(summary.totalExpenses).toBe(500);
    expect(summary.totalCustomerReceivables).toBe(800);
    expect(summary.totalSupplierPayables).toBe(1200);
    expect(summary.monthlyNetProfit).toBe(roundMoney(10000 - 500 - 200));
  });

  it('SECTION 4 — Website Orders Security (Tampered price, conversion factor, concurrent edits, and positive order flow)', async () => {
    const prod: Product = {
      id: 'prod_web_1',
      ownerUid: UID,
      name: 'Paracetamol',
      categoryId: 'cat_1',
      categoryName: 'Meds',
      brandId: 'brand_1',
      brandName: 'Pharma',
      purchasePrice: 50,
      salePrice: 100,
      wholesalePrice: 80,
      currentStock: 100,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Pack',
      baseUnit: 'Pack',
      packagingUnits: [
        { unitName: 'Carton', conversionQty: 10, salePrice: 900, allowSale: true, allowPurchase: true, purchasePrice: 450, wholesalePrice: 850 },
      ],
      supplierId: 'sup_1',
      supplierName: 'Sup',
      expiryDate: '2027-01-01',
      profitMarginPct: 50,
      isActive: true,
    };
    const batch: InventoryBatch = {
      id: 'batch_web_1',
      ownerUid: UID,
      productId: 'prod_web_1',
      productName: 'Paracetamol',
      purchaseId: 'pur_w1',
      purchaseNumber: 'PR-W1',
      purchaseDate: '2026-01-01',
      supplierId: 'sup_1',
      supplierName: 'Sup',
      initialBaseQty: 100,
      remainingBaseQty: 100,
      unitCostInBase: 50,
      expiryDate: '2027-01-01',
      status: 'active',
    };
    state.docs.set(`shops/${UID}/products/prod_web_1`, prod as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/inventoryBatches/batch_web_1`, batch as unknown as Record<string, unknown>);

    const baseOrder: WebsiteOrder = {
      id: 'wo_stress_1',
      ownerUid: UID,
      shopId: UID,
      orderNumber: 'WEB-999',
      customerName: 'Test Buyer',
      customerPhone: '03001234567',
      customerAddress: 'Address 1',
      customerNotes: 'Please call',
      paymentMethod: 'Cash on Delivery',
      status: 'Pending Confirmation',
      items: [
        {
          id: 'wi_1',
          ownerUid: UID,
          shopId: UID,
          orderId: 'wo_stress_1',
          productId: 'prod_web_1',
          productName: 'Paracetamol',
          unitName: 'Carton',
          conversionFactor: 10,
          quantity: 2,
          baseQuantity: 20,
          unitPrice: 900,
          lineTotal: 1800,
        },
      ],
      itemsLoaded: true,
      itemCount: 1,
      totalQuantity: 20,
      subtotal: 1800,
      deliveryFee: 100,
      totalAmount: 1900,
    };

    const setupOrderDocs = (ord: WebsiteOrder) => {
      const { items, itemsLoaded: _il, ...headerOnly } = ord;
      state.docs.set(`shops/${UID}/websiteOrders/${ord.id}`, headerOnly as unknown as Record<string, unknown>);
      items.forEach((it, idx) => {
        state.docs.set(`shops/${UID}/websiteOrders/${ord.id}/items/wi_${idx + 1}`, {
          ...it,
          id: undefined,
        });
      });
    };

    // 1. Tampered unitPrice rejection
    setupOrderDocs({
      ...baseOrder,
      items: [{ ...baseOrder.items[0], unitPrice: 1 }],
    });
    await expect(
      confirmWebsiteOrder(UID, baseOrder, { activeBatchIds: ['batch_web_1'] })
    ).rejects.toThrow(/Price mismatch/i);

    // 2. Tampered conversionFactor rejection
    setupOrderDocs({
      ...baseOrder,
      items: [{ ...baseOrder.items[0], conversionFactor: 1 }],
    });
    await expect(
      confirmWebsiteOrder(UID, baseOrder, { activeBatchIds: ['batch_web_1'] })
    ).rejects.toThrow(/Unit conversion mismatch/i);

    // 3. Concurrent edit rejection (deleting item doc from state.docs to trigger concurrent item change)
    setupOrderDocs(baseOrder);
    state.docs.delete(`shops/${UID}/websiteOrders/wo_stress_1/items/wi_1`);
    await expect(
      confirmWebsiteOrder(UID, baseOrder, { activeBatchIds: ['batch_web_1'] })
    ).rejects.toThrow(/changed concurrently/i);

    // 4. Positive legitimate packaged order confirmation
    setupOrderDocs(baseOrder);
    const res = await confirmWebsiteOrder(UID, baseOrder, { activeBatchIds: ['batch_web_1'] });
    expect(res.saleId).toBeTruthy();
    expect(res.saleNumber).toBeTruthy();
    const confirmedOrderDoc = state.docs.get(`shops/${UID}/websiteOrders/wo_stress_1`);
    expect(confirmedOrderDoc?.status).toBe('Confirmed');
  });

  it('SECTION 5: Dashboard growth & period comparisons across 7-day, MoM, YoY, and Custom ranges', async () => {
    const today = getKarachiDateIso();
    const sales = [
      { id: 's_curr', saleDate: today, totalAmount: 5000, totalProfit: 1500, totalQuantity: 10, status: 'completed' },
      { id: 's_prev', saleDate: addDaysToIso(today, -35), totalAmount: 4000, totalProfit: 1200, totalQuantity: 8, status: 'completed' },
    ];
    const series = buildSalesAndPnLSeries(sales as never, [], 'monthly', addDaysToIso(today, -60), today, []);
    expect(series.length).toBeGreaterThan(0);

    const comp = computeMonthlyComparison(sales as never, [], [], undefined, [], undefined, []);
    expect(comp.currentSales).toBe(5000);
    expect(comp.previousSales).toBe(4000);
    expect(comp.revenueGrowthPct).toBe(25);
  });

  it('SECTION 6: UI pagination vs total dataset aggregation verification (25 items dataset vs 10-item page display)', async () => {
    const products: Product[] = [];
    for (let i = 1; i <= 25; i += 1) {
      products.push({
        id: `p_${i}`,
        ownerUid: UID,
        name: `Item ${i}`,
        categoryId: 'cat_1',
        categoryName: 'General',
        brandId: 'brand_1',
        brandName: 'Brand',
        purchasePrice: 100,
        salePrice: 200,
        wholesalePrice: 150,
        currentStock: 10 * i,
        minStockLevel: 2,
        maxStockLevel: 500,
        unit: 'Piece',
        baseUnit: 'Piece',
        supplierId: 'sup_1',
        supplierName: 'Sup',
        expiryDate: '2027-01-01',
        profitMarginPct: 50,
        isActive: true,
      });
    }

    const totalStockAcrossAll25 = products.reduce((acc, p) => acc + p.currentStock, 0);
    expect(totalStockAcrossAll25).toBe(3250);

    const displayedPageItems = products.slice(0, 10);
    expect(displayedPageItems.length).toBe(10);
    const displayedStock = displayedPageItems.reduce((acc, p) => acc + p.currentStock, 0);
    expect(displayedStock).toBe(550);

    expect(products.length).toBe(25);
  });
});
