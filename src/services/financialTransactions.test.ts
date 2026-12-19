// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { InventoryBatch, Product, Purchase, PurchaseItem } from '../types/shop';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  lastRecordedSaleCooccurrencePids: [] as string[],
  requireProductIsActiveOnStockUpdate: false,
  getDocsLog: [] as Array<{ path: string; constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown }>; returnedCount: number }>,
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'shop_1', getIdToken: async () => 'tok' } },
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
  enqueueSaleCooccurrenceUpdate: vi.fn((_uid: string, _saleId: string, pids: string[]) => {
    state.lastRecordedSaleCooccurrencePids = pids;
  }),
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

    state.getDocsLog.push({
      path: q.path,
      constraints: (q.constraints || []).map((c) => ({ __type: c.__type, field: c.field, op: c.op, value: c.value })),
      returnedCount: matched.length,
    });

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
    const tx = {
      get: async (ref: { path: string }) => makeSnap(ref.path, staged.get(ref.path)),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        staged.set(ref.path, structuredClone(data));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        const cur = staged.get(ref.path) || {};
        const next = { ...cur, ...structuredClone(patch) };
        if (
          state.requireProductIsActiveOnStockUpdate &&
          /^shops\/[^/]+\/products\/[^/]+$/.test(ref.path) &&
          typeof next.isActive !== 'boolean'
        ) {
          const err = new Error('Missing or insufficient permissions.') as Error & { code?: string };
          err.code = 'permission-denied';
          throw err;
        }
        staged.set(ref.path, next);
      },
      delete: (ref: { path: string }) => {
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

  const deleteDoc = async (ref: { path: string }) => {
    state.docs.delete(ref.path);
  };

  return {
    collection,
    doc,
    where,
    limit,
    query,
    getDoc,
    getDocs,
    runTransaction,
    writeBatch,
    deleteDoc,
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

import {
  cancelPurchase,
  createExpense,
  createPurchase,
  createSale,
  createStockAdjustment,
  deleteProduct,
  deleteSupplier,
  ensureProductsActiveStatus,
  settlePurchaseBalance,
  updateExpense,
} from './shopService';

const UID = 'shop_1';

function makePurchaseDoc(overrides: Partial<Purchase> = {}): Purchase {
  return {
    id: 'pur_1',
    ownerUid: UID,
    purchaseNumber: 'PR-260101-1001',
    purchaseDate: '2026-01-01',
    supplierId: 'sup_1',
    supplierName: 'ABC Traders',
    totalAmount: 1000,
    amountPaid: 200,
    balanceDue: 800,
    paymentMethod: 'Cash',
    totalQuantity: 10,
    itemCount: 1,
    notes: '',
    status: 'completed',
    ...overrides,
  };
}

function makeProductDoc(overrides: Partial<Product> = {}): Product {
  return {
    id: 'prod_1',
    ownerUid: UID,
    name: 'Test Shampoo',
    categoryId: 'cat_1',
    categoryName: 'Hair Care',
    brandId: 'brand_1',
    brandName: 'Brand',
    purchasePrice: 100,
    salePrice: 150,
    wholesalePrice: 130,
    currentStock: 10,
    minStockLevel: 2,
    maxStockLevel: 50,
    unit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'ABC Traders',
    expiryDate: '',
    profitMarginPct: 33.3,
    isActive: true,
    ...overrides,
  };
}

describe('financialTransactions safety regressions', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.lastRecordedSaleCooccurrencePids = [];
    state.requireProductIsActiveOnStockUpdate = false;
    state.getDocsLog = [];
  });

  it('validates balanceDue and cancelled status INSIDE settlePurchaseBalance transaction', async () => {
    const stalePurchase = makePurchaseDoc({ amountPaid: 200, balanceDue: 800 });
    // Authoritative server document already had PKR 600 settled concurrently (remaining balance = 200)
    state.docs.set(
      `shops/${UID}/purchases/pur_1`,
      makePurchaseDoc({ amountPaid: 800, balanceDue: 200 }) as unknown as Record<string, unknown>
    );
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 1000,
      totalPaid: 800,
      outstandingBalance: 200,
    });

    await expect(settlePurchaseBalance(UID, stalePurchase, 500, 'Cash')).rejects.toThrow(
      /remaining balance due \(PKR 200\)/i
    );

    // Valid payment within remaining authoritative balance succeeds
    await settlePurchaseBalance(UID, stalePurchase, 200, 'Cash');
    const updatedPurchase = state.docs.get(`shops/${UID}/purchases/pur_1`) as unknown as Purchase;
    expect(updatedPurchase.amountPaid).toBe(1000);
    expect(updatedPurchase.balanceDue).toBe(0);

    // Next attempt sees 0 due and rejects inside transaction
    await expect(settlePurchaseBalance(UID, stalePurchase, 100, 'Cash')).rejects.toThrow(
      /already fully paid/i
    );

    // Cancelled authoritative state blocks payment even if stale client snapshot says completed
    state.docs.set(
      `shops/${UID}/purchases/pur_2`,
      makePurchaseDoc({ id: 'pur_2', status: 'cancelled' }) as unknown as Record<string, unknown>
    );
    await expect(
      settlePurchaseBalance(UID, makePurchaseDoc({ id: 'pur_2', status: 'completed' }), 100, 'Cash')
    ).rejects.toThrow(/Cannot pay a cancelled purchase/i);
  });

  it('uses authoritative Firestore purchase totals during cancelPurchase when concurrent settlement occurred', async () => {
    const stalePurchase = makePurchaseDoc({ amountPaid: 200, balanceDue: 800 });
    // Authoritative Firestore purchase already settled another 300 -> amountPaid: 500, balanceDue: 500
    state.docs.set(
      `shops/${UID}/purchases/pur_1`,
      makePurchaseDoc({ amountPaid: 500, balanceDue: 500 }) as unknown as Record<string, unknown>
    );
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 1000,
      totalPaid: 500,
      outstandingBalance: 500,
    });
    state.docs.set(`shops/${UID}/products/prod_1`, makeProductDoc({ currentStock: 10 }) as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/purchaseItems/pi_1`, {
      ownerUid: UID,
      purchaseId: 'pur_1',
      productId: 'prod_1',
      productName: 'Test Shampoo',
      quantity: 10,
      baseQuantity: 10,
      status: 'completed',
    });
    state.docs.set(`shops/${UID}/inventoryBatches/batch_1`, {
      ownerUid: UID,
      purchaseId: 'pur_1',
      productId: 'prod_1',
      productName: 'Test Shampoo',
      initialBaseQty: 10,
      remainingBaseQty: 10,
      status: 'active',
    });

    await cancelPurchase(UID, stalePurchase);

    const sup = state.docs.get(`shops/${UID}/suppliers/sup_1`) as {
      totalPurchased: number;
      totalPaid: number;
      outstandingBalance: number;
    };
    expect(sup.totalPurchased).toBe(0);
    expect(sup.totalPaid).toBe(0);
    expect(sup.outstandingBalance).toBe(0);

    const prod = state.docs.get(`shops/${UID}/products/prod_1`) as unknown as Product;
    expect(prod.currentStock).toBe(0);
  });

  it('queries fresh active inventoryBatches in createSale even when caller passes empty activeBatchIds', async () => {
    state.docs.set(`shops/${UID}/products/prod_1`, makeProductDoc({ currentStock: 10, purchasePrice: 999 }) as unknown as Record<string, unknown>);
    // Concurrent purchase added batch_new with unitCostInBase: 85 (not in stale activeBatchIds: [])
    state.docs.set(`shops/${UID}/inventoryBatches/batch_new`, {
      ownerUid: UID,
      productId: 'prod_1',
      purchaseDate: '2026-01-02',
      initialBaseQty: 10,
      remainingBaseQty: 10,
      unitCostInBase: 85,
      status: 'active',
    });

    const saleId = await createSale(
      UID,
      {
        saleDate: '2026-01-03',
        paymentMethod: 'Cash',
        notes: '',
        items: [
          {
            productId: 'prod_1',
            unitName: 'Piece',
            conversionFactor: 1,
            quantity: 2,
            salePricePerUnit: 150,
          },
        ],
      },
      { activeBatchIds: [] }
    );

    const savedSale = state.docs.get(`shops/${UID}/sales/${saleId}`) as { totalCost: number };
    expect(savedSale.totalCost).toBe(170); // 2 * 85 from fresh batch, NOT stale 999 fallback
    const updatedBatch = state.docs.get(`shops/${UID}/inventoryBatches/batch_new`) as {
      remainingBaseQty: number;
    };
    expect(updatedBatch.remainingBaseQty).toBe(8);
    // Clean productId (not merged composite key "prod_1::piece") passed to co-occurrence updater
    expect(state.lastRecordedSaleCooccurrencePids).toEqual(['prod_1']);
  });

  it('blocks deleteProduct when stock, batches, or history exist and cleans up unused products safely', async () => {
    const stocked = makeProductDoc({ id: 'p_stock', currentStock: 5 });
    state.docs.set(`shops/${UID}/products/p_stock`, stocked as unknown as Record<string, unknown>);
    await expect(deleteProduct(UID, stocked)).rejects.toThrow(/while stock remains/i);

    const batched = makeProductDoc({ id: 'p_batch', currentStock: 0 });
    state.docs.set(`shops/${UID}/products/p_batch`, batched as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/inventoryBatches/b_x`, {
      ownerUid: UID,
      productId: 'p_batch',
      status: 'exhausted',
      remainingBaseQty: 0,
    });
    await expect(deleteProduct(UID, batched)).rejects.toThrow(/linked inventory batches/i);

    const historical = makeProductDoc({ id: 'p_hist', currentStock: 0 });
    state.docs.set(`shops/${UID}/products/p_hist`, historical as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/saleItems/si_1`, {
      ownerUid: UID,
      productId: 'p_hist',
    });
    await expect(deleteProduct(UID, historical)).rejects.toThrow(/historical sales or purchases/i);
    // Passing false must NEVER skip the Firestore verification query
    await expect(
      deleteProduct(UID, historical, { hasHistoricalTransactions: false })
    ).rejects.toThrow(/historical sales or purchases/i);

    const unused = makeProductDoc({ id: 'p_unused', currentStock: 0 });
    state.docs.set(`shops/${UID}/products/p_unused`, unused as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/staffCatalog/p_unused`, { ownerUid: UID, productId: 'p_unused' });
    await deleteProduct(UID, unused, { hasHistoricalTransactions: false });
    expect(state.docs.has(`shops/${UID}/products/p_unused`)).toBe(false);
    expect(state.docs.has(`shops/${UID}/staffCatalog/p_unused`)).toBe(false);
  });

  it('blocks deleteSupplier when outstanding balance or linked purchases exist', async () => {
    state.docs.set(`shops/${UID}/suppliers/sup_due`, {
      ownerUid: UID,
      name: 'Creditor',
      totalPurchased: 500,
      totalPaid: 0,
      outstandingBalance: 500,
    });
    await expect(deleteSupplier(UID, 'sup_due')).rejects.toThrow(/Cannot delete supplier/i);

    state.docs.set(`shops/${UID}/suppliers/sup_linked`, {
      ownerUid: UID,
      name: 'Linked Sup',
      totalPurchased: 0,
      totalPaid: 0,
      outstandingBalance: 0,
    });
    state.docs.set(`shops/${UID}/products/p_ref`, { ownerUid: UID, supplierId: 'sup_linked' });
    await expect(deleteSupplier(UID, 'sup_linked')).rejects.toThrow(/existing products or purchases/i);
    // Passing false must NEVER skip the Firestore verification query
    await expect(
      deleteSupplier(UID, 'sup_linked', { hasLinkedRecords: false })
    ).rejects.toThrow(/existing products or purchases/i);

    state.docs.set(`shops/${UID}/suppliers/sup_clean`, {
      ownerUid: UID,
      name: 'Clean Sup',
      totalPurchased: 0,
      totalPaid: 0,
      outstandingBalance: 0,
    });
    await deleteSupplier(UID, 'sup_clean', { hasLinkedRecords: false });
    expect(state.docs.has(`shops/${UID}/suppliers/sup_clean`)).toBe(false);
  });

  it('heals legacy products missing isActive when cancelPurchase, createPurchase, or createSale hit permission-denied', async () => {
    state.requireProductIsActiveOnStockUpdate = true;

    const legacyProd = makeProductDoc({ id: 'prod_legacy', currentStock: 10, salePrice: 10, purchasePrice: 100 });
    const legacyProdRecord = { ...legacyProd } as Record<string, unknown>;
    delete legacyProdRecord.isActive;
    state.docs.set(`shops/${UID}/products/prod_legacy`, legacyProdRecord);

    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      phone: '',
      address: '',
      totalPurchased: 1000,
      totalPaid: 1000,
      outstandingBalance: 0,
      notes: '',
    });
    state.docs.set(
      `shops/${UID}/purchases/pur_legacy`,
      makePurchaseDoc({ id: 'pur_legacy', amountPaid: 1000, balanceDue: 0 }) as unknown as Record<string, unknown>
    );
    state.docs.set(`shops/${UID}/purchaseItems/pi_legacy`, {
      ownerUid: UID,
      purchaseId: 'pur_legacy',
      purchaseDate: '2026-01-01',
      supplierId: 'sup_1',
      productId: 'prod_legacy',
      productName: 'Test Shampoo',
      quantity: 10,
      unitName: 'Piece',
      unitQuantity: 10,
      conversionFactor: 1,
      baseQuantity: 10,
      purchasePricePerUnit: 100,
      lineTotal: 1000,
      status: 'completed',
    });
    state.docs.set(`shops/${UID}/inventoryBatches/batch_legacy`, {
      ownerUid: UID,
      purchaseId: 'pur_legacy',
      productId: 'prod_legacy',
      productName: 'Test Shampoo',
      purchaseDate: '2026-01-01',
      initialBaseQty: 10,
      remainingBaseQty: 10,
      unitCostInBase: 100,
      status: 'active',
    });

    await cancelPurchase(
      UID,
      makePurchaseDoc({ id: 'pur_legacy', amountPaid: 1000, balanceDue: 0 })
    );

    const cancelledPurchase = state.docs.get(`shops/${UID}/purchases/pur_legacy`) as unknown as Purchase;
    expect(cancelledPurchase.status).toBe('cancelled');
    const healedAfterCancel = state.docs.get(`shops/${UID}/products/prod_legacy`) as unknown as Product;
    expect(healedAfterCancel.isActive).toBe(true);
    expect(healedAfterCancel.currentStock).toBe(0);

    // Next, test createPurchase on another legacy product missing isActive & extreme cost margin clamping
    const legacyProd2 = makeProductDoc({ id: 'prod_legacy_2', currentStock: 0, salePrice: 10, purchasePrice: 100 });
    const legacyProd2Record = { ...legacyProd2 } as Record<string, unknown>;
    delete legacyProd2Record.isActive;
    state.docs.set(`shops/${UID}/products/prod_legacy_2`, legacyProd2Record);

    const newPurchaseId = await createPurchase(UID, {
      purchaseDate: '2026-02-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 500,
      notes: '',
      items: [
        {
          productId: 'prod_legacy_2',
          unitName: 'Piece',
          conversionFactor: 1,
          quantity: 2,
          purchasePricePerUnit: 250,
        },
      ],
    });
    expect(newPurchaseId).toBeTruthy();
    const healedAfterPurchase = state.docs.get(`shops/${UID}/products/prod_legacy_2`) as unknown as Product;
    expect(healedAfterPurchase.isActive).toBe(true);
    expect(healedAfterPurchase.currentStock).toBe(2);
    expect(healedAfterPurchase.profitMarginPct).toBe(-1000);

    // Next, test createSale on a legacy product missing isActive
    const legacyProd3 = makeProductDoc({ id: 'prod_legacy_3', currentStock: 5 });
    const legacyProd3Record = { ...legacyProd3 } as Record<string, unknown>;
    delete legacyProd3Record.isActive;
    state.docs.set(`shops/${UID}/products/prod_legacy_3`, legacyProd3Record);

    const saleId = await createSale(UID, {
      saleDate: '2026-02-02',
      paymentMethod: 'Cash',
      notes: '',
      items: [
        {
          productId: 'prod_legacy_3',
          unitName: 'Piece',
          conversionFactor: 1,
          quantity: 1,
          salePricePerUnit: 150,
        },
      ],
    });
    expect(saleId).toBeTruthy();
    const healedAfterSale = state.docs.get(`shops/${UID}/products/prod_legacy_3`) as unknown as Product;
    expect(healedAfterSale.isActive).toBe(true);
    expect(healedAfterSale.currentStock).toBe(4);
  });

  it('ensureProductsActiveStatus only backfills products where isActive is undefined', async () => {
    const pMissing = makeProductDoc({ id: 'p_missing' });
    const pMissingRaw = { ...pMissing } as Record<string, unknown>;
    delete pMissingRaw.isActive;
    state.docs.set(`shops/${UID}/products/p_missing`, pMissingRaw);

    const pInactive = makeProductDoc({ id: 'p_inactive', isActive: false });
    state.docs.set(`shops/${UID}/products/p_inactive`, pInactive as unknown as Record<string, unknown>);

    const { isActive: _omittedActive, ...pMissingWithoutActive } = pMissing;
    await ensureProductsActiveStatus(UID, [pMissingWithoutActive as unknown as Product, pInactive]);

    expect(state.docs.get(`shops/${UID}/products/p_missing`)?.isActive).toBe(true);
    expect(state.docs.get(`shops/${UID}/products/p_inactive`)?.isActive).toBe(false);
  });

  it('validates purchase cost > 0, blocks sell price below cost, allows zero margin, and atomically updates product salePrice when changed', async () => {
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      id: 'sup_1',
      ownerUid: UID,
      name: 'ABC Traders',
      phone: '0300-1112233',
      address: 'Lahore',
      totalPurchased: 0,
      totalPaid: 0,
      outstandingBalance: 0,
      notes: '',
    });
    state.docs.set(
      `shops/${UID}/products/prod_1`,
      makeProductDoc({
        id: 'prod_1',
        currentStock: 10,
        purchasePrice: 100,
        salePrice: 150,
        profitMarginPct: 33.33,
      }) as unknown as Record<string, unknown>
    );

    // 1. Reject zero or negative purchase price
    await expect(
      createPurchase(UID, {
        purchaseDate: '2026-03-01',
        supplierId: 'sup_1',
        paymentMethod: 'Cash',
        amountPaid: 0,
        notes: '',
        items: [{ productId: 'prod_1', unitName: 'Piece', conversionFactor: 1, quantity: 5, purchasePricePerUnit: 0 }],
      })
    ).rejects.toThrow('Purchase price must be greater than zero.');

    // 2. Reject sell price < purchase cost
    await expect(
      createPurchase(UID, {
        purchaseDate: '2026-03-01',
        supplierId: 'sup_1',
        paymentMethod: 'Cash',
        amountPaid: 600,
        notes: '',
        items: [
          {
            productId: 'prod_1',
            unitName: 'Piece',
            conversionFactor: 1,
            quantity: 5,
            purchasePricePerUnit: 120,
            salePricePerUnit: 110,
          },
        ],
      })
    ).rejects.toThrow('Sell price cannot be less than purchase cost.');

    // 3. Zero margin (sell === cost) is allowed and updates salePrice & profitMarginPct
    await createPurchase(UID, {
      purchaseDate: '2026-03-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000,
      notes: '',
      items: [
        {
          productId: 'prod_1',
          unitName: 'Piece',
          conversionFactor: 1,
          quantity: 10,
          purchasePricePerUnit: 100,
          salePricePerUnit: 100,
        },
      ],
    });
    const afterZeroMargin = state.docs.get(`shops/${UID}/products/prod_1`) as unknown as Product;
    expect(afterZeroMargin.salePrice).toBe(100);
    expect(afterZeroMargin.profitMarginPct).toBe(0);
    expect(afterZeroMargin.currentStock).toBe(20);

    // 4. Higher sell price updates salePrice while keeping weighted-average cost math intact
    await createPurchase(UID, {
      purchaseDate: '2026-03-02',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1600,
      notes: '',
      items: [
        {
          productId: 'prod_1',
          unitName: 'Piece',
          conversionFactor: 1,
          quantity: 10,
          purchasePricePerUnit: 160,
          salePricePerUnit: 200,
        },
      ],
    });
    const afterPriceBump = state.docs.get(`shops/${UID}/products/prod_1`) as unknown as Product;
    // Weighted avg cost: (20*100 + 10*160) / 30 = 120
    expect(afterPriceBump.purchasePrice).toBe(120);
    expect(afterPriceBump.salePrice).toBe(200);
    expect(afterPriceBump.profitMarginPct).toBe(40);
    expect(afterPriceBump.currentStock).toBe(30);

    // 5. Omitting salePricePerUnit preserves existing salePrice
    await createPurchase(UID, {
      purchaseDate: '2026-03-03',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1200,
      notes: '',
      items: [
        {
          productId: 'prod_1',
          unitName: 'Piece',
          conversionFactor: 1,
          quantity: 10,
          purchasePricePerUnit: 120,
        },
      ],
    });
    const afterUnchangedSell = state.docs.get(`shops/${UID}/products/prod_1`) as unknown as Product;
    expect(afterUnchangedSell.salePrice).toBe(200);
    expect(afterUnchangedSell.currentStock).toBe(40);
  });

  it('createStockAdjustment (P0-2) queries only active batches for target productId and preserves FIFO deduction', async () => {
    state.docs.set(
      `shops/${UID}/products/prod_target`,
      makeProductDoc({ id: 'prod_target', currentStock: 10, purchasePrice: 100 }) as unknown as Record<string, unknown>
    );
    // 2 active batches for target product (FIFO order: b_old first, b_new second)
    state.docs.set(`shops/${UID}/inventoryBatches/b_old`, {
      ownerUid: UID,
      productId: 'prod_target',
      purchaseDate: '2026-01-01',
      initialBaseQty: 4,
      remainingBaseQty: 4,
      unitCostInBase: 90,
      status: 'active',
    });
    state.docs.set(`shops/${UID}/inventoryBatches/b_new`, {
      ownerUid: UID,
      productId: 'prod_target',
      purchaseDate: '2026-02-01',
      initialBaseQty: 6,
      remainingBaseQty: 6,
      unitCostInBase: 110,
      status: 'active',
    });
    // Historical exhausted, cancelled, and other-product batches that must NOT be scanned/returned
    for (let i = 0; i < 40; i += 1) {
      state.docs.set(`shops/${UID}/inventoryBatches/hist_${i}`, {
        ownerUid: UID,
        productId: i % 2 === 0 ? 'prod_target' : `prod_other_${i}`,
        purchaseDate: '2025-12-01',
        initialBaseQty: 10,
        remainingBaseQty: i % 2 === 0 ? 0 : 10,
        unitCostInBase: 80,
        status: i % 2 === 0 ? (i % 4 === 0 ? 'exhausted' : 'cancelled') : 'active',
      });
    }

    await createStockAdjustment(UID, {
      productId: 'prod_target',
      quantity: 6,
      adjustmentDate: '2026-03-05',
      adjustmentType: 'damaged',
      reason: 'Damaged cartons',
      notes: 'Moisture damage',
    });

    const batchQueries = state.getDocsLog.filter((q) => q.path === `shops/${UID}/inventoryBatches`);
    expect(batchQueries).toHaveLength(1);
    expect(batchQueries[0].returnedCount).toBe(2);
    expect(batchQueries[0].constraints).toEqual(
      expect.arrayContaining([
        { __type: 'where', field: 'ownerUid', op: '==', value: UID },
        { __type: 'where', field: 'productId', op: '==', value: 'prod_target' },
        { __type: 'where', field: 'status', op: '==', value: 'active' },
      ])
    );

    const updatedProd = state.docs.get(`shops/${UID}/products/prod_target`) as unknown as Product;
    expect(updatedProd.currentStock).toBe(4);
    expect(state.docs.get(`shops/${UID}/inventoryBatches/b_old`)?.remainingBaseQty).toBe(0);
    expect(state.docs.get(`shops/${UID}/inventoryBatches/b_old`)?.status).toBe('exhausted');
    expect(state.docs.get(`shops/${UID}/inventoryBatches/b_new`)?.remainingBaseQty).toBe(4);
    expect(state.docs.get(`shops/${UID}/inventoryBatches/b_new`)?.status).toBe('active');
  });

  it('cancelPurchase chunks multi-product batch lookups with `in` queries instead of scanning per product', async () => {
    const productCount = 12;
    const purchase = makePurchaseDoc({
      id: 'pur_bulk_12',
      purchaseNumber: 'PR-260301-1012',
      totalAmount: 1200,
      amountPaid: 1200,
      balanceDue: 0,
      totalQuantity: 120,
      itemCount: productCount,
    });
    state.docs.set(`shops/${UID}/purchases/pur_bulk_12`, purchase as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 1200,
      totalPaid: 1200,
      outstandingBalance: 0,
    });

    for (let i = 1; i <= productCount; i += 1) {
      const pid = `prod_bulk_${i}`;
      state.docs.set(
        `shops/${UID}/products/${pid}`,
        makeProductDoc({ id: pid, name: `Product ${i}`, currentStock: 15 }) as unknown as Record<string, unknown>
      );
      state.docs.set(`shops/${UID}/purchaseItems/pi_bulk_${i}`, {
        ownerUid: UID,
        purchaseId: 'pur_bulk_12',
        productId: pid,
        productName: `Product ${i}`,
        quantity: 10,
        baseQuantity: 10,
        status: 'completed',
      });
      state.docs.set(`shops/${UID}/inventoryBatches/batch_bulk_${i}`, {
        ownerUid: UID,
        purchaseId: 'pur_bulk_12',
        productId: pid,
        productName: `Product ${i}`,
        initialBaseQty: 10,
        remainingBaseQty: 10,
        status: 'active',
      });
      // Unrelated PO batch on same product must remain untouched
      state.docs.set(`shops/${UID}/inventoryBatches/batch_other_${i}`, {
        ownerUid: UID,
        purchaseId: 'pur_other',
        productId: pid,
        productName: `Product ${i}`,
        initialBaseQty: 5,
        remainingBaseQty: 5,
        status: 'active',
      });
    }

    await cancelPurchase(UID, purchase, 'Supplier short-shipped');

    const itemQueries = state.getDocsLog.filter((q) => q.path === `shops/${UID}/purchaseItems`);
    const batchQueries = state.getDocsLog.filter((q) => q.path === `shops/${UID}/inventoryBatches`);
    expect(itemQueries).toHaveLength(1);
    // 12 products fit into a single chunk of 30 -> 2 queries (active + exhausted), NOT 24 queries
    expect(batchQueries).toHaveLength(2);
    expect(batchQueries.every((q) => q.constraints.some((c) => c.field === 'productId' && c.op === 'in'))).toBe(true);

    const updatedPurchase = state.docs.get(`shops/${UID}/purchases/pur_bulk_12`) as unknown as Purchase;
    expect(updatedPurchase.status).toBe('cancelled');
    for (let i = 1; i <= productCount; i += 1) {
      const prod = state.docs.get(`shops/${UID}/products/prod_bulk_${i}`) as unknown as Product;
      expect(prod.currentStock).toBe(5); // 15 - 10 cancelled, other PO's 5 intact
      expect(state.docs.get(`shops/${UID}/inventoryBatches/batch_bulk_${i}`)?.status).toBe('cancelled');
      expect(state.docs.get(`shops/${UID}/inventoryBatches/batch_other_${i}`)?.status).toBe('active');
    }
    const auditLogs = Array.from(state.docs.entries()).filter(([k]) => k.startsWith(`shops/${UID}/auditLogs/`));
    expect(auditLogs).toHaveLength(1);
    expect(auditLogs[0][1].action).toBe('CANCEL_PURCHASE');
    const movements = Array.from(state.docs.entries()).filter(([k]) => k.startsWith(`shops/${UID}/stockMovements/`));
    expect(movements).toHaveLength(productCount);
    expect(movements.every(([, v]) => v.movementType === 'purchase_cancel')).toBe(true);
  });

  it('cancelPurchase skips pre-queries with preloaded hints while enforcing live tx checks & duplicate-cancel protection', async () => {
    const purchase = makePurchaseDoc({ id: 'pur_fast', itemCount: 1, totalAmount: 500, amountPaid: 200, balanceDue: 300 });
    const preloadedItem: PurchaseItem = {
      id: 'pi_fast_1',
      ownerUid: UID,
      purchaseId: 'pur_fast',
      purchaseDate: '2026-01-01',
      supplierId: 'sup_1',
      productId: 'prod_fast',
      productName: 'Fast Soap',
      quantity: 5,
      unitName: 'Piece',
      unitQuantity: 5,
      conversionFactor: 1,
      baseQuantity: 5,
      purchasePricePerUnit: 100,
      lineTotal: 500,
      status: 'completed',
    };
    const knownBatch: InventoryBatch = {
      id: 'batch_fast_1',
      ownerUid: UID,
      productId: 'prod_fast',
      productName: 'Fast Soap',
      purchaseId: 'pur_fast',
      purchaseNumber: 'PR-260101-1001',
      supplierId: 'sup_1',
      supplierName: 'ABC Traders',
      purchaseDate: '2026-01-01',
      expiryDate: '',
      initialBaseQty: 5,
      remainingBaseQty: 5,
      unitCostInBase: 100,
      status: 'active',
    };

    state.docs.set(`shops/${UID}/purchases/pur_fast`, purchase as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 500,
      totalPaid: 200,
      outstandingBalance: 300,
    });
    state.docs.set(
      `shops/${UID}/products/prod_fast`,
      makeProductDoc({ id: 'prod_fast', name: 'Fast Soap', currentStock: 5 }) as unknown as Record<string, unknown>
    );
    state.docs.set(`shops/${UID}/purchaseItems/pi_fast_1`, preloadedItem as unknown as Record<string, unknown>);
    // Simulate concurrent partial sale that reduced live remainingBaseQty from 5 -> 4 after UI snapshot was loaded
    state.docs.set(`shops/${UID}/inventoryBatches/batch_fast_1`, {
      ...knownBatch,
      remainingBaseQty: 4,
    });

    await expect(
      cancelPurchase(UID, purchase, 'Duplicate/race check', {
        preloadedItems: [preloadedItem],
        knownPurchaseBatches: [knownBatch],
      })
    ).rejects.toThrow(/already been sold or adjusted/i);
    // Zero getDocs queries were executed because hints covered purchaseItems + active batch IDs
    expect(state.getDocsLog).toHaveLength(0);

    // Restore untouched batch to full qty and cancel with zero getDocs queries
    state.docs.set(`shops/${UID}/inventoryBatches/batch_fast_1`, knownBatch as unknown as Record<string, unknown>);
    await cancelPurchase(UID, purchase, 'Confirmed cancel', {
      preloadedItems: [preloadedItem],
      knownPurchaseBatches: [knownBatch],
    });
    expect(state.getDocsLog).toHaveLength(0);
    expect((state.docs.get(`shops/${UID}/purchases/pur_fast`) as unknown as Purchase).status).toBe('cancelled');
    expect((state.docs.get(`shops/${UID}/products/prod_fast`) as unknown as Product).currentStock).toBe(0);

    // Second concurrent click holding stale status === 'completed' must reject inside transaction
    await expect(
      cancelPurchase(UID, purchase, 'Double click', {
        preloadedItems: [preloadedItem],
        knownPurchaseBatches: [knownBatch],
      })
    ).rejects.toThrow(/already cancelled/i);
  });

  it('cancelPurchase falls back to Firestore when knownPurchaseBatches lacks an exhausted batch from that PO', async () => {
    const purchase = makePurchaseDoc({ id: 'pur_exhausted', itemCount: 1 });
    const preloadedItem: PurchaseItem = {
      id: 'pi_ex_1',
      ownerUid: UID,
      purchaseId: 'pur_exhausted',
      purchaseDate: '2026-01-01',
      supplierId: 'sup_1',
      productId: 'prod_ex',
      productName: 'Sold Out Item',
      quantity: 10,
      unitName: 'Piece',
      unitQuantity: 10,
      conversionFactor: 1,
      baseQuantity: 10,
      purchasePricePerUnit: 100,
      lineTotal: 1000,
      status: 'completed',
    };

    state.docs.set(`shops/${UID}/purchases/pur_exhausted`, purchase as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 1000,
      totalPaid: 200,
      outstandingBalance: 800,
    });
    state.docs.set(
      `shops/${UID}/products/prod_ex`,
      makeProductDoc({ id: 'prod_ex', name: 'Sold Out Item', currentStock: 0 }) as unknown as Record<string, unknown>
    );
    state.docs.set(`shops/${UID}/purchaseItems/pi_ex_1`, preloadedItem as unknown as Record<string, unknown>);
    // Active-only ShopDataContext cache does NOT contain this exhausted batch!
    state.docs.set(`shops/${UID}/inventoryBatches/batch_ex_1`, {
      ownerUid: UID,
      purchaseId: 'pur_exhausted',
      productId: 'prod_ex',
      productName: 'Sold Out Item',
      initialBaseQty: 10,
      remainingBaseQty: 0,
      status: 'exhausted',
    });

    await expect(
      cancelPurchase(UID, purchase, 'Attempt cancel with active-only cache', {
        preloadedItems: [preloadedItem],
        knownPurchaseBatches: [],
      })
    ).rejects.toThrow(/already been sold or adjusted/i);
    // Preloaded items avoided purchaseItems query, while missing batch triggered targeted inventoryBatches lookup
    expect(state.getDocsLog.filter((q) => q.path === `shops/${UID}/purchaseItems`)).toHaveLength(0);
    expect(state.getDocsLog.filter((q) => q.path === `shops/${UID}/inventoryBatches`)).toHaveLength(2);
  });

  it('rounds fractional sale quantities & customer prices UP to whole PKR while preserving exact 2-decimal FIFO cost and profit', async () => {
    state.docs.set(
      `shops/${UID}/products/prod_frac`,
      makeProductDoc({
        id: 'prod_frac',
        name: 'Loose Cereal',
        purchasePrice: 22.22,
        salePrice: 101,
        wholesalePrice: 95,
        currentStock: 10,
      }) as unknown as Record<string, unknown>
    );
    state.docs.set(`shops/${UID}/inventoryBatches/batch_frac_1`, {
      ownerUid: UID,
      productId: 'prod_frac',
      productName: 'Loose Cereal',
      purchaseId: 'pur_frac_1',
      purchaseNumber: 'PR-260101-1001',
      purchaseDate: '2026-01-01',
      supplierId: 'sup_1',
      supplierName: 'ABC Traders',
      initialBaseQty: 10,
      remainingBaseQty: 10,
      unitCostInBase: 22.22,
      expiryDate: '',
      status: 'active',
    });

    const saleId = await createSale(UID, {
      saleDate: '2026-03-10',
      paymentMethod: 'Cash',
      notes: '',
      items: [
        {
          productId: 'prod_frac',
          quantity: 1.5,
          salePricePerUnit: 101,
        },
      ],
    });

    const savedSale = state.docs.get(`shops/${UID}/sales/${saleId}`);
    expect(savedSale?.totalAmount).toBe(152); // ceil(1.5 * 101 = 151.5) -> 152 PKR
    expect(savedSale?.totalCost).toBe(33.33); // 1.5 * 22.22 preserved at 2 decimals
    expect(savedSale?.totalProfit).toBe(118.67); // 152 - 33.33 preserved at 2 decimals

    const saleItems = Array.from(state.docs.entries())
      .filter(([k]) => k.startsWith(`shops/${UID}/saleItems/`))
      .map(([, v]) => v);
    expect(saleItems).toHaveLength(1);
    expect(saleItems[0].salePricePerUnit).toBe(101);
    expect(saleItems[0].lineTotal).toBe(152);
    expect(saleItems[0].purchasePriceAtSale).toBe(22.22);
    expect(saleItems[0].lineCost).toBe(33.33);
    expect(saleItems[0].lineProfit).toBe(118.67);
  });

  it('rounds purchase customer totals & sell prices UP while preserving internal 2-decimal unitCostInBase and weighted purchasePrice', async () => {
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 0,
      totalPaid: 0,
      outstandingBalance: 0,
    });
    state.docs.set(
      `shops/${UID}/products/prod_bulk_45`,
      makeProductDoc({
        id: 'prod_bulk_45',
        name: 'Packaged Diapers',
        purchasePrice: 0,
        salePrice: 30,
        wholesalePrice: 28,
        currentStock: 0,
        unit: 'Piece',
        baseUnit: 'Piece',
        packagingUnits: [
          {
            unitName: 'Piece',
            conversionQty: 1,
            allowPurchase: true,
            allowSale: true,
            purchasePrice: 0,
            salePrice: 30,
            wholesalePrice: 28,
          },
          {
            unitName: 'Carton',
            conversionQty: 45,
            containsQty: 45,
            parentUnitName: 'Piece',
            allowPurchase: true,
            allowSale: true,
            purchasePrice: 1000,
            salePrice: 1350,
            wholesalePrice: 1260,
          },
        ],
      }) as unknown as Record<string, unknown>
    );

    const purchaseId = await createPurchase(UID, {
      purchaseDate: '2026-03-11',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 400.25,
      notes: '',
      items: [
        {
          productId: 'prod_bulk_45',
          unitName: 'Carton',
          conversionFactor: 45,
          quantity: 1,
          purchasePricePerUnit: 999.4,
          salePricePerUnit: 1350.2,
        },
      ],
    });

    const savedPurchase = state.docs.get(`shops/${UID}/purchases/${purchaseId}`);
    expect(savedPurchase?.totalAmount).toBe(1000);
    expect(savedPurchase?.amountPaid).toBe(401);
    expect(savedPurchase?.balanceDue).toBe(599);

    const batches = Array.from(state.docs.entries())
      .filter(([k]) => k.startsWith(`shops/${UID}/inventoryBatches/`))
      .map(([, v]) => v);
    expect(batches).toHaveLength(1);
    expect(batches[0].unitCostInBase).toBe(22.22); // 1000 / 45 preserved at 2 decimals

    const updatedProd = state.docs.get(`shops/${UID}/products/prod_bulk_45`) as unknown as Product;
    expect(updatedProd.purchasePrice).toBe(22.22); // internal avg cost stays 2 decimals
    expect(updatedProd.salePrice).toBe(31); // ceil(1351 / 45 = 30.022) -> 31 whole PKR
    expect(updatedProd.packagingUnits?.find((u) => u.unitName === 'Carton')?.salePrice).toBe(1351);
  });

  it('settles legacy decimal purchase balances cleanly to zero and rounds expense amounts UP', async () => {
    const legacyPurchase = makePurchaseDoc({
      id: 'pur_legacy_dec',
      totalAmount: 1000.5,
      amountPaid: 500,
      balanceDue: 500.5,
    });
    state.docs.set(`shops/${UID}/purchases/pur_legacy_dec`, legacyPurchase as unknown as Record<string, unknown>);
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 1000.5,
      totalPaid: 500,
      outstandingBalance: 500.5,
    });

    await expect(settlePurchaseBalance(UID, legacyPurchase, 502, 'Cash')).rejects.toThrow(
      /remaining balance due \(PKR 501\)/i
    );

    await settlePurchaseBalance(UID, legacyPurchase, 501, 'Cash');
    const settled = state.docs.get(`shops/${UID}/purchases/pur_legacy_dec`);
    expect(settled?.balanceDue).toBe(0);
    expect(settled?.amountPaid).toBe(1001);

    const expId = await createExpense(UID, {
      title: 'Electricity Bill',
      categoryId: 'cat_exp',
      categoryName: 'Utilities',
      amount: 101.25,
      expenseDate: '2026-03-11',
      paymentMethod: 'Cash',
      notes: '',
    });
    expect(state.docs.get(`shops/${UID}/expenses/${expId}`)?.amount).toBe(102);

    await updateExpense(UID, expId, {
      title: 'Electricity Bill',
      categoryId: 'cat_exp',
      categoryName: 'Utilities',
      amount: 205.01,
      expenseDate: '2026-03-11',
      paymentMethod: 'Online',
      notes: 'Updated',
    });
    expect(state.docs.get(`shops/${UID}/expenses/${expId}`)?.amount).toBe(206);
  });

  it('keeps duplicate purchase rows with different rates or conversion factors separate while merging identical rows', async () => {
    state.docs.set(`shops/${UID}/suppliers/sup_1`, {
      ownerUid: UID,
      name: 'ABC Traders',
      totalPurchased: 0,
      totalPaid: 0,
      outstandingBalance: 0,
    });
    state.docs.set(
      `shops/${UID}/products/prod_rate_split`,
      makeProductDoc({
        id: 'prod_rate_split',
        name: 'Rate Split Item',
        currentStock: 0,
        purchasePrice: 0,
        salePrice: 200,
        unit: 'Piece',
        baseUnit: 'Piece',
      }) as unknown as Record<string, unknown>
    );

    const purchaseId = await createPurchase(UID, {
      purchaseDate: '2026-03-12',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 500,
      notes: 'Mixed rate lots',
      items: [
        // Two identical rows (same product/unit/conv/expiry/rate) -> should merge to qty 5 @ 100 = 500
        {
          productId: 'prod_rate_split',
          unitName: 'Piece',
          conversionFactor: 1,
          expiryDate: '2027-01-01',
          quantity: 2,
          purchasePricePerUnit: 100,
        },
        {
          productId: 'prod_rate_split',
          unitName: 'Piece',
          conversionFactor: 1,
          expiryDate: '2027-01-01',
          quantity: 3,
          purchasePricePerUnit: 100,
        },
        // Same product/unit/expiry, different purchase rate -> must remain separate: qty 4 @ 150 = 600
        {
          productId: 'prod_rate_split',
          unitName: 'Piece',
          conversionFactor: 1,
          expiryDate: '2027-01-01',
          quantity: 4,
          purchasePricePerUnit: 150,
        },
        // Same product/unit/expiry/rate (150), different conversionFactor (6) -> must remain separate: qty 1 * 6 = 6 @ 25/base
        {
          productId: 'prod_rate_split',
          unitName: 'Piece',
          conversionFactor: 6,
          expiryDate: '2027-01-01',
          quantity: 1,
          purchasePricePerUnit: 150,
        },
      ],
    });

    // Expected total: (5 * 100) + (4 * 150) + (1 * 150) = 500 + 600 + 150 = 1250
    // Expected balanceDue: 1250 - 500 = 750
    // Expected totalQuantity (base units): 5 + 4 + 6 = 15
    const savedPurchase = state.docs.get(`shops/${UID}/purchases/${purchaseId}`);
    expect(savedPurchase?.totalAmount).toBe(1250);
    expect(savedPurchase?.amountPaid).toBe(500);
    expect(savedPurchase?.balanceDue).toBe(750);
    expect(savedPurchase?.totalQuantity).toBe(15);
    expect(savedPurchase?.itemCount).toBe(3);

    const savedSupplier = state.docs.get(`shops/${UID}/suppliers/sup_1`);
    expect(savedSupplier?.totalPurchased).toBe(1250);
    expect(savedSupplier?.totalPaid).toBe(500);
    expect(savedSupplier?.outstandingBalance).toBe(750);

    const purchaseItems = Array.from(state.docs.entries())
      .filter(([k, v]) => k.startsWith(`shops/${UID}/purchaseItems/`) && v.purchaseId === purchaseId)
      .map(([, v]) => v);
    expect(purchaseItems).toHaveLength(3);
    expect(
      purchaseItems
        .map((it) => ({
          conv: it.conversionFactor,
          qty: it.unitQuantity,
          baseQty: it.baseQuantity,
          rate: it.purchasePricePerUnit,
          lineTotal: it.lineTotal,
        }))
        .sort((a, b) => Number(a.lineTotal) - Number(b.lineTotal))
    ).toEqual([
      { conv: 6, qty: 1, baseQty: 6, rate: 150, lineTotal: 150 },
      { conv: 1, qty: 5, baseQty: 5, rate: 100, lineTotal: 500 },
      { conv: 1, qty: 4, baseQty: 4, rate: 150, lineTotal: 600 },
    ]);

    const batches = Array.from(state.docs.entries())
      .filter(([k, v]) => k.startsWith(`shops/${UID}/inventoryBatches/`) && v.purchaseId === purchaseId)
      .map(([, v]) => v);
    expect(batches).toHaveLength(3);
    expect(
      batches
        .map((b) => ({
          qty: b.initialBaseQty,
          unitCostInBase: b.unitCostInBase,
        }))
        .sort((a, b) => Number(a.unitCostInBase) - Number(b.unitCostInBase))
    ).toEqual([
      { qty: 6, unitCostInBase: 25 },
      { qty: 5, unitCostInBase: 100 },
      { qty: 4, unitCostInBase: 150 },
    ]);

    const updatedProd = state.docs.get(`shops/${UID}/products/prod_rate_split`) as unknown as Product;
    expect(updatedProd.currentStock).toBe(15);
    // Weighted avg cost: 1250 / 15 = 83.33
    expect(updatedProd.purchasePrice).toBe(83.33);
  });
});
