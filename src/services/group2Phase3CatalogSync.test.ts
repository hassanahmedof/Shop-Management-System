// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Brand, Product, StaffCatalogItem, StaffMember, StorefrontCatalogItem } from '../types/shop';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  failNextBatchCommit: false,
  storage: new Map<string, string>(),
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

  const documentId = () => '__name__';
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
  const startAfter = (cursorDoc: { id: string }) => ({
    __type: 'startAfter',
    id: cursorDoc.id,
  });
  const limit = (count: number) => ({ __type: 'limit', count });

  const query = (
    colRef: { __type: string; path: string },
    ...constraints: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      dir?: 'asc' | 'desc';
      id?: string;
      count?: number;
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
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const getDoc = async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path));

  const matchesQuery = (
    q: {
      path: string;
      constraints?: Array<{
        __type: string;
        field?: string;
        op?: string;
        value?: unknown;
        dir?: 'asc' | 'desc';
        id?: string;
        count?: number;
      }>;
    }
  ) => {
    const prefix = `${q.path}/`;
    const rows: Array<{ id: string; raw: Record<string, unknown> }> = [];
    for (const [docPath, raw] of state.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;
      const id = remainder;
      let ok = true;
      for (const c of q.constraints || []) {
        if (c.__type === 'where' && c.field) {
          const val = c.field === '__name__' ? id : raw[c.field];
          if (c.op === '==' && val !== c.value) {
            ok = false;
            break;
          }
          if (c.op === 'in' && Array.isArray(c.value) && !c.value.includes(val)) {
            ok = false;
            break;
          }
          if (
            c.op === 'array-contains' &&
            (!Array.isArray(val) || !(val as unknown[]).includes(c.value))
          ) {
            ok = false;
            break;
          }
        }
      }
      if (ok) rows.push({ id, raw });
    }

    const orderSpec = (q.constraints || []).find((c) => c.__type === 'orderBy');
    if (orderSpec?.field) {
      const f = orderSpec.field;
      const mult = orderSpec.dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => {
        const av = f === '__name__' ? a.id : String(a.raw[f] ?? '');
        const bv = f === '__name__' ? b.id : String(b.raw[f] ?? '');
        return av.localeCompare(bv) * mult;
      });
    }

    const startAfterSpec = (q.constraints || []).find((c) => c.__type === 'startAfter');
    let sliced = rows;
    if (startAfterSpec?.id) {
      const idx = rows.findIndex((r) => r.id === startAfterSpec.id);
      sliced = idx >= 0 ? rows.slice(idx + 1) : rows;
    }

    const limitSpec = (q.constraints || []).find((c) => c.__type === 'limit');
    if (limitSpec?.count !== undefined) {
      sliced = sliced.slice(0, limitSpec.count);
    }

    return sliced.map((r) => ({
      id: r.id,
      ref: { __type: 'doc', id: r.id, path: `${q.path}/${r.id}` },
      exists: () => true,
      data: () => structuredClone(r.raw),
    }));
  };

  const getDocs = async (q: { path: string; constraints?: Array<Record<string, unknown>> }) => {
    const docs = matchesQuery(q as Parameters<typeof matchesQuery>[0]);
    return {
      empty: docs.length === 0,
      size: docs.length,
      docs,
    };
  };

  const getCountFromServer = async (q: { path: string; constraints?: Array<Record<string, unknown>> }) => {
    const docs = matchesQuery(q as Parameters<typeof matchesQuery>[0]);
    return { data: () => ({ count: docs.length }) };
  };

  const serverTimestamp = () => ({ __serverTimestamp: true });
  const increment = (delta: number) => ({ __increment: delta });
  const deleteField = () => ({ __deleteField: true });

  const applyPayload = (existing: Record<string, unknown> | undefined, payload: Record<string, unknown>) => {
    const next: Record<string, unknown> = existing ? { ...existing } : {};
    for (const [k, v] of Object.entries(payload)) {
      if (v && typeof v === 'object' && '__deleteField' in v) {
        delete next[k];
      } else if (v && typeof v === 'object' && '__increment' in v) {
        const delta = Number((v as { __increment: number }).__increment || 0);
        next[k] = Number(next[k] || 0) + delta;
      } else {
        next[k] = structuredClone(v);
      }
    }
    return next;
  };

  const writeBatch = () => {
    const ops: Array<() => void> = [];
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => state.docs.set(ref.path, applyPayload(undefined, data)));
      },
      update: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => {
          const existing = state.docs.get(ref.path);
          if (!existing) throw new Error(`Missing doc for update: ${ref.path}`);
          state.docs.set(ref.path, applyPayload(existing, data));
        });
      },
      delete: (ref: { path: string }) => {
        ops.push(() => state.docs.delete(ref.path));
      },
      commit: async () => {
        if (state.failNextBatchCommit) {
          state.failNextBatchCommit = false;
          throw new Error('Simulated batch write network failure');
        }
        for (const fn of ops) fn();
      },
    };
  };

  const runTransaction = async (_db: unknown, updateFn: (tx: unknown) => Promise<unknown>) => {
    const pending: Array<() => void> = [];
    const tx = {
      get: async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path)),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        pending.push(() => state.docs.set(ref.path, applyPayload(undefined, data)));
      },
      update: (ref: { path: string }, data: Record<string, unknown>) => {
        pending.push(() => {
          const existing = state.docs.get(ref.path);
          if (!existing) throw new Error(`Missing doc for tx update: ${ref.path}`);
          state.docs.set(ref.path, applyPayload(existing, data));
        });
      },
      delete: (ref: { path: string }) => {
        pending.push(() => state.docs.delete(ref.path));
      },
    };
    const res = await updateFn(tx);
    for (const fn of pending) fn();
    return res;
  };

  const setDoc = async (ref: { path: string }, data: Record<string, unknown>) => {
    state.docs.set(ref.path, applyPayload(undefined, data));
  };

  const updateDoc = async (ref: { path: string }, data: Record<string, unknown>) => {
    const existing = state.docs.get(ref.path);
    if (!existing) throw new Error(`Missing doc for updateDoc: ${ref.path}`);
    state.docs.set(ref.path, applyPayload(existing, data));
  };

  const deleteDoc = async (ref: { path: string }) => {
    state.docs.delete(ref.path);
  };

  return {
    collection,
    doc,
    documentId,
    where,
    orderBy,
    startAfter,
    limit,
    query,
    getDoc,
    getDocs,
    getCountFromServer,
    setDoc,
    updateDoc,
    deleteDoc,
    writeBatch,
    runTransaction,
    serverTimestamp,
    increment,
    deleteField,
  };
});

import { updateBrand } from './categoryBrandService';
import {
  clearCachedCatalogProjectionContext,
  flushPendingCatalogProjectionRetries,
  flushScheduledCatalogProjectionSync,
  getStorefrontCatalogEnabled,
  loadCatalogProjectionRetries,
  rebuildAllCatalogProjections,
  setStorefrontCatalogEnabled,
  syncCatalogProjectionsForProducts,
} from './catalogProjectionService';
import { createProduct, updateProduct } from './productService';
import { cancelPurchase, createPurchase } from './purchasesService';
import { cancelSale, createSale, editSale } from './salesService';
import { createStockAdjustment } from './stockAdjustmentService';
import { reconcileStaffSaleToOwnerLedger, updateStaffMember } from './staffService';
import { cancelConfirmedWebsiteOrder, confirmWebsiteOrder } from './websiteOrderService';

const SHOP_ID = 'shop_1';

function installMockBrowserGlobals() {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => state.storage.get(k) ?? null,
      setItem: (k: string, v: string) => {
        state.storage.set(k, String(v));
      },
      removeItem: (k: string) => {
        state.storage.delete(k);
      },
      clear: () => {
        state.storage.clear();
      },
    },
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        authUid: 'staff_uid_1',
        loginVersion: 1,
      }),
    }))
  );
}

function seedProduct(overrides: Partial<Product> = {}): Product {
  const prod: Product = {
    id: overrides.id || 'prod_1',
    ownerUid: SHOP_ID,
    name: 'Amoxicillin 500mg',
    categoryId: 'cat_1',
    categoryName: 'Antibiotics',
    brandId: 'brand_1',
    brandName: 'CarePharma',
    purchasePrice: 80,
    salePrice: 120,
    wholesalePrice: 105,
    currentStock: 50,
    minStockLevel: 5,
    maxStockLevel: 200,
    unit: 'Strip',
    baseUnit: 'Strip',
    supplierId: 'sup_1',
    supplierName: 'MedSupply',
    expiryDate: '',
    profitMarginPct: 50,
    isActive: true,
    ...overrides,
  };
  state.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, prod as unknown as Record<string, unknown>);
  return prod;
}

function seedActiveStaff(authUid = 'staff_uid_1'): StaffMember {
  const member: StaffMember = {
    id: 'staff_doc_1',
    ownerUid: SHOP_ID,
    shopId: SHOP_ID,
    shopCode: 'SHOP1',
    name: 'Ali Raza',
    phone: '03001234567',
    username: 'ali',
    usernameLower: 'ali',
    role: 'sales_staff',
    authUid,
    loginVersion: 1,
    isActive: true,
    permissions: {
      canAddSales: true,
      canViewOwnSales: true,
      canViewStock: true,
    },
  };
  state.docs.set(`shops/${SHOP_ID}/staff/${member.id}`, member as unknown as Record<string, unknown>);
  state.docs.set(`staffAuthMap/${authUid}`, {
    ownerUid: SHOP_ID,
    shopId: SHOP_ID,
    staffId: member.id,
    role: 'sales_staff',
    isActive: true,
    loginVersion: 1,
  });
  return member;
}

describe('Group 2 Phase 3 — Write-Through Catalog Projections & Listener Removal', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.failNextBatchCommit = false;
    state.storage.clear();
    installMockBrowserGlobals();
    clearCachedCatalogProjectionContext();
  });

  afterEach(() => {
    clearCachedCatalogProjectionContext();
    vi.unstubAllGlobals();
  });

  it('removes owner staffCatalog and storefrontCatalog live listeners & reactive diff effects while keeping narrowed staff query', () => {
    const ctxSource = readFileSync(resolve(process.cwd(), 'src/contexts/ShopDataContext.tsx'), 'utf8');
    expect(ctxSource).not.toContain("listenList<StaffCatalogItem>('staffCatalog'");
    expect(ctxSource).not.toContain("listenList<StorefrontCatalogItem>('storefrontCatalog'");
    expect(ctxSource).not.toContain('syncStaffCatalogDocuments(');
    expect(ctxSource).not.toContain('syncStorefrontCatalogDocuments(');
    expect(ctxSource).toContain('const totalListeners = ENABLE_GROUP2_WINDOWING ? 28 : 26;');

    const staffBranchStart = ctxSource.indexOf("const catPath = `shops/${shopId}/staffCatalog`;");
    const staffBranch = ctxSource.slice(staffBranchStart, staffBranchStart + 320);
    expect(staffBranch).toContain("where('allowedStaffUids', 'array-contains', user.uid)");
    expect(staffBranch).toContain("where('isActive', '==', true)");
    expect(staffBranch).toContain("orderBy('name', 'asc')");
    expect(staffBranch).not.toContain("where('ownerUid'");
  });

  it('keeps staffCatalog and storefrontCatalog synchronized write-through across product, sale, purchase, adjustment, brand, staff, and website order mutations', async () => {
    const staff = seedActiveStaff('staff_uid_1');
    const existingBrand: Brand = {
      id: 'brand_1',
      ownerUid: SHOP_ID,
      name: 'CarePharma',
      categoryIds: ['cat_1'],
    };
    state.docs.set(`shops/${SHOP_ID}/brands/brand_1`, existingBrand as unknown as Record<string, unknown>);
    state.docs.set(`shops/${SHOP_ID}/suppliers/sup_1`, {
      id: 'sup_1',
      ownerUid: SHOP_ID,
      name: 'MedSupply',
      phone: '',
      totalPurchases: 0,
      totalPaid: 0,
      balanceDue: 0,
    });

    // 1. createProduct writes both staffCatalog and storefrontCatalog directly
    const createdId = await createProduct(SHOP_ID, {
      name: 'Paracetamol 500mg',
      categoryId: 'cat_1',
      categoryName: 'Pain Relief',
      brandId: 'brand_1',
      brandName: 'CarePharma',
      purchasePrice: 50,
      salePrice: 80,
      wholesalePrice: 70,
      currentStock: 20,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Strip',
      baseUnit: 'Strip',
      supplierId: 'sup_1',
      supplierName: 'MedSupply',
      expiryDate: '',
      isActive: true,
    });

    const sfAfterCreate = state.docs.get(
      `shops/${SHOP_ID}/storefrontCatalog/${createdId}`
    ) as StorefrontCatalogItem | undefined;
    expect(sfAfterCreate?.name).toBe('Paracetamol 500mg');
    expect(sfAfterCreate?.currentStock).toBe(20);

    await vi.waitFor(() => {
      const scAfterCreate = state.docs.get(
        `shops/${SHOP_ID}/staffCatalog/${createdId}`
      ) as StaffCatalogItem | undefined;
      expect(scAfterCreate?.allowedStaffUids).toEqual(['staff_uid_1']);
      expect(scAfterCreate?.currentStock).toBe(20);
    });

    // 2. updateProduct syncs price + metadata write-through
    const createdProduct = {
      ...(state.docs.get(`shops/${SHOP_ID}/products/${createdId}`) as Record<string, unknown>),
      id: createdId,
    } as unknown as Product;
    await updateProduct(SHOP_ID, createdId, {
      name: 'Paracetamol Extra',
      categoryId: createdProduct.categoryId,
      categoryName: createdProduct.categoryName,
      brandId: createdProduct.brandId,
      brandName: createdProduct.brandName,
      purchasePrice: createdProduct.purchasePrice,
      salePrice: 95,
      wholesalePrice: createdProduct.wholesalePrice,
      minStockLevel: createdProduct.minStockLevel,
      maxStockLevel: createdProduct.maxStockLevel,
      unit: createdProduct.unit,
      baseUnit: createdProduct.baseUnit,
      supplierId: createdProduct.supplierId,
      supplierName: createdProduct.supplierName,
      expiryDate: createdProduct.expiryDate,
      isActive: true,
    });
    await vi.waitFor(() => {
      expect(
        (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
          ?.salePrice
      ).toBe(95);
      expect(
        (
          state.docs.get(
            `shops/${SHOP_ID}/storefrontCatalog/${createdId}`
          ) as unknown as StorefrontCatalogItem
        )?.name
      ).toBe('Paracetamol Extra');
    });

    // 3. createSale -> decrement stock reflected write-through after flush
    const currentProd = () =>
      ({
        ...(state.docs.get(`shops/${SHOP_ID}/products/${createdId}`) as Record<string, unknown>),
        id: createdId,
      }) as unknown as Product;

    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-12-06',
      paymentMethod: 'Cash',
      notes: '',
      items: [{ productId: createdId, quantity: 4, salePricePerUnit: 95 }],
    });
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(16);
    expect(
      (
        state.docs.get(
          `shops/${SHOP_ID}/storefrontCatalog/${createdId}`
        ) as unknown as StorefrontCatalogItem
      ).currentStock
    ).toBe(16);

    // 4. editSale & cancelSale restore/adjust stock in projections
    const saleItemDocId = Array.from(state.docs.keys()).find((k) =>
      k.startsWith(`shops/${SHOP_ID}/saleItems/`)
    )!;
    const saleItemData = {
      ...(state.docs.get(saleItemDocId) as Record<string, unknown>),
      id: saleItemDocId.split('/').pop()!,
    };
    const saleData = {
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as Record<string, unknown>),
      id: saleId,
    };

    await editSale(
      SHOP_ID,
      saleData as never,
      [saleItemData as never],
      {
        saleDate: '2026-12-06',
        paymentMethod: 'Online',
        notes: 'edited',
        items: [{ productId: createdId, quantity: 6, salePricePerUnit: 95 }],
      }
    );
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(14);

    const updatedSale = {
      ...(state.docs.get(`shops/${SHOP_ID}/sales/${saleId}`) as Record<string, unknown>),
      id: saleId,
    };
    await cancelSale(SHOP_ID, updatedSale as never);
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(20);

    // 5. createPurchase & cancelPurchase reflect stock in projections
    const poId = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-12-06',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 500,
      notes: '',
      items: [{ productId: createdId, quantity: 10, purchasePricePerUnit: 50 }],
    });
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (
        state.docs.get(
          `shops/${SHOP_ID}/storefrontCatalog/${createdId}`
        ) as unknown as StorefrontCatalogItem
      ).currentStock
    ).toBe(30);

    const poItemKey = Array.from(state.docs.keys()).find((k) =>
      k.startsWith(`shops/${SHOP_ID}/purchaseItems/`)
    )!;
    const poItem = {
      ...(state.docs.get(poItemKey) as Record<string, unknown>),
      id: poItemKey.split('/').pop()!,
    };
    const poDoc = {
      ...(state.docs.get(`shops/${SHOP_ID}/purchases/${poId}`) as Record<string, unknown>),
      id: poId,
    };
    await cancelPurchase(SHOP_ID, poDoc as never, 'Cancelled', {
      preloadedItems: [poItem as never],
    });
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(20);

    // 6. createStockAdjustment reflects adjusted stock write-through
    await createStockAdjustment(SHOP_ID, {
      productId: createdId,
      adjustmentType: 'damaged',
      quantity: 3,
      adjustmentDate: '2026-12-06',
      reason: 'Damaged pack',
      notes: '',
    });
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(17);

    // 7. updateBrand propagates brandName change write-through
    await updateBrand(SHOP_ID, existingBrand.id, {
      name: 'CarePharma Plus',
      categoryIds: ['cat_1'],
    });
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .brandName
    ).toBe('CarePharma Plus');
    expect(
      (
        state.docs.get(
          `shops/${SHOP_ID}/storefrontCatalog/${createdId}`
        ) as unknown as StorefrontCatalogItem
      ).brand
    ).toBe('CarePharma Plus');

    // 8. updateStaffMember updates allowedStaffUids across staffCatalog
    await updateStaffMember(
      SHOP_ID,
      staff,
      {
        name: staff.name,
        phone: staff.phone,
        isActive: false,
        permissions: staff.permissions,
      },
      [currentProd()],
      [staff]
    );
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .allowedStaffUids
    ).toEqual([]);

    // 9. websiteOrder confirm + cancel adjusts storefrontCatalog & staffCatalog
    state.docs.set(`shops/${SHOP_ID}/websiteOrders/wo_1`, {
      id: 'wo_1',
      ownerUid: SHOP_ID,
      shopId: SHOP_ID,
      orderNumber: 'WEB-1',
      customerName: 'Bilal',
      customerPhone: '03001112223',
      customerAddress: '',
      customerNotes: '',
      paymentMethod: 'Cash on Delivery',
      status: 'Pending Confirmation',
      subtotal: 190,
      deliveryFee: 0,
      totalAmount: 190,
      totalQuantity: 2,
      itemCount: 1,
    });
    state.docs.set(`shops/${SHOP_ID}/websiteOrders/wo_1/items/woi_1`, {
      id: 'woi_1',
      ownerUid: SHOP_ID,
      shopId: SHOP_ID,
      orderId: 'wo_1',
      productId: createdId,
      productName: 'Paracetamol Extra',
      unitName: 'Strip',
      quantity: 2,
      conversionFactor: 1,
      baseQuantity: 2,
      unitPrice: 95,
      lineTotal: 190,
    });
    await confirmWebsiteOrder(SHOP_ID, {
      id: 'wo_1',
      ownerUid: SHOP_ID,
      shopId: SHOP_ID,
      orderNumber: 'WEB-1',
      customerName: 'Bilal',
      customerPhone: '03001112223',
      customerAddress: '',
      customerNotes: '',
      paymentMethod: 'Cash on Delivery',
      subtotal: 190,
      deliveryFee: 0,
      totalAmount: 190,
      totalQuantity: 2,
      itemCount: 1,
      status: 'Pending Confirmation',
      items: [
        {
          id: 'woi_1',
          ownerUid: SHOP_ID,
          orderId: 'wo_1',
          productId: createdId,
          productName: 'Paracetamol Extra',
          unitName: 'Strip',
          quantity: 2,
          conversionFactor: 1,
          baseQuantity: 2,
          unitPrice: 95,
          lineTotal: 190,
        },
      ],
    });
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (
        state.docs.get(
          `shops/${SHOP_ID}/storefrontCatalog/${createdId}`
        ) as unknown as StorefrontCatalogItem
      ).currentStock
    ).toBe(15);

    const confirmedOrderDoc = state.docs.get(`shops/${SHOP_ID}/websiteOrders/wo_1`) as Record<
      string,
      unknown
    >;
    await cancelConfirmedWebsiteOrder(SHOP_ID, {
      ...confirmedOrderDoc,
      id: 'wo_1',
      items: [
        {
          id: 'woi_1',
          ownerUid: SHOP_ID,
          orderId: 'wo_1',
          productId: createdId,
          productName: 'Paracetamol Extra',
          unitName: 'Strip',
          quantity: 2,
          conversionFactor: 1,
          baseQuantity: 2,
          unitPrice: 95,
          lineTotal: 190,
        },
      ],
    } as never);
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(17);

    // 10. reconcileStaffSaleToOwnerLedger triggers projection sync
    state.docs.set(`shops/${SHOP_ID}/staffSales/ss_1`, {
      id: 'ss_1',
      ownerUid: SHOP_ID,
      saleNumber: 'STF-1',
      saleDate: '2026-12-06',
      paymentMethod: 'Cash',
      totalAmount: 95,
      totalQuantity: 1,
      itemCount: 1,
      staffId: staff.id,
      staffName: staff.name,
      staffAuthUid: staff.authUid,
      syncedToLedger: false,
      status: 'completed',
      items: [
        {
          productId: createdId,
          productName: 'Paracetamol Extra',
          quantity: 1,
          unitName: 'Strip',
          unitQuantity: 1,
          conversionFactor: 1,
          baseQuantity: 1,
          salePricePerUnit: 95,
          lineTotal: 95,
        },
      ],
    });
    const staffSaleDoc = state.docs.get(`shops/${SHOP_ID}/staffSales/ss_1`) as Record<
      string,
      unknown
    >;
    await reconcileStaffSaleToOwnerLedger(SHOP_ID, staffSaleDoc as never);
    await flushScheduledCatalogProjectionSync(SHOP_ID);
    expect(
      (state.docs.get(`shops/${SHOP_ID}/staffCatalog/${createdId}`) as unknown as StaffCatalogItem)
        .currentStock
    ).toBe(16);
  });

  it('honors localStorage storefrontCatalog opt-in toggle and recovers failed projection writes via retry queue', async () => {
    seedActiveStaff('staff_uid_1');
    seedProduct({ id: 'p_retry', name: 'Vitamin D3' });

    // Disable storefront sync -> only staffCatalog writes
    setStorefrontCatalogEnabled(SHOP_ID, false);
    expect(getStorefrontCatalogEnabled(SHOP_ID)).toBe(false);
    await syncCatalogProjectionsForProducts(SHOP_ID, ['p_retry']);
    expect(state.docs.has(`shops/${SHOP_ID}/staffCatalog/p_retry`)).toBe(true);
    expect(state.docs.has(`shops/${SHOP_ID}/storefrontCatalog/p_retry`)).toBe(false);

    // Re-enable storefront sync and simulate batch failure -> enqueues retry
    setStorefrontCatalogEnabled(SHOP_ID, true);
    state.failNextBatchCommit = true;
    await syncCatalogProjectionsForProducts(SHOP_ID, ['p_retry']);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual(['p_retry']);
    expect(state.docs.has(`shops/${SHOP_ID}/storefrontCatalog/p_retry`)).toBe(false);

    // Recovery flush replays queued projection and clears retry queue
    const flushed = await flushPendingCatalogProjectionRetries(SHOP_ID);
    expect(flushed).toBe(1);
    expect(loadCatalogProjectionRetries(SHOP_ID)).toEqual([]);
    expect(state.docs.has(`shops/${SHOP_ID}/storefrontCatalog/p_retry`)).toBe(true);
  });

  it('rebuildAllCatalogProjections paginates >500 products cleanly and prunes orphaned catalog docs', async () => {
    seedActiveStaff('staff_uid_1');
    for (let i = 1; i <= 520; i += 1) {
      seedProduct({
        id: `p_${String(i).padStart(4, '0')}`,
        name: `Product ${String(i).padStart(4, '0')}`,
        currentStock: i,
      });
    }
    state.docs.set(`shops/${SHOP_ID}/staffCatalog/orphan_staff_1`, {
      ownerUid: SHOP_ID,
      productId: 'orphan_staff_1',
      name: 'Deleted Product',
    });
    state.docs.set(`shops/${SHOP_ID}/storefrontCatalog/orphan_sf_1`, {
      ownerUid: SHOP_ID,
      productId: 'orphan_sf_1',
      name: 'Deleted Public Product',
    });

    const progressUpdates: number[] = [];
    const summary = await rebuildAllCatalogProjections(SHOP_ID, {
      onProgress: (p) => progressUpdates.push(p.processedProducts),
    });

    expect(summary.processedProducts).toBe(520);
    expect(summary.totalProducts).toBe(520);
    expect(summary.writtenOps).toBe(1040);
    expect(summary.deletedOps).toBe(2);
    expect(progressUpdates).toContain(500);
    expect(progressUpdates[progressUpdates.length - 1]).toBe(520);
    expect(state.docs.has(`shops/${SHOP_ID}/staffCatalog/p_0520`)).toBe(true);
    expect(state.docs.has(`shops/${SHOP_ID}/storefrontCatalog/p_0520`)).toBe(true);
    expect(state.docs.has(`shops/${SHOP_ID}/staffCatalog/orphan_staff_1`)).toBe(false);
    expect(state.docs.has(`shops/${SHOP_ID}/storefrontCatalog/orphan_sf_1`)).toBe(false);
  });
});
