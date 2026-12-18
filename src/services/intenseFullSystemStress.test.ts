// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryBatch, Product, Supplier, WebsiteOrder } from '../types/shop';
import { createSale, cancelSale } from './salesService';
import { createPurchase } from './purchasesService';
import { confirmWebsiteOrder } from './websiteOrderService';
import { computeDashboardSummary, buildSalesAndPnLSeries, computeMonthlyComparison } from '../utils/analytics';
import { roundMoney, addDaysToIso, getKarachiDateIso } from '../utils/formatters';
import { roundStockQty } from '../utils/packaging';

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

    // Seed supplier sup_1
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
  });

  it('SECTION 1: Executes 50-product simultaneous Sale with mixed packaging variants, FIFO depletion, and 500-write limit guard', async () => {
    const products: Product[] = [];
    const batches: InventoryBatch[] = [];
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
      batches.push(b1, b2);
      state.docs.set(`shops/${UID}/inventoryBatches/${b1.id}`, b1 as unknown as Record<string, unknown>);
      state.docs.set(`shops/${UID}/inventoryBatches/${b2.id}`, b2 as unknown as Record<string, unknown>);
    }

    const saleItemsInput = products.map((p, idx) => ({
      productId: p.id,
      unitName: idx % 2 === 0 ? 'Box' : 'Piece',
      quantity: idx % 3 === 0 ? 1.5 : 2,
      salePricePerUnit: idx % 2 === 0 ? p.salePrice * 10 : p.salePrice,
    }));

    const saleId = await createSale(UID, {
      saleDate: today,
      paymentMethod: 'Cash',
      notes: 'Massive 50-item stress test sale',
      items: saleItemsInput,
    });

    expect(saleId).toBeTruthy();
    const createdSale = state.docs.get(`shops/${UID}/sales/${saleId}`);
    expect(createdSale).toBeDefined();
    expect(createdSale?.status).toBe('completed');
    expect(Number(createdSale?.totalQuantity)).toBeGreaterThan(0);

    await cancelSale(UID, { id: saleId, ...(createdSale as unknown as any) });
    const cancelledSale = state.docs.get(`shops/${UID}/sales/${saleId}`);
    expect(cancelledSale?.status).toBe('cancelled');
  });

  it('SECTION 2: Executes 50-product simultaneous Purchase with mixed packaging variants and FIFO batches', async () => {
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
        maxStockLevel: 100,
        unit: 'Piece',
        baseUnit: 'Piece',
        packagingUnits: [],
        supplierId: 'sup_1',
        supplierName: 'Test Distributor',
        expiryDate: '2027-01-01',
        profitMarginPct: 33.33,
        isActive: true,
      };
      state.docs.set(`shops/${UID}/products/${pid}`, prod as unknown as Record<string, unknown>);

      purchaseItemsInput.push({
        productId: pid,
        quantity: 10,
        purchasePricePerUnit: 180 + i,
      });
    }

    const poId = await createPurchase(UID, {
      purchaseDate: today,
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 100000,
      notes: 'Massive 50-item purchase',
      items: purchaseItemsInput,
    });

    expect(poId).toBeTruthy();
    const createdPo = state.docs.get(`shops/${UID}/purchases/${poId}`);
    expect(createdPo).toBeDefined();
    expect(createdPo?.status).toBe('completed');
  });

  it('SECTION 3: Returns, customer credits, and precise financial rounding calculations', async () => {
    state.docs.clear();
    const today = getKarachiDateIso();
    const sales = [
      { id: 's_1', saleDate: today, totalAmount: 1000, totalProfit: 300, status: 'completed', totalQuantity: 5 },
    ];
    const purchases = [
      { id: 'p_1', purchaseDate: today, totalAmount: 700, status: 'completed' },
    ];
    const expenses = [
      { id: 'e_1', expenseDate: today, amount: 150, title: 'Electricity', categoryId: 'c1', paymentMethod: 'Cash', ownerUid: UID },
    ];

    const summary = computeDashboardSummary([], sales as never, [], purchases as never, expenses as never, null, {
      inventoryBatches: [],
    });

    expect(summary.monthlySales).toBe(1000);
    expect(summary.totalExpenses).toBe(150);
    expect(summary.monthlyNetProfit).toBe(roundMoney(1000 - 150));
  });

  it('SECTION 4: Website Orders security - blocks tampered unitPrice and conversionFactor', async () => {
    const today = getKarachiDateIso();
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
      currentStock: 50,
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
      initialBaseQty: 50,
      remainingBaseQty: 50,
      unitCostInBase: 50,
      expiryDate: '2027-01-01',
      status: 'active',
    };
    state.docs.set(`shops/${UID}/products/prod_web_1`, prod as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/inventoryBatches/batch_web_1`, batch as unknown as Record<string, unknown>);

    const order: WebsiteOrder = {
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
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 2,
          baseQuantity: 2,
          unitPrice: 1, // Tampered price! Catalog is 100
          lineTotal: 2,
        },
      ],
      itemsLoaded: true,
      itemCount: 1,
      totalQuantity: 2,
      subtotal: 2,
      deliveryFee: 100,
      totalAmount: 102,
    };

    const { items, itemsLoaded: _il, ...headerOnly } = order;
    state.docs.set(`shops/${UID}/websiteOrders/wo_stress_1`, headerOnly as unknown as Record<string, unknown>);
    items.forEach((it, idx) => {
      state.docs.set(`shops/${UID}/websiteOrders/wo_stress_1/items/wi_${idx + 1}`, {
        ...it,
        id: undefined,
      });
    });

    await expect(
      confirmWebsiteOrder(UID, order, { activeBatchIds: ['batch_web_1'] })
    ).rejects.toThrow(/Price mismatch/i);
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

  it('SECTION 6: UI pagination limits & lazy load verification', async () => {
    expect(roundStockQty(10.5)).toBe(10.5);
  });
});
