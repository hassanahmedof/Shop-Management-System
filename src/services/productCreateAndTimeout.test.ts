// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product, StaffCatalogItem, StorefrontCatalogItem } from '../types/shop';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  storage: new Map<string, string>(),
  sheetsTasks: [] as unknown[],
  hangStaffQuery: false,
  hangOrdersQuery: false,
  hangOrderItemsQuery: false,
  hangProductGetDoc: false,
  hangProjectionExistsGetDoc: false,
  hangNextBatchCommit: false,
  rejectNextBatchCommitWith: null as Error | null,
  rejectStaffQueryWith: null as Error | null,
  resolveHungStaff: null as (() => void) | null,
  resolveHungOrders: null as (() => void) | null,
  resolveHungBatchCommit: null as (() => void) | null,
  rejectHungBatchCommit: null as ((err: Error) => void) | null,
  projectionBatchCommits: 0,
  batchCommitAttempts: 0,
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
  enqueueSheetsBackgroundTask: (task: unknown) => {
    state.sheetsTasks.push(task);
  },
}));

vi.mock('firebase/firestore', () => {
  interface DocRef {
    __type: 'doc';
    path: string;
    id: string;
  }
  interface ColRef {
    __type: 'collection';
    path: string;
  }
  interface QuerySpec {
    __type: 'query';
    col: ColRef;
    filters: Array<{ field: string; op: string; value: unknown }>;
  }

  const doc = (_dbOrCol: unknown, ...segs: string[]): DocRef => {
    if (segs.length === 0 && (_dbOrCol as ColRef)?.__type === 'collection') {
      const col = _dbOrCol as ColRef;
      const id = `auto_${state.autoIdSeq++}`;
      return { __type: 'doc', path: `${col.path}/${id}`, id };
    }
    const path = segs.join('/');
    const id = segs[segs.length - 1] || '';
    return { __type: 'doc', path, id };
  };

  const collection = (_db: unknown, ...segs: string[]): ColRef => ({
    __type: 'collection',
    path: segs.join('/'),
  });

  const where = (field: string, op: string, value: unknown) => ({
    __kind: 'where' as const,
    field,
    op,
    value,
  });

  const orderBy = (field: string, dir = 'asc') => ({
    __kind: 'orderBy' as const,
    field,
    dir,
  });

  const limit = (count: number) => ({
    __kind: 'limit' as const,
    count,
  });

  const startAfter = (cursor: unknown) => ({
    __kind: 'startAfter' as const,
    cursor,
  });

  const documentId = () => '__name__';

  const query = (
    colOrQuery: ColRef | QuerySpec,
    ...constraints: Array<
      | { __kind: 'where'; field: string; op: string; value: unknown }
      | { __kind: 'orderBy' }
      | { __kind: 'limit' }
      | { __kind: 'startAfter' }
    >
  ): QuerySpec => {
    const base: QuerySpec =
      colOrQuery.__type === 'query'
        ? { ...colOrQuery, filters: [...colOrQuery.filters] }
        : { __type: 'query', col: colOrQuery, filters: [] };
    for (const c of constraints) {
      if (c.__kind === 'where') {
        base.filters.push({ field: c.field, op: c.op, value: c.value });
      }
    }
    return base;
  };

  const getDoc = async (ref: DocRef) => {
    if (state.hangProductGetDoc && ref.path.includes('/products/')) {
      return await new Promise<never>(() => {});
    }
    if (
      state.hangProjectionExistsGetDoc &&
      (ref.path.includes('/staffCatalog/') || ref.path.includes('/storefrontCatalog/'))
    ) {
      return await new Promise<never>(() => {});
    }
    const data = state.docs.get(ref.path);
    return {
      id: ref.id,
      exists: () => Boolean(data),
      data: () => (data ? { ...data } : undefined),
    };
  };

  const evaluateQueryDocs = (spec: QuerySpec) => {
    const prefix = `${spec.col.path}/`;
    const matches: Array<{ id: string; data: () => Record<string, unknown> }> = [];
    for (const [path, raw] of state.docs.entries()) {
      if (!path.startsWith(prefix)) continue;
      const rest = path.slice(prefix.length);
      if (rest.includes('/')) continue;
      const ok = spec.filters.every((f) => {
        if (f.op === '==') return raw[f.field] === f.value;
        if (f.op === 'in' && f.field === '__name__' && Array.isArray(f.value)) {
          return f.value.includes(rest);
        }
        return true;
      });
      if (ok) {
        matches.push({ id: rest, data: () => ({ ...raw }) });
      }
    }
    return {
      empty: matches.length === 0,
      docs: matches,
      size: matches.length,
    };
  };

  const getDocs = async (colOrQuery: ColRef | QuerySpec) => {
    const spec: QuerySpec =
      colOrQuery.__type === 'query'
        ? colOrQuery
        : { __type: 'query', col: colOrQuery, filters: [] };

    if (spec.col.path.endsWith('/staff')) {
      if (state.rejectStaffQueryWith) {
        throw state.rejectStaffQueryWith;
      }
      if (state.hangStaffQuery) {
        await new Promise<void>((resolve) => {
          state.resolveHungStaff = resolve;
        });
      }
    }

    if (spec.col.path.endsWith('/websiteOrders') && state.hangOrdersQuery) {
      await new Promise<void>((resolve) => {
        state.resolveHungOrders = resolve;
      });
    }

    if (spec.col.path.includes('/websiteOrders/') && spec.col.path.endsWith('/items')) {
      if (state.hangOrderItemsQuery) {
        return await new Promise<never>(() => {});
      }
    }

    return evaluateQueryDocs(spec);
  };

  const getCountFromServer = async (colOrQuery: ColRef | QuerySpec) => {
    const snap = await getDocs(colOrQuery);
    return { data: () => ({ count: snap.size }) };
  };

  const serverTimestamp = () => ({ __serverTimestamp: true });

  const writeBatch = () => {
    const queuedOps: Array<() => void> = [];
    let isProjectionBatch = false;
    return {
      set(ref: DocRef, data: Record<string, unknown>) {
        if (ref.path.includes('/staffCatalog/') || ref.path.includes('/storefrontCatalog/')) {
          isProjectionBatch = true;
        }
        queuedOps.push(() => {
          state.docs.set(ref.path, { ...data });
        });
      },
      update(ref: DocRef, data: Record<string, unknown>) {
        queuedOps.push(() => {
          const existing = { ...(state.docs.get(ref.path) || {}) };
          for (const [k, v] of Object.entries(data)) {
            if (v && typeof v === 'object' && '__deleteField' in v) {
              delete existing[k];
            } else {
              existing[k] = v;
            }
          }
          state.docs.set(ref.path, existing);
        });
      },
      delete(ref: DocRef) {
        isProjectionBatch = true;
        queuedOps.push(() => {
          state.docs.delete(ref.path);
        });
      },
      async commit() {
        state.batchCommitAttempts += 1;
        if (state.rejectNextBatchCommitWith) {
          const err = state.rejectNextBatchCommitWith;
          state.rejectNextBatchCommitWith = null;
          throw err;
        }
        if (state.hangNextBatchCommit) {
          state.hangNextBatchCommit = false;
          await new Promise<void>((resolve, reject) => {
            state.resolveHungBatchCommit = resolve;
            state.rejectHungBatchCommit = reject;
          });
        }
        for (const op of queuedOps) op();
        if (isProjectionBatch) {
          state.projectionBatchCommits += 1;
        }
      },
    };
  };

  return {
    collection,
    deleteField: () => ({ __deleteField: true }),
    doc,
    documentId,
    getCountFromServer,
    getDoc,
    getDocs,
    limit,
    orderBy,
    query,
    serverTimestamp,
    startAfter,
    where,
    writeBatch,
  };
});

import {
  CatalogProjectionTimeoutError,
  clearCachedCatalogProjectionContext,
  clearCatalogProjectionRetries,
  enqueueCatalogProjectionRetry,
  flushPendingCatalogProjectionRetries,
  getCatalogProjectionTimeoutMs,
  loadCatalogProjectionRetries,
  rebuildAllCatalogProjections,
  setCatalogProjectionTimeoutMs,
  setStorefrontCatalogEnabled,
  syncCatalogProjectionsForProducts,
} from './catalogProjectionService';
import { createProduct, updateProduct } from './productService';

const SHOP_ID = 'shop_timeout_test';

function setupMockStorage() {
  (globalThis as unknown as { localStorage?: Storage }).localStorage = {
    get length() {
      return state.storage.size;
    },
    clear() {
      state.storage.clear();
    },
    getItem(key: string) {
      return state.storage.get(key) ?? null;
    },
    key(idx: number) {
      return Array.from(state.storage.keys())[idx] ?? null;
    },
    removeItem(key: string) {
      state.storage.delete(key);
    },
    setItem(key: string, value: string) {
      state.storage.set(key, String(value));
    },
  } as Storage;
}

describe('createProduct/updateProduct non-blocking sync & catalogProjectionService timeout protection', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.storage.clear();
    state.sheetsTasks = [];
    state.hangStaffQuery = false;
    state.hangOrdersQuery = false;
    state.hangOrderItemsQuery = false;
    state.hangProductGetDoc = false;
    state.hangProjectionExistsGetDoc = false;
    state.hangNextBatchCommit = false;
    state.rejectNextBatchCommitWith = null;
    state.rejectStaffQueryWith = null;
    state.resolveHungStaff = null;
    state.resolveHungOrders = null;
    state.resolveHungBatchCommit = null;
    state.rejectHungBatchCommit = null;
    state.projectionBatchCommits = 0;
    state.batchCommitAttempts = 0;
    setupMockStorage();
    clearCachedCatalogProjectionContext();
    clearCatalogProjectionRetries(SHOP_ID);
    setCatalogProjectionTimeoutMs(40);
  });

  afterEach(() => {
    clearCachedCatalogProjectionContext();
  });

  it('commits product, storefrontCatalog, opening stock movement/batch (or skips opening docs for zero stock), and storefront toggle cleanly', async () => {
    state.docs.set(`shops/${SHOP_ID}/staff/s1`, {
      ownerUid: SHOP_ID,
      authUid: 'staff_uid_a',
      isActive: true,
      permissions: { canAddSales: true, canViewStock: true },
    });

    const zeroStockId = await createProduct(SHOP_ID, {
      name: 'Zero Stock Soap',
      categoryId: 'cat_1',
      categoryName: 'Bath',
      brandId: 'br_1',
      brandName: 'CleanCo',
      purchasePrice: 45,
      salePrice: 60.2,
      wholesalePrice: 55.1,
      currentStock: 0,
      minStockLevel: 5,
      maxStockLevel: 50,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Main',
      expiryDate: '',
      isActive: true,
    });

    const sfZero = state.docs.get(
      `shops/${SHOP_ID}/storefrontCatalog/${zeroStockId}`
    ) as StorefrontCatalogItem | undefined;
    expect(sfZero?.salePrice).toBe(61);
    expect(
      Array.from(state.docs.keys()).filter((k) => k.includes('/stockMovements/'))
    ).toHaveLength(0);
    expect(
      Array.from(state.docs.keys()).filter((k) => k.includes('/inventoryBatches/'))
    ).toHaveLength(0);

    await vi.waitFor(() => {
      const sc = state.docs.get(
        `shops/${SHOP_ID}/staffCatalog/${zeroStockId}`
      ) as StaffCatalogItem | undefined;
      expect(sc?.allowedStaffUids).toEqual(['staff_uid_a']);
    });

    // With storefront disabled + opening stock > 0
    setStorefrontCatalogEnabled(SHOP_ID, false);
    const stockedId = await createProduct(SHOP_ID, {
      name: 'Opening Stock Milk',
      categoryId: 'cat_1',
      categoryName: 'Dairy',
      brandId: 'br_1',
      brandName: 'CleanCo',
      purchasePrice: 120.5,
      salePrice: 140.1,
      wholesalePrice: 135,
      currentStock: 24,
      minStockLevel: 4,
      maxStockLevel: 100,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Main',
      expiryDate: '',
      isActive: true,
    });

    expect(state.docs.get(`shops/${SHOP_ID}/storefrontCatalog/${stockedId}`)).toBeUndefined();
    const movements = Array.from(state.docs.entries()).filter(([k]) =>
      k.includes('/stockMovements/')
    );
    const batches = Array.from(state.docs.entries()).filter(([k]) =>
      k.includes('/inventoryBatches/')
    );
    expect(movements).toHaveLength(1);
    expect(movements[0][1].movementType).toBe('initial_stock');
    expect(movements[0][1].baseQuantity).toBe(24);
    expect(batches).toHaveLength(1);
    expect(batches[0][1].purchaseNumber).toBe('OPENING');
    expect(batches[0][1].unitCostInBase).toBe(120.5);
    expect(state.sheetsTasks).toHaveLength(2);
  });

  it('returns from createProduct immediately even when background staff sync hangs or fails, and enqueues retry without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      state.hangStaffQuery = true;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const start = Date.now();
      const prodId = await createProduct(SHOP_ID, {
        name: 'Unblocked Biscuit',
        categoryId: 'cat_1',
        categoryName: 'Snacks',
        brandId: 'br_1',
        brandName: 'BakeCo',
        purchasePrice: 20,
        salePrice: 30,
        wholesalePrice: 28,
        currentStock: 10,
        minStockLevel: 2,
        maxStockLevel: 40,
        unit: 'Pack',
        baseUnit: 'Pack',
        supplierId: 'sup_1',
        supplierName: 'Dist',
        expiryDate: '',
        isActive: true,
      });
      const elapsed = Date.now() - start;

      // Resolves synchronously after main batch without waiting for background staff timeout
      expect(prodId).toBeTruthy();
      expect(elapsed).toBeLessThan(35);
      expect(state.docs.get(`shops/${SHOP_ID}/products/${prodId}`)).toBeTruthy();
      expect(
        state.docs.get(`shops/${SHOP_ID}/storefrontCatalog/${prodId}`)
      ).toBeTruthy();

      // Background timeout triggers enqueueCatalogProjectionRetry cleanly
      await vi.waitFor(() => {
        expect(loadCatalogProjectionRetries(SHOP_ID)).toContain(prodId);
      });

      // Late completion of hung staff query must not write staffCatalog or poison context cache
      state.hangStaffQuery = false;
      state.resolveHungStaff?.();
      await new Promise((r) => setTimeout(r, 25));

      expect(state.docs.get(`shops/${SHOP_ID}/staffCatalog/${prodId}`)).toBeUndefined();

      // Clear retries and verify a non-timeout rejection in background also enqueues retry safely
      clearCatalogProjectionRetries(SHOP_ID);
      clearCachedCatalogProjectionContext(SHOP_ID);
      state.rejectStaffQueryWith = new Error('Simulated Firestore unavailability');

      const prodId2 = await createProduct(SHOP_ID, {
        name: 'Retry On Error',
        categoryId: 'cat_1',
        categoryName: 'Snacks',
        brandId: 'br_1',
        brandName: 'BakeCo',
        purchasePrice: 10,
        salePrice: 15,
        wholesalePrice: 14,
        currentStock: 0,
        minStockLevel: 1,
        maxStockLevel: 10,
        unit: 'Piece',
        baseUnit: 'Piece',
        supplierId: '',
        supplierName: 'Walk-in',
        expiryDate: '',
        isActive: true,
      });

      await vi.waitFor(() => {
        expect(loadCatalogProjectionRetries(SHOP_ID)).toContain(prodId2);
      });

      warnSpy.mockRestore();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('guards every Firestore phase in syncCatalogProjectionsForProducts against hangs and prevents stale/superseded runs from committing', async () => {
    expect(getCatalogProjectionTimeoutMs()).toBe(40);

    // 1. Hanging websiteOrders query times out cleanly and retries are queued
    state.hangOrdersQuery = true;
    await expect(
      syncCatalogProjectionsForProducts(SHOP_ID, ['p_orders'], {
        preloadedProducts: [
          {
            id: 'p_orders',
            ownerUid: SHOP_ID,
            name: 'Milk',
            categoryId: 'c1',
            categoryName: 'Dairy',
            brandId: 'b1',
            brandName: 'Farm',
            purchasePrice: 50,
            salePrice: 60,
            wholesalePrice: 58,
            currentStock: 10,
            minStockLevel: 2,
            maxStockLevel: 20,
            unit: 'Pack',
            baseUnit: 'Pack',
            supplierId: '',
            supplierName: '',
            expiryDate: '',
            profitMarginPct: 16.7,
            isActive: true,
          } satisfies Product,
        ],
        allowedStaffUids: ['u1'],
        syncStaff: true,
        syncStorefront: true,
        throwOnError: true,
        timeoutMs: 25,
      })
    ).rejects.toBeInstanceOf(CatalogProjectionTimeoutError);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toContain('p_orders');
    state.hangOrdersQuery = false;
    state.resolveHungOrders?.();
    await new Promise((r) => setTimeout(r, 10));
    clearCatalogProjectionRetries(SHOP_ID);

    // 2. Hanging product getDoc times out
    state.hangProductGetDoc = true;
    await expect(
      syncCatalogProjectionsForProducts(SHOP_ID, ['p_missing_hang'], {
        allowedStaffUids: [],
        pendingReservedByProduct: new Map(),
        throwOnError: true,
        timeoutMs: 20,
      })
    ).rejects.toBeInstanceOf(CatalogProjectionTimeoutError);
    state.hangProductGetDoc = false;
    clearCatalogProjectionRetries(SHOP_ID);

    // 3. Hanging deleted-candidate getDoc probe times out
    state.hangProjectionExistsGetDoc = true;
    await expect(
      syncCatalogProjectionsForProducts(SHOP_ID, ['p_deleted_hang'], {
        allowedStaffUids: [],
        pendingReservedByProduct: new Map(),
        throwOnError: true,
        timeoutMs: 20,
      })
    ).rejects.toBeInstanceOf(CatalogProjectionTimeoutError);
    state.hangProjectionExistsGetDoc = false;
    clearCatalogProjectionRetries(SHOP_ID);

    // 4. Hanging batch.commit() times out cleanly and retries are queued
    state.hangNextBatchCommit = true;
    await expect(
      syncCatalogProjectionsForProducts(SHOP_ID, ['p_commit_hang'], {
        preloadedProducts: [
          {
            id: 'p_commit_hang',
            ownerUid: SHOP_ID,
            name: 'Tea',
            categoryId: 'c1',
            categoryName: 'Drinks',
            brandId: 'b1',
            brandName: 'Tapal',
            purchasePrice: 100,
            salePrice: 120,
            wholesalePrice: 115,
            currentStock: 5,
            minStockLevel: 1,
            maxStockLevel: 20,
            unit: 'Pack',
            baseUnit: 'Pack',
            supplierId: '',
            supplierName: '',
            expiryDate: '',
            profitMarginPct: 16.7,
            isActive: true,
          },
        ],
        allowedStaffUids: [],
        pendingReservedByProduct: new Map(),
        throwOnError: true,
        timeoutMs: 25,
      })
    ).rejects.toBeInstanceOf(CatalogProjectionTimeoutError);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toContain('p_commit_hang');
    clearCatalogProjectionRetries(SHOP_ID);

    // 5. Superseded older run finishing late does NOT overwrite newer run's projection
    clearCachedCatalogProjectionContext(SHOP_ID);
    state.hangStaffQuery = true;
    const oldRun = syncCatalogProjectionsForProducts(SHOP_ID, ['p_race'], {
      preloadedProducts: [
        {
          id: 'p_race',
          ownerUid: SHOP_ID,
          name: 'Stale Name',
          categoryId: 'c1',
          categoryName: 'Food',
          brandId: 'b1',
          brandName: 'Co',
          purchasePrice: 10,
          salePrice: 20,
          wholesalePrice: 18,
          currentStock: 3,
          minStockLevel: 1,
          maxStockLevel: 10,
          unit: 'Piece',
          baseUnit: 'Piece',
          supplierId: '',
          supplierName: '',
          expiryDate: '',
          profitMarginPct: 50,
          isActive: true,
        },
      ],
      pendingReservedByProduct: new Map(),
      suppressRetryEnqueue: true,
      timeoutMs: 200,
    });

    // Newer run runs concurrently and completes immediately with pre-provided staff list
    state.hangStaffQuery = false;
    await syncCatalogProjectionsForProducts(SHOP_ID, ['p_race'], {
      preloadedProducts: [
        {
          id: 'p_race',
          ownerUid: SHOP_ID,
          name: 'Fresh Name',
          categoryId: 'c1',
          categoryName: 'Food',
          brandId: 'b1',
          brandName: 'Co',
          purchasePrice: 10,
          salePrice: 25,
          wholesalePrice: 22,
          currentStock: 8,
          minStockLevel: 1,
          maxStockLevel: 10,
          unit: 'Piece',
          baseUnit: 'Piece',
          supplierId: '',
          supplierName: '',
          expiryDate: '',
          profitMarginPct: 60,
          isActive: true,
        },
      ],
      allowedStaffUids: ['u_fresh'],
      pendingReservedByProduct: new Map(),
    });

    state.resolveHungStaff?.();
    await oldRun;

    const finalStaffDoc = state.docs.get(
      `shops/${SHOP_ID}/staffCatalog/p_race`
    ) as StaffCatalogItem | undefined;
    expect(finalStaffDoc?.name).toBe('Fresh Name');
    expect(finalStaffDoc?.salePrice).toBe(25);
  });

  it('returns from updateProduct immediately after batch.commit() even when background projection sync hangs or fails, and enqueues retry without unhandled rejections', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);

    try {
      state.docs.set(`shops/${SHOP_ID}/staff/s1`, {
        ownerUid: SHOP_ID,
        authUid: 'staff_uid_a',
        isActive: true,
        permissions: { canAddSales: true, canViewStock: true },
      });
      state.docs.set(`shops/${SHOP_ID}/products/prod_upd_1`, {
        ownerUid: SHOP_ID,
        name: 'Initial Tea',
        categoryId: 'cat_1',
        categoryName: 'Drinks',
        brandId: 'br_1',
        brandName: 'Tapal',
        purchasePrice: 70,
        salePrice: 85,
        wholesalePrice: 80,
        currentStock: 12,
        minStockLevel: 2,
        maxStockLevel: 50,
        unit: 'Pack',
        baseUnit: 'Pack',
        packagingUnits: [{ name: 'Pack', conversionFactor: 1, salePrice: 85, wholesalePrice: 80, isBase: true }],
        originType: '',
        bottleSize: '',
        storageLocation: '',
        isReturnable: false,
        returnableUnitName: '',
        depositPerReturnable: 0,
        emptyContainersOnHand: 0,
        supplierId: 'sup_1',
        supplierName: 'Main',
        expiryDate: '',
        profitMarginPct: 17.6,
        isActive: true,
      });

      // 1. Healthy update commits immediately and updates staffCatalog & storefrontCatalog in background
      await updateProduct(SHOP_ID, 'prod_upd_1', {
        name: 'Updated Tea',
        categoryId: 'cat_1',
        categoryName: 'Drinks',
        brandId: 'br_1',
        brandName: 'Tapal',
        purchasePrice: 72,
        salePrice: 90.2,
        wholesalePrice: 85.1,
        minStockLevel: 2,
        maxStockLevel: 50,
        unit: 'Pack',
        baseUnit: 'Pack',
        supplierId: 'sup_1',
        supplierName: 'Main',
        expiryDate: '',
        isActive: true,
      });

      expect(state.docs.get(`shops/${SHOP_ID}/products/prod_upd_1`)?.name).toBe('Updated Tea');
      expect(state.docs.get(`shops/${SHOP_ID}/products/prod_upd_1`)?.salePrice).toBe(91);
      expect(state.sheetsTasks).toHaveLength(1);
      await vi.waitFor(() => {
        const sc = state.docs.get(
          `shops/${SHOP_ID}/staffCatalog/prod_upd_1`
        ) as StaffCatalogItem | undefined;
        const sf = state.docs.get(
          `shops/${SHOP_ID}/storefrontCatalog/prod_upd_1`
        ) as StorefrontCatalogItem | undefined;
        expect(sc?.name).toBe('Updated Tea');
        expect(sc?.salePrice).toBe(91);
        expect(sf?.name).toBe('Updated Tea');
        expect(sf?.salePrice).toBe(91);
      });

      // 2. Hung projection sync must not block updateProduct and must enqueue retry on timeout
      clearCachedCatalogProjectionContext(SHOP_ID);
      clearCatalogProjectionRetries(SHOP_ID);
      state.hangStaffQuery = true;
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const start = Date.now();
      await updateProduct(SHOP_ID, 'prod_upd_1', {
        name: 'Tea Hang Test',
        categoryId: 'cat_1',
        categoryName: 'Drinks',
        brandId: 'br_1',
        brandName: 'Tapal',
        purchasePrice: 72,
        salePrice: 99,
        wholesalePrice: 92,
        minStockLevel: 2,
        maxStockLevel: 50,
        unit: 'Pack',
        baseUnit: 'Pack',
        supplierId: 'sup_1',
        supplierName: 'Main',
        expiryDate: '',
        isActive: true,
      });
      const elapsed = Date.now() - start;

      expect(elapsed).toBeLessThan(35);
      expect(state.docs.get(`shops/${SHOP_ID}/products/prod_upd_1`)?.salePrice).toBe(99);

      await vi.waitFor(() => {
        expect(loadCatalogProjectionRetries(SHOP_ID)).toContain('prod_upd_1');
        expect(warnSpy).toHaveBeenCalled();
      });

      state.hangStaffQuery = false;
      state.resolveHungStaff?.();
      await new Promise((r) => setTimeout(r, 25));

      expect(
        (state.docs.get(`shops/${SHOP_ID}/staffCatalog/prod_upd_1`) as StaffCatalogItem | undefined)
          ?.salePrice
      ).toBe(91);

      // 3. Immediate projection error must not reject committed updateProduct and must enqueue retry
      clearCatalogProjectionRetries(SHOP_ID);
      clearCachedCatalogProjectionContext(SHOP_ID);
      warnSpy.mockClear();
      state.rejectStaffQueryWith = new Error('Simulated Firestore unavailability');

      await updateProduct(SHOP_ID, 'prod_upd_1', {
        name: 'Tea Error Test',
        categoryId: 'cat_1',
        categoryName: 'Drinks',
        brandId: 'br_1',
        brandName: 'Tapal',
        purchasePrice: 75,
        salePrice: 105,
        wholesalePrice: 98,
        minStockLevel: 2,
        maxStockLevel: 50,
        unit: 'Pack',
        baseUnit: 'Pack',
        supplierId: 'sup_1',
        supplierName: 'Main',
        expiryDate: '',
        isActive: true,
      });

      expect(state.docs.get(`shops/${SHOP_ID}/products/prod_upd_1`)?.salePrice).toBe(105);
      await vi.waitFor(() => {
        expect(loadCatalogProjectionRetries(SHOP_ID)).toContain('prod_upd_1');
        expect(warnSpy).toHaveBeenCalled();
      });

      warnSpy.mockRestore();
      expect(unhandled).toHaveLength(0);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('still throws and skips projection retry and Sheets sync when updateProduct batch.commit() fails', async () => {
    state.docs.set(`shops/${SHOP_ID}/products/prod_fail_1`, {
      ownerUid: SHOP_ID,
      name: 'Original Soap',
      categoryId: 'cat_1',
      categoryName: 'Bath',
      brandId: 'br_1',
      brandName: 'CleanCo',
      purchasePrice: 40,
      salePrice: 55,
      wholesalePrice: 50,
      currentStock: 8,
      minStockLevel: 2,
      maxStockLevel: 20,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Main',
      expiryDate: '',
      isActive: true,
    });

    state.rejectNextBatchCommitWith = new Error('Simulated batch update failure');

    await expect(
      updateProduct(SHOP_ID, 'prod_fail_1', {
        name: 'Failed Soap Update',
        categoryId: 'cat_1',
        categoryName: 'Bath',
        brandId: 'br_1',
        brandName: 'CleanCo',
        purchasePrice: 45,
        salePrice: 65,
        wholesalePrice: 60,
        minStockLevel: 2,
        maxStockLevel: 20,
        unit: 'Piece',
        baseUnit: 'Piece',
        supplierId: 'sup_1',
        supplierName: 'Main',
        expiryDate: '',
        isActive: true,
      })
    ).rejects.toThrow(/Simulated batch update failure/);

    expect(state.docs.get(`shops/${SHOP_ID}/products/prod_fail_1`)?.name).toBe('Original Soap');
    expect(state.docs.get(`shops/${SHOP_ID}/products/prod_fail_1`)?.salePrice).toBe(55);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toHaveLength(0);
    expect(state.sheetsTasks).toHaveLength(0);
  });

  it('prevents a timed-out older projection batch commit from overwriting a newer sync and recovers cleanly when an older commit rejects', async () => {
    const baseProduct: Product = {
      id: 'p_late_commit',
      ownerUid: SHOP_ID,
      name: 'Stale Older Name',
      categoryId: 'cat_1',
      categoryName: 'Drinks',
      brandId: 'br_1',
      brandName: 'Tapal',
      purchasePrice: 80,
      salePrice: 100,
      wholesalePrice: 95,
      currentStock: 10,
      minStockLevel: 2,
      maxStockLevel: 50,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Main',
      expiryDate: '',
      profitMarginPct: 20,
      isActive: true,
    };

    // 1. Older projection batch commit starts and remains unresolved
    state.hangNextBatchCommit = true;
    const olderSync = syncCatalogProjectionsForProducts(SHOP_ID, ['p_late_commit'], {
      preloadedProducts: [baseProduct],
      allowedStaffUids: ['u1'],
      pendingReservedByProduct: new Map(),
      throwOnError: true,
      timeoutMs: 25,
    });
    const olderRejection = olderSync.then(
      () => null,
      (err: unknown) => err
    );

    await vi.waitFor(() => {
      expect(state.batchCommitAttempts).toBe(1);
      expect(state.resolveHungBatchCommit).toBeTruthy();
    });

    // 2. Older caller reaches its timeout while the underlying commit is still unresolved
    expect(await olderRejection).toBeInstanceOf(CatalogProjectionTimeoutError);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toContain('p_late_commit');

    // 3. Newer sync starts while the older commit is still unresolved
    const newerSync = syncCatalogProjectionsForProducts(SHOP_ID, ['p_late_commit'], {
      preloadedProducts: [
        {
          ...baseProduct,
          name: 'Newer Authoritative Name',
          salePrice: 250,
        },
      ],
      allowedStaffUids: ['u1'],
      pendingReservedByProduct: new Map(),
      throwOnError: true,
      timeoutMs: 500,
    });

    // Newer commit must NOT overtake the older unresolved commit for the same shop
    await new Promise((r) => setTimeout(r, 15));
    expect(state.batchCommitAttempts).toBe(1);

    // 4. Older commit resolves late
    const resolveFirst = state.resolveHungBatchCommit as (() => void) | null;
    state.resolveHungBatchCommit = null;
    state.rejectHungBatchCommit = null;
    resolveFirst?.();

    // 5. Newer sync completes after the older commit settles
    await expect(newerSync).resolves.toEqual({ written: 2, deleted: 0 });
    expect(state.batchCommitAttempts).toBe(2);

    // 6. Final projections contain newer data, never stale older data
    const finalStaff = state.docs.get(
      `shops/${SHOP_ID}/staffCatalog/p_late_commit`
    ) as StaffCatalogItem | undefined;
    const finalStorefront = state.docs.get(
      `shops/${SHOP_ID}/storefrontCatalog/p_late_commit`
    ) as StorefrontCatalogItem | undefined;
    expect(finalStaff?.name).toBe('Newer Authoritative Name');
    expect(finalStaff?.salePrice).toBe(250);
    expect(finalStorefront?.name).toBe('Newer Authoritative Name');
    expect(finalStorefront?.salePrice).toBe(250);

    // Also verify a timed-out commit that rejects late does NOT leave the shop commit queue blocked
    clearCatalogProjectionRetries(SHOP_ID);
    state.hangNextBatchCommit = true;
    const failedHungSync = syncCatalogProjectionsForProducts(SHOP_ID, ['p_late_commit'], {
      preloadedProducts: [{ ...baseProduct, name: 'Rejected Hung Name', salePrice: 300 }],
      allowedStaffUids: ['u1'],
      pendingReservedByProduct: new Map(),
      throwOnError: true,
      timeoutMs: 25,
    });
    const failedHungRejection = failedHungSync.then(
      () => null,
      (err: unknown) => err
    );

    await vi.waitFor(() => {
      expect(state.batchCommitAttempts).toBe(3);
      expect(state.rejectHungBatchCommit).toBeTruthy();
    });
    expect(await failedHungRejection).toBeInstanceOf(CatalogProjectionTimeoutError);

    const recoverySync = syncCatalogProjectionsForProducts(SHOP_ID, ['p_late_commit'], {
      preloadedProducts: [{ ...baseProduct, name: 'Post-Reject Recovered Name', salePrice: 325 }],
      allowedStaffUids: ['u1'],
      pendingReservedByProduct: new Map(),
      throwOnError: true,
      timeoutMs: 500,
    });

    await new Promise((r) => setTimeout(r, 15));
    expect(state.batchCommitAttempts).toBe(3);

    const rejectHung = state.rejectHungBatchCommit as ((err: Error) => void) | null;
    state.resolveHungBatchCommit = null;
    state.rejectHungBatchCommit = null;
    rejectHung?.(new Error('Late network commit rejection'));

    await expect(recoverySync).resolves.toEqual({ written: 2, deleted: 0 });
    expect(state.batchCommitAttempts).toBe(4);
    expect(
      (
        state.docs.get(
          `shops/${SHOP_ID}/staffCatalog/p_late_commit`
        ) as StaffCatalogItem | undefined
      )?.name
    ).toBe('Post-Reject Recovered Name');
  });

  it('preserves retry IDs added concurrently during flush or full rebuild and retains IDs on failure', async () => {
    setCatalogProjectionTimeoutMs(500);
    state.docs.set(`shops/${SHOP_ID}/staff/s1`, {
      ownerUid: SHOP_ID,
      authUid: 'staff_uid_a',
      isActive: true,
      permissions: { canAddSales: true, canViewStock: true },
    });
    state.docs.set(`shops/${SHOP_ID}/products/prod_A`, {
      ownerUid: SHOP_ID,
      name: 'Product A',
      categoryId: 'cat_1',
      categoryName: 'Food',
      brandId: 'br_1',
      brandName: 'Co',
      purchasePrice: 20,
      salePrice: 30,
      wholesalePrice: 28,
      currentStock: 10,
      minStockLevel: 2,
      maxStockLevel: 50,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Main',
      expiryDate: '',
      isActive: true,
    });
    state.docs.set(`shops/${SHOP_ID}/products/prod_B`, {
      ownerUid: SHOP_ID,
      name: 'Product B',
      categoryId: 'cat_1',
      categoryName: 'Food',
      brandId: 'br_1',
      brandName: 'Co',
      purchasePrice: 40,
      salePrice: 55,
      wholesalePrice: 50,
      currentStock: 6,
      minStockLevel: 1,
      maxStockLevel: 30,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Main',
      expiryDate: '',
      isActive: true,
    });

    // 1. Flush starts with Product A (duplicates collapsed cleanly)
    enqueueCatalogProjectionRetry(SHOP_ID, ['prod_A', 'prod_A', '  prod_A  ']);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['prod_A']);

    state.hangNextBatchCommit = true;
    const flushA = flushPendingCatalogProjectionRetries(SHOP_ID);
    await vi.waitFor(() => {
      expect(state.resolveHungBatchCommit).toBeTruthy();
    });

    // 2. Product B is enqueued while the flush for A is in progress
    enqueueCatalogProjectionRetry(SHOP_ID, ['prod_B']);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['prod_A', 'prod_B']);

    // 3. Flush for A succeeds
    const resolveFlushA = state.resolveHungBatchCommit as (() => void) | null;
    state.resolveHungBatchCommit = null;
    state.rejectHungBatchCommit = null;
    resolveFlushA?.();
    await expect(flushA).resolves.toBe(1);

    // 4. A is removed, B remains queued
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['prod_B']);
    expect(state.docs.has(`shops/${SHOP_ID}/staffCatalog/prod_A`)).toBe(true);
    expect(state.docs.has(`shops/${SHOP_ID}/staffCatalog/prod_B`)).toBe(false);

    // 5. If a flush fails, queued retry IDs remain intact
    state.rejectNextBatchCommitWith = new Error('Transient commit failure during retry');
    await expect(flushPendingCatalogProjectionRetries(SHOP_ID)).resolves.toBe(0);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['prod_B']);

    // Also verify re-enqueuing the same ID during an in-progress flush preserves it for next retry
    state.hangNextBatchCommit = true;
    const flushB = flushPendingCatalogProjectionRetries(SHOP_ID);
    await vi.waitFor(() => {
      expect(state.resolveHungBatchCommit).toBeTruthy();
    });
    enqueueCatalogProjectionRetry(SHOP_ID, ['prod_B']);
    const resolveFlushB = state.resolveHungBatchCommit as (() => void) | null;
    state.resolveHungBatchCommit = null;
    state.rejectHungBatchCommit = null;
    resolveFlushB?.();
    await expect(flushB).resolves.toBe(1);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['prod_B']);

    // 6. Full catalog rebuild removes pre-existing retries but preserves retries enqueued mid-rebuild
    state.hangNextBatchCommit = true;
    const rebuildPromise = rebuildAllCatalogProjections(SHOP_ID);
    await vi.waitFor(() => {
      expect(state.resolveHungBatchCommit).toBeTruthy();
    });
    enqueueCatalogProjectionRetry(SHOP_ID, ['prod_C_mid_rebuild']);
    const resolveRebuild = state.resolveHungBatchCommit as (() => void) | null;
    state.resolveHungBatchCommit = null;
    state.rejectHungBatchCommit = null;
    resolveRebuild?.();
    await rebuildPromise;

    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['prod_C_mid_rebuild']);
  });
});
