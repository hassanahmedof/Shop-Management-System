// @vitest-environment jsdom
import type { QueryDocumentSnapshot } from 'firebase/firestore';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Category, Product, ProductTemplate, StaffCatalogItem, StaffMember, StaffSale } from '../types/shop';

const simState = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  collections: new Map<string, Array<{ id: string; data: Record<string, unknown> }>>(),
  getDocsCalls: 0,
  autoIdSeq: 1,
  simulateRetryAlreadyExists: true,
}));

vi.mock('../lib/firebase', () => ({
  db: { __mockDb: true },
  auth: {
    currentUser: {
      uid: 'owner_guardrail_1',
      getIdToken: async () => 'guardrail-token',
    },
  },
  getStaffProvisionAuth: () => ({ __provisionAuth: true }),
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

vi.mock('firebase/auth', () => ({
  createUserWithEmailAndPassword: vi.fn(),
  deleteUser: vi.fn(),
  signOut: vi.fn(),
}));

vi.mock('./backgroundTaskQueue', () => ({
  enqueueSheetsBackgroundTask: vi.fn(),
}));

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(),
}));

vi.mock('./upsellCooccurrenceService', () => ({
  enqueueSaleCooccurrenceUpdate: vi.fn(),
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
      const id = `auto_${simState.autoIdSeq++}`;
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

  const orderBy = (field: string, dir = 'asc') => ({
    __type: 'orderBy',
    field,
    dir,
  });

  const limit = (count: number) => ({
    __type: 'limit',
    count,
  });

  const startAfter = (cursorDoc: { id: string }) => ({
    __type: 'startAfter',
    cursorId: cursorDoc.id,
  });

  const query = (
    colRef: { path: string },
    ...constraints: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      dir?: string;
      count?: number;
      cursorId?: string;
    }>
  ) => ({
    __type: 'query',
    path: colRef.path,
    constraints,
  });

  const makeDocSnap = (docPath: string, data: Record<string, unknown> | undefined) => {
    const id = docPath.split('/').pop() || '';
    return {
      id,
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const getDoc = async (ref: { path: string }) => makeDocSnap(ref.path, simState.docs.get(ref.path));

  const getDocs = async (q: {
    path: string;
    constraints?: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      dir?: string;
      count?: number;
      cursorId?: string;
    }>;
  }) => {
    simState.getDocsCalls += 1;
    let rows = [...(simState.collections.get(q.path) || [])];
    const constraints = Array.isArray(q.constraints) ? q.constraints : [];

    for (const c of constraints) {
      if (c.__type === 'where' && c.field) {
        if (c.op === '==') {
          rows = rows.filter((r) => r.data[c.field!] === c.value);
        } else if (c.op === 'array-contains') {
          rows = rows.filter(
            (r) => Array.isArray(r.data[c.field!]) && (r.data[c.field!] as unknown[]).includes(c.value)
          );
        }
      }
    }

    const orderConstraint = constraints.find((c) => c.__type === 'orderBy');
    if (orderConstraint?.field) {
      const f = orderConstraint.field;
      const mult = orderConstraint.dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => String(a.data[f] || '').localeCompare(String(b.data[f] || '')) * mult);
    }

    const afterConstraint = constraints.find((c) => c.__type === 'startAfter');
    if (afterConstraint?.cursorId) {
      const idx = rows.findIndex((r) => r.id === afterConstraint.cursorId);
      rows = idx >= 0 ? rows.slice(idx + 1) : [];
    }

    const limitConstraint = constraints.find((c) => c.__type === 'limit');
    if (limitConstraint?.count !== undefined) {
      rows = rows.slice(0, limitConstraint.count);
    }

    const docs = rows.map((r) => ({
      id: r.id,
      data: () => structuredClone(r.data),
    }));

    return {
      empty: docs.length === 0,
      docs,
    };
  };

  const runTransaction = async (
    _db: unknown,
    updateFn: (tx: {
      get: (ref: { path: string }) => Promise<ReturnType<typeof makeDocSnap>>;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
      update: (ref: { path: string }, patch: Record<string, unknown>) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<unknown>
  ) => {
    const staged = new Map(simState.docs);
    const tx = {
      get: async (ref: { path: string }) => makeDocSnap(ref.path, staged.get(ref.path)),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        if (
          simState.simulateRetryAlreadyExists &&
          ref.path.includes('/staffSales/') &&
          staged.has(ref.path)
        ) {
          throw new Error('FirebaseError: Missing or insufficient permissions (permission-denied)');
        }
        staged.set(ref.path, structuredClone(data));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        const cur = staged.get(ref.path) || {};
        staged.set(ref.path, { ...cur, ...structuredClone(patch) });
      },
      delete: (ref: { path: string }) => {
        staged.delete(ref.path);
      },
    };
    const res = await updateFn(tx);
    simState.docs = staged;
    return res;
  };

  const writeBatch = () => ({
    set: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    commit: async () => undefined,
  });

  return {
    collection,
    doc,
    where,
    orderBy,
    limit,
    startAfter,
    query,
    getDoc,
    getDocs,
    setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
      simState.docs.set(ref.path, structuredClone(data));
    },
    runTransaction,
    writeBatch,
    serverTimestamp: () => 'SERVER_TIMESTAMP',
    increment: (n: number) => ({ __increment: n }),
  };
});

import {
  applyPendingSalesToCatalog,
  createAndEnqueueOfflineSale,
  getQueuedOfflineSales,
  loadCachedStaffCatalog,
  saveCachedStaffCatalog,
  syncQueuedOfflineSales,
} from './offlineSyncService';
import {
  queryProductsPageFromDatabase,
  reconcileSearchableProducts,
  reconcileSearchableStaffCatalog,
  resetProductSearchPerfStats,
  searchProductsCatalog,
} from './productSearchService';
import { toDeterministicStaffSaleId } from './staffService';

const SHOP_ID = 'shop_guardrail_1';

const STAFF: StaffMember = {
  id: 'staff_1',
  ownerUid: SHOP_ID,
  shopId: SHOP_ID,
  shopCode: 'shop_g',
  name: 'Usman',
  phone: '03001234567',
  username: 'usman',
  usernameLower: 'usman',
  authUid: 'staff_auth_guardrail_1',
  loginVersion: 1,
  role: 'sales_staff',
  isActive: true,
  permissions: {
    canAddSales: true,
    canViewOwnSales: true,
    canViewStock: true,
  },
};

function buildOwnerProduct(index: number, overrides: Partial<Product> = {}): Product {
  return {
    id: `prod_${String(index).padStart(5, '0')}`,
    ownerUid: SHOP_ID,
    name: `AA Generic Item ${String(index).padStart(5, '0')}`,
    brandId: index % 2 === 0 ? 'b_gsk' : 'b_pampers',
    brandName: index % 2 === 0 ? 'GSK' : 'Pampers',
    categoryId: index % 3 === 0 ? 'c_med' : 'c_baby',
    categoryName: index % 3 === 0 ? 'Medicine' : 'Baby Care',
    purchasePrice: 80,
    salePrice: 120,
    wholesalePrice: 110,
    currentStock: 15,
    minStockLevel: 5,
    maxStockLevel: 100,
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    expiryDate: '',
    profitMarginPct: 33.33,
    unit: 'Piece',
    baseUnit: 'Piece',
    originType: index % 4 === 0 ? 'imported' : 'local',
    bottleSize: index % 10 === 0 ? '120ml' : '',
    storageLocation: `Rack ${(index % 30) + 1}`,
    isActive: true,
    packagingUnits: [
      {
        unitName: 'Piece',
        conversionQty: 1,
        allowSale: true,
        allowPurchase: true,
        salePrice: 120,
        wholesalePrice: 110,
        purchasePrice: 80,
        isDefaultSale: true,
      },
      {
        unitName: 'Pack',
        conversionQty: 5,
        allowSale: true,
        allowPurchase: true,
        salePrice: 575,
        wholesalePrice: 550,
        purchasePrice: 390,
      },
    ],
    ...overrides,
  };
}

function buildStaffCatalogItem(index: number, overrides: Partial<StaffCatalogItem> = {}): StaffCatalogItem {
  return {
    id: `prod_${index}`,
    ownerUid: SHOP_ID,
    productId: `prod_${index}`,
    name: `Staff SKU ${index}`,
    categoryName: 'Baby Care',
    brandName: 'CareCo',
    salePrice: 100,
    wholesalePrice: 95,
    currentStock: 25,
    unit: 'Piece',
    baseUnit: 'Piece',
    originType: 'local',
    bottleSize: '',
    storageLocation: `Shelf ${index % 12}`,
    isReturnable: false,
    returnableUnitName: '',
    depositPerReturnable: 0,
    packagingUnits: [
      {
        unitName: 'Piece',
        conversionQty: 1,
        allowSale: true,
        salePrice: 100,
        wholesalePrice: 95,
        isDefaultSale: true,
      },
      {
        unitName: 'Pack',
        conversionQty: 5,
        allowSale: true,
        salePrice: 480,
        wholesalePrice: 460,
      },
    ],
    isActive: true,
    allowedStaffUids: [STAFF.authUid],
    ...overrides,
  };
}

function setOnlineStatus(online: boolean): void {
  Object.defineProperty(window.navigator, 'onLine', {
    configurable: true,
    value: online,
  });
}

describe('Phase 2 Bounded Catalog Loading Guardrails & Regression Suite', () => {
  const originalOnLineDescriptor = Object.getOwnPropertyDescriptor(Navigator.prototype, 'onLine');

  beforeEach(() => {
    simState.docs.clear();
    simState.collections.clear();
    simState.getDocsCalls = 0;
    simState.autoIdSeq = 1;
    simState.simulateRetryAlreadyExists = true;
    localStorage.clear();
    resetProductSearchPerfStats();
    setOnlineStatus(true);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({
        ok: true,
        json: async () => ({ authorized: true }),
      }))
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    if (originalOnLineDescriptor) {
      Object.defineProperty(Navigator.prototype, 'onLine', originalOnLineDescriptor);
    }
  });

  it('finds older tail-alphabetical and mid-word/multi-keyword SKUs across 10,500+ products without prefix truncation', () => {
    const totalCount = 10_500;
    const products: Product[] = Array.from({ length: totalCount }, (_, i) => {
      if (i === 10_420) {
        return buildOwnerProduct(i, {
          name: 'Zyrtec Paracetamol Extra Drops',
          brandName: 'GSK',
          categoryName: 'Medicine',
          originType: 'imported',
          bottleSize: '120ml',
          storageLocation: 'Z-Wing 4B',
          currentStock: 8,
        });
      }
      if (i === 10_421) {
        return buildOwnerProduct(i, {
          name: 'Zyrtec Paracetamol Plus Syrup',
          brandName: 'GSK',
          categoryName: 'Medicine',
          originType: 'local',
          bottleSize: '60ml',
          storageLocation: 'Rack 20',
          currentStock: 0, // out of stock must sort after in-stock match
        });
      }
      if (i === 10_450) {
        return buildOwnerProduct(i, {
          name: 'Zzz Baby Diaper Jumbo Economy',
          brandName: 'Pampers',
          categoryName: 'Baby Care',
          originType: 'local',
          bottleSize: '',
          storageLocation: 'Aisle Z',
          currentStock: 14,
        });
      }
      if (i === 10_480) {
        return buildOwnerProduct(i, {
          name: 'Zyrtec Paracetamol Archived Legacy',
          brandName: 'GSK',
          categoryName: 'Medicine',
          isActive: false,
        });
      }
      return buildOwnerProduct(i);
    });

    const categories: Category[] = [
      { id: 'c_med', ownerUid: SHOP_ID, name: 'Medicine', description: 'Tablets and syrups' },
      { id: 'c_baby', ownerUid: SHOP_ID, name: 'Baby Care', description: 'Baby diapers' },
    ];
    const productTemplates: ProductTemplate[] = [];

    const state = reconcileSearchableProducts(
      products,
      { categories, productTemplates },
      null,
      { includeInactive: false }
    );

    // Excludes inactive SKU while preserving all 10,499 active SKUs
    expect(state.items).toHaveLength(totalCount - 1);

    // Mid-word substring ("cetam") finds tail-end items well beyond any naive 200-500 doc cap
    const midWord = searchProductsCatalog(state.items, 'cetam');
    expect(midWord.map((r) => r.item.id)).toEqual(['prod_10420', 'prod_10421']);
    expect(midWord[0].item.currentStock).toBe(8);
    expect(midWord[1].item.currentStock).toBe(0);

    // Multi-keyword across product name + brand ("pampers jumbo")
    const multiKeyword = searchProductsCatalog(state.items, 'pampers jumbo');
    expect(multiKeyword.map((r) => r.item.id)).toEqual(['prod_10450']);

    // Multi-attribute across brand + originType + bottleSize + storageLocation ("gsk imported 120ml z-wing 4b")
    const compositeAttr = searchProductsCatalog(state.items, 'gsk imported 120ml z-wing 4b');
    expect(compositeAttr.map((r) => r.item.id)).toEqual(['prod_10420']);
  });

  it('handles exact pagination boundaries, pageSize+1 lookahead, empty pages, role guards, and inactive filtering in queryProductsPageFromDatabase', async () => {
    // Boundary 1: Exact pageSize (50 docs -> 1 page with hasMore=false)
    const exactDocs = Array.from({ length: 50 }, (_, i) => ({
      id: `exact_${String(i).padStart(3, '0')}`,
      data: {
        ownerUid: SHOP_ID,
        name: `Exact Product ${String(i).padStart(3, '0')}`,
        brandName: 'Brand',
        categoryName: 'Medicine',
        salePrice: 100.25,
        purchasePrice: 70,
        currentStock: 5,
        unit: 'Piece',
        isActive: i !== 10, // one inactive row inside exact page
      },
    }));
    simState.collections.set(`shops/${SHOP_ID}/products`, exactDocs);

    const exactActiveOnly = await queryProductsPageFromDatabase({
      shopId: SHOP_ID,
      role: 'owner',
      pageSize: 50,
      includeInactive: false,
    });
    expect(exactActiveOnly.hasMore).toBe(false);
    expect(exactActiveOnly.items).toHaveLength(49);
    expect(exactActiveOnly.lastDoc?.id).toBe('exact_049');
    expect(exactActiveOnly.items[0].salePrice).toBe(101); // roundMoneyUp preserved

    // Cursor after final exact page returns empty page cleanly
    const afterExactEnd = await queryProductsPageFromDatabase({
      shopId: SHOP_ID,
      role: 'owner',
      pageSize: 50,
      afterDoc: exactActiveOnly.lastDoc as QueryDocumentSnapshot,
      includeInactive: true,
    });
    expect(afterExactEnd).toEqual({ items: [], lastDoc: null, hasMore: false });

    // Boundary 2: pageSize + 1 (51 docs with pageSize 50 -> page 1: 50 + hasMore=true, page 2: 1 + hasMore=false)
    const plusOneDocs = [
      ...exactDocs,
      {
        id: 'exact_050',
        data: {
          ownerUid: SHOP_ID,
          name: 'Exact Product 050',
          brandName: 'Brand',
          categoryName: 'Medicine',
          salePrice: 150,
          purchasePrice: 100,
          currentStock: 3,
          unit: 'Piece',
          isActive: true,
        },
      },
    ];
    simState.collections.set(`shops/${SHOP_ID}/products`, plusOneDocs);

    const p1All = await queryProductsPageFromDatabase({
      shopId: SHOP_ID,
      role: 'owner',
      pageSize: 50,
      includeInactive: true,
    });
    expect(p1All.items).toHaveLength(50);
    expect(p1All.hasMore).toBe(true);
    expect(p1All.items.some((i) => i.id === 'exact_010' && i.isActive === false)).toBe(true);

    const p2All = await queryProductsPageFromDatabase({
      shopId: SHOP_ID,
      role: 'owner',
      pageSize: 50,
      afterDoc: p1All.lastDoc as QueryDocumentSnapshot,
      includeInactive: true,
    });
    expect(p2All.items).toHaveLength(1);
    expect(p2All.items[0].id).toBe('exact_050');
    expect(p2All.hasMore).toBe(false);

    // Boundary 3: Empty collection -> { items: [], lastDoc: null, hasMore: false }
    simState.collections.set(`shops/${SHOP_ID}/products`, []);
    const emptyPage = await queryProductsPageFromDatabase({
      shopId: SHOP_ID,
      role: 'owner',
      pageSize: 50,
      includeInactive: true,
    });
    expect(emptyPage).toEqual({ items: [], lastDoc: null, hasMore: false });

    // Boundary 4: sales_staff without authUid does not hit Firestore and returns empty page
    const callsBeforeStaffGuard = simState.getDocsCalls;
    const unauthStaffPage = await queryProductsPageFromDatabase({
      shopId: SHOP_ID,
      role: 'sales_staff',
      pageSize: 30,
    });
    expect(unauthStaffPage).toEqual({ items: [], lastDoc: null, hasMore: false });
    expect(simState.getDocsCalls).toBe(callsBeforeStaffGuard);
  });

  it('preserves inactive products in Products management while hiding them from Sales/Staff POS and safely reconciling removals or duplicates', () => {
    const activeProd = buildOwnerProduct(1, { name: 'Active Syrup', currentStock: 20, isActive: true });
    const inactiveProd = buildOwnerProduct(2, { name: 'Discontinued Syrup', currentStock: 9, isActive: false });
    const sourceProducts = [activeProd, inactiveProd];

    // Products management view keeps inactive items intact across stock updates
    const mgmt1 = reconcileSearchableProducts(sourceProducts, undefined, null, { includeInactive: true });
    expect(mgmt1.items).toHaveLength(2);
    expect(mgmt1.items.find((i) => i.id === inactiveProd.id)?.isActive).toBe(false);

    const updatedSource = [{ ...activeProd, currentStock: 12 }, inactiveProd];
    const mgmt2 = reconcileSearchableProducts(updatedSource, undefined, mgmt1, { includeInactive: true });
    expect(mgmt2.items).toHaveLength(2);
    expect(mgmt2.items[0].currentStock).toBe(12);
    expect(mgmt2.items[1]).toBe(mgmt1.items[1]);

    // Sales POS hides inactive item while keeping source array untouched
    const posState = reconcileSearchableProducts(updatedSource, undefined, null, { includeInactive: false });
    expect(posState.items.map((i) => i.id)).toEqual([activeProd.id]);
    expect(sourceProducts).toHaveLength(2);

    // Duplicate IDs / missing entry removal in Staff catalog reconcile cleanly without stale ghosts
    const staffItemA = buildStaffCatalogItem(1, { name: 'Staff Active 1', currentStock: 10 });
    const staffItemB = buildStaffCatalogItem(2, { name: 'Staff Active 2', currentStock: 8 });
    const duplicateA = buildStaffCatalogItem(1, { name: 'Staff Active 1', currentStock: 10 });

    const sInit = reconcileSearchableStaffCatalog([staffItemA, staffItemB, duplicateA], null, {
      includeInactive: false,
    });
    expect(sInit.items).toHaveLength(3);

    const sRemoved = reconcileSearchableStaffCatalog([staffItemA], sInit, { includeInactive: false });
    expect(sRemoved.items).toHaveLength(1);
    expect(sRemoved.items[0].id).toBe('prod_1');
  });

  it('handles deleted/missing products safely during offline enqueue & overlay and enforces localStorage quota caps', () => {
    const presentItem = buildStaffCatalogItem(1, { currentStock: 20 });
    const inactiveItem = buildStaffCatalogItem(2, { isActive: false, currentStock: 15 });
    const catalogMap = new Map<string, StaffCatalogItem>([
      [presentItem.productId, presentItem],
      [inactiveItem.productId, inactiveItem],
    ]);

    // Missing product rejected
    expect(() =>
      createAndEnqueueOfflineSale(SHOP_ID, STAFF, catalogMap, {
        saleDate: '2026-12-07',
        paymentMethod: 'Cash',
        notes: 'missing',
        items: [{ productId: 'prod_deleted', quantity: 1 }],
      })
    ).toThrow(/not available in the catalog/i);

    // Inactive product rejected
    expect(() =>
      createAndEnqueueOfflineSale(SHOP_ID, STAFF, catalogMap, {
        saleDate: '2026-12-07',
        paymentMethod: 'Cash',
        notes: 'inactive',
        items: [{ productId: inactiveItem.productId, quantity: 1 }],
      })
    ).toThrow(/inactive and cannot be sold/i);

    // Insufficient stock rejected (requested 5 Packs = 25 Pieces when only 20 remain)
    expect(() =>
      createAndEnqueueOfflineSale(SHOP_ID, STAFF, catalogMap, {
        saleDate: '2026-12-07',
        paymentMethod: 'Cash',
        notes: 'too much',
        items: [{ productId: presentItem.productId, quantity: 5, unitName: 'Pack', conversionFactor: 5 }],
      })
    ).toThrow(/Insufficient stock/i);

    // Queued offline sale targeting BOTH a deleted product (simulated manually as stale queue) and present product
    // does not crash applyPendingSalesToCatalog when remote catalog later lacks the deleted product
    const validQueued = createAndEnqueueOfflineSale(SHOP_ID, STAFF, catalogMap, {
      saleDate: '2026-12-07',
      paymentMethod: 'Cash',
      notes: 'valid',
      items: [{ productId: presentItem.productId, quantity: 1, unitName: 'Pack', conversionFactor: 5 }],
    });
    const staleQueueEntry = {
      ...validQueued,
      items: [
        ...validQueued.items,
        {
          productId: 'prod_deleted_upstream',
          productName: 'Deleted Later',
          unit: 'Piece',
          unitName: 'Piece',
          unitQuantity: 3,
          conversionFactor: 1,
          baseQuantity: 3,
          quantity: 3,
          salePricePerUnit: 50,
          lineTotal: 150,
        },
      ],
    };

    const effectiveCatalog = applyPendingSalesToCatalog([presentItem], [staleQueueEntry]);
    expect(effectiveCatalog).toHaveLength(1);
    expect(effectiveCatalog[0].currentStock).toBe(15); // 20 - 5 pieces deducted cleanly
    expect(presentItem.currentStock).toBe(20); // base object unmutated

    // Huge staff catalog (>1.5 MB serialized) intentionally skips localStorage mirror to protect offline sale queue quota
    const hugeStaffCatalog = Array.from({ length: 4200 }, (_, i) =>
      buildStaffCatalogItem(i, {
        name: `Large Staff Product With Extended Metadata Description ${String(i).padStart(5, '0')}`,
      })
    );
    saveCachedStaffCatalog(SHOP_ID, STAFF.authUid, [presentItem]);
    expect(loadCachedStaffCatalog(SHOP_ID, STAFF.authUid)).toHaveLength(1);

    saveCachedStaffCatalog(SHOP_ID, STAFF.authUid, hugeStaffCatalog);
    expect(loadCachedStaffCatalog(SHOP_ID, STAFF.authUid)).toEqual([]);
  });

  it('queues multiple offline staff sales, preserves queue while offline, and syncs idempotently on reconnect', async () => {
    const itemA = buildStaffCatalogItem(10, {
      name: 'Baby Lotion 200ml',
      salePrice: 120.2, // roundMoneyUp -> 121
      currentStock: 30,
      packagingUnits: [
        { unitName: 'Piece', conversionQty: 1, allowSale: true, salePrice: 120.2, wholesalePrice: 110, isDefaultSale: true },
        { unitName: 'Pack', conversionQty: 4, allowSale: true, salePrice: 470.5, wholesalePrice: 450 }, // -> 471
      ],
    });
    const itemB = buildStaffCatalogItem(11, {
      name: 'Cotton Buds',
      salePrice: 55,
      currentStock: 12,
    });

    simState.docs.set(
      `shops/${SHOP_ID}/staffCatalog/${itemA.productId}`,
      structuredClone(itemA) as unknown as Record<string, unknown>
    );
    simState.docs.set(
      `shops/${SHOP_ID}/staffCatalog/${itemB.productId}`,
      structuredClone(itemB) as unknown as Record<string, unknown>
    );

    const catalogMap = new Map<string, StaffCatalogItem>([
      [itemA.productId, itemA],
      [itemB.productId, itemB],
    ]);

    setOnlineStatus(false);

    // Enqueue offline sale #1 (1 Pack = 4 base pieces of itemA + 2 pieces of itemB)
    const sale1 = createAndEnqueueOfflineSale(SHOP_ID, STAFF, catalogMap, {
      saleDate: '2026-12-07',
      paymentMethod: 'Cash',
      notes: 'offline batch 1',
      items: [
        { productId: itemA.productId, quantity: 1, unitName: 'Pack', conversionFactor: 4 },
        { productId: itemB.productId, quantity: 2, unitName: 'Piece', conversionFactor: 1 },
      ],
    });
    expect(sale1.totalAmount).toBe(471 + 110); // 581 whole PKR

    // Effective catalog overlay after sale1 reflects deducted stock for subsequent offline sales
    const afterSale1Catalog = applyPendingSalesToCatalog([itemA, itemB], getQueuedOfflineSales(SHOP_ID, STAFF.authUid));
    expect(afterSale1Catalog[0].currentStock).toBe(26);
    expect(afterSale1Catalog[1].currentStock).toBe(10);

    const effectiveMap = new Map(afterSale1Catalog.map((entry) => [entry.productId, entry]));
    const sale2 = createAndEnqueueOfflineSale(SHOP_ID, STAFF, effectiveMap, {
      saleDate: '2026-12-07',
      paymentMethod: 'Online',
      notes: 'offline batch 2',
      items: [{ productId: itemA.productId, quantity: 2, unitName: 'Piece', conversionFactor: 1 }],
    });
    expect(sale2.totalAmount).toBe(242); // 2 * roundMoneyUp(120.2)

    expect(getQueuedOfflineSales(SHOP_ID, STAFF.authUid)).toHaveLength(2);

    // Sync attempt while still offline exits safely without losing queued sales or touching Firestore
    const offlineAttempt = await syncQueuedOfflineSales(SHOP_ID, STAFF, []);
    expect(offlineAttempt).toEqual({
      syncedCount: 0,
      failedCount: 0,
      remainingCount: 2,
      stoppedDueToOffline: true,
    });
    expect(getQueuedOfflineSales(SHOP_ID, STAFF.authUid)).toHaveLength(2);

    // Reconnect and sync queued sales sequentially
    setOnlineStatus(true);
    const queueSizesObserved: number[] = [];
    const syncResult = await syncQueuedOfflineSales(SHOP_ID, STAFF, [], {
      onQueueUpdated: (next) => queueSizesObserved.push(next.length),
    });

    expect(syncResult).toEqual({
      syncedCount: 2,
      failedCount: 0,
      remainingCount: 0,
      stoppedDueToOffline: false,
    });
    expect(getQueuedOfflineSales(SHOP_ID, STAFF.authUid)).toHaveLength(0);
    expect(queueSizesObserved.at(-1)).toBe(0);

    // Remote staffCatalog stock deducted accurately (itemA: 30 - 4 - 2 = 24; itemB: 12 - 2 = 10)
    expect((simState.docs.get(`shops/${SHOP_ID}/staffCatalog/${itemA.productId}`) as { currentStock: number }).currentStock).toBe(24);
    expect((simState.docs.get(`shops/${SHOP_ID}/staffCatalog/${itemB.productId}`) as { currentStock: number }).currentStock).toBe(10);

    // Deterministic IDs committed once
    const docId1 = toDeterministicStaffSaleId(sale1.localId)!;
    const docId2 = toDeterministicStaffSaleId(sale2.localId)!;
    expect(simState.docs.has(`shops/${SHOP_ID}/staffSales/${docId1}`)).toBe(true);
    expect(simState.docs.has(`shops/${SHOP_ID}/staffSales/${docId2}`)).toBe(true);

    // Replay with existingRemoteSales populated (idempotent no-op)
    const replaySales: StaffSale[] = [
      {
        id: docId1,
        ownerUid: SHOP_ID,
        shopId: SHOP_ID,
        saleNumber: sale1.saleNumber,
        saleDate: sale1.saleDate,
        saleDateTime: sale1.saleDateTime,
        paymentMethod: 'Cash',
        totalAmount: sale1.totalAmount,
        totalQuantity: sale1.totalQuantity,
        itemCount: sale1.itemCount,
        items: [],
        staffId: STAFF.id,
        staffAuthUid: STAFF.authUid,
        staffName: STAFF.name,
        staffUsername: STAFF.username,
        notes: sale1.notes,
        status: 'completed',
        syncedToLedger: false,
      },
    ];
    const replayRes = await syncQueuedOfflineSales(SHOP_ID, STAFF, replaySales);
    expect(replayRes).toEqual({
      syncedCount: 0,
      failedCount: 0,
      remainingCount: 0,
      stoppedDueToOffline: false,
    });
  });
});
