import type { QueryDocumentSnapshot } from 'firebase/firestore';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Brand,
  Category,
  Expense,
  Product,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  StaffMember,
  StockAdjustment,
  StockMovement,
  Supplier,
} from '../types/shop';
import { roundMoney, roundMoneyUp } from '../utils/formatters';

const simFirestore = vi.hoisted(() => ({
  collections: new Map<string, Array<{ id: string; data: Record<string, unknown> }>>(),
  getDocsCalls: 0,
}));

vi.mock('../lib/firebase', () => ({
  db: { __mockDb: true },
  auth: { currentUser: { uid: 'scale_owner_1' } },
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

vi.mock('firebase/firestore', () => {
  const collection = (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  });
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

  const getDocs = async (q: {
    path: string;
    constraints: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      dir?: string;
      count?: number;
      cursorId?: string;
    }>;
  }) => {
    simFirestore.getDocsCalls += 1;
    let rows = [...(simFirestore.collections.get(q.path) || [])];

    for (const c of q.constraints) {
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

    const orderConstraint = q.constraints.find((c) => c.__type === 'orderBy');
    if (orderConstraint?.field) {
      const f = orderConstraint.field;
      const mult = orderConstraint.dir === 'desc' ? -1 : 1;
      rows.sort((a, b) => String(a.data[f] || '').localeCompare(String(b.data[f] || '')) * mult);
    }

    const afterConstraint = q.constraints.find((c) => c.__type === 'startAfter');
    if (afterConstraint?.cursorId) {
      const idx = rows.findIndex((r) => r.id === afterConstraint.cursorId);
      rows = idx >= 0 ? rows.slice(idx + 1) : [];
    }

    const limitConstraint = q.constraints.find((c) => c.__type === 'limit');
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

  return {
    collection,
    where,
    orderBy,
    limit,
    startAfter,
    query,
    getDocs,
  };
});

import {
  buildSheetSyncPayload,
  countSheetSyncRecords,
  type ShopSnapshotData,
} from './googleSheetsMapper';
import {
  queryProductsPageFromDatabase,
  searchProductsCatalog,
  type SearchableProductItem,
} from './productSearchService';
import {
  filterAndRankSelectOptions,
  queryOwnerCollectionPageSlice,
  type SearchableSelectOption,
} from './recordSearchService';

const BRANDS = ['Pampers', 'Molfix', 'Pepsi', 'Nestle', 'Shield', 'Canbebe', 'Tapal', 'Knorr'];
const CATEGORIES = ['Baby Diapers', 'Beverages', 'Baby Care', 'Grocery', 'Dairy', 'Snacks'];

function buildSyntheticSearchCatalog(count: number): SearchableProductItem[] {
  const items: SearchableProductItem[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const brandName = BRANDS[i % BRANDS.length];
    const categoryName = CATEGORIES[i % CATEGORIES.length];
    const isSpecialMatch = i === count - 250;
    const isSecondaryMatch = i === count - 125;
    const isInactive = i % 20 === 0;
    const name = isSpecialMatch
      ? 'Paracetamol Syrup 120ml'
      : isSecondaryMatch
        ? 'Paramount Baby Powder 200g'
        : `${brandName} Item ${i} Pack`;

    items[i] = {
      id: `prod_${i}`,
      name,
      brandName,
      categoryName,
      salePrice: 120 + (i % 50),
      wholesalePrice: 110 + (i % 50),
      purchasePrice: 90 + (i % 40),
      currentStock: isSecondaryMatch ? 0 : (i % 40) + 1,
      unit: 'Piece',
      baseUnit: 'Piece',
      originType: i % 2 === 0 ? 'local' : 'imported',
      bottleSize: i % 5 === 0 ? '120ml' : '',
      storageLocation: `Rack ${(i % 25) + 1}`,
      isActive: !isInactive,
    };
  }
  return items;
}

function buildSyntheticSelectOptions(count: number): SearchableSelectOption[] {
  const opts: SearchableSelectOption[] = new Array(count);
  for (let i = 0; i < count; i += 1) {
    const brandName = BRANDS[i % BRANDS.length];
    const categoryName = CATEGORIES[i % CATEGORIES.length];
    const label =
      i === count - 300
        ? 'Zamzam Cola 1.5L'
        : i === count - 100
          ? 'Zamindar Oil 5L'
          : `${brandName} Option ${i}`;
    opts[i] = {
      value: `opt_${i}`,
      label,
      subtitle: categoryName,
      meta: `SKU-${i}`,
      keywords: [brandName, categoryName, i === count - 50 ? 'specialkeyword' : `tag${i % 30}`],
    };
  }
  return opts;
}

function buildSyntheticSnapshotData(rowScale = 2500): ShopSnapshotData {
  const categories: Category[] = CATEGORIES.map((name, idx) => ({
    id: `cat_${idx}`,
    ownerUid: 'scale_owner_1',
    name,
    description: `${name} items`,
  }));
  const brands: Brand[] = BRANDS.map((name, idx) => ({
    id: `br_${idx}`,
    ownerUid: 'scale_owner_1',
    name,
    categoryIds: [`cat_${idx % categories.length}`],
    isActive: true,
  }));
  const suppliers: Supplier[] = Array.from({ length: 40 }, (_, i) => ({
    id: `sup_${i}`,
    ownerUid: 'scale_owner_1',
    name: `Supplier ${i}`,
    phone: `0300000${String(i).padStart(4, '0')}`,
    address: 'Lahore',
    totalPurchased: 10000,
    totalPaid: 7500,
    outstandingBalance: 2500,
    notes: '',
  }));

  const products: Product[] = Array.from({ length: rowScale }, (_, i) => ({
    id: `p_${i}`,
    ownerUid: 'scale_owner_1',
    name: `Product ${i}`,
    categoryId: `cat_${i % categories.length}`,
    categoryName: categories[i % categories.length].name,
    brandId: `br_${i % brands.length}`,
    brandName: brands[i % brands.length].name,
    purchasePrice: 80,
    salePrice: 120,
    wholesalePrice: 110,
    currentStock: 25,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: `sup_${i % suppliers.length}`,
    supplierName: suppliers[i % suppliers.length].name,
    expiryDate: '',
    profitMarginPct: 33.33,
    isActive: true,
  }));

  const sales: Sale[] = [];
  const saleItems: SaleItem[] = [];
  for (let i = 0; i < rowScale; i += 1) {
    const day = String((i % 28) + 1).padStart(2, '0');
    const month = String((i % 6) + 1).padStart(2, '0');
    const saleId = `sale_${i}`;
    sales.push({
      id: saleId,
      ownerUid: 'scale_owner_1',
      saleNumber: `SL-${i + 1}`,
      saleDate: `2026-${month}-${day}`,
      saleDateTime: `${day}-${month}-2026 11:00`,
      paymentMethod: i % 2 === 0 ? 'Cash' : 'Online',
      totalAmount: 240,
      totalCost: 160,
      totalProfit: 80,
      totalQuantity: 2,
      itemCount: 1,
      notes: '',
      status: i % 25 === 0 ? 'cancelled' : 'completed',
      staffId: `staff_${i % 4}`,
      staffName: `Staff ${i % 4}`,
    });
    saleItems.push({
      id: `si_${i}`,
      ownerUid: 'scale_owner_1',
      saleId,
      productId: `p_${i % rowScale}`,
      productName: `Product ${i % rowScale}`,
      categoryId: 'cat_0',
      categoryName: categories[0].name,
      brandId: 'br_0',
      brandName: brands[0].name,
      quantity: 2,
      salePricePerUnit: 120,
      purchasePriceAtSale: 80,
      lineTotal: 240,
      lineCost: 160,
      lineProfit: 80,
      saleDate: `2026-${month}-${day}`,
      status: i % 25 === 0 ? 'cancelled' : 'completed',
    });
  }

  const purchases: Purchase[] = Array.from({ length: Math.floor(rowScale / 2) }, (_, i) => ({
    id: `po_${i}`,
    ownerUid: 'scale_owner_1',
    purchaseNumber: `PR-${i + 1}`,
    supplierId: `sup_${i % suppliers.length}`,
    supplierName: suppliers[i % suppliers.length].name,
    purchaseDate: '2026-03-01',
    paymentMethod: 'Cash',
    totalAmount: 1000,
    amountPaid: 1000,
    balanceDue: 0,
    totalQuantity: 10,
    itemCount: 1,
    notes: '',
    status: 'completed',
  }));

  const purchaseItems: PurchaseItem[] = purchases.map((po, i) => ({
    id: `pi_${i}`,
    ownerUid: 'scale_owner_1',
    purchaseId: po.id,
    supplierId: po.supplierId,
    productId: `p_${i % rowScale}`,
    productName: `Product ${i % rowScale}`,
    quantity: 10,
    purchasePricePerUnit: 100,
    lineTotal: 1000,
    purchaseDate: po.purchaseDate,
    status: 'completed',
  }));

  const expenses: Expense[] = Array.from({ length: 500 }, (_, i) => ({
    id: `exp_${i}`,
    ownerUid: 'scale_owner_1',
    title: `Expense ${i}`,
    categoryId: 'ec_1',
    categoryName: 'Utilities',
    amount: 500,
    expenseDate: `2026-0${(i % 6) + 1}-15`,
    paymentMethod: 'Cash',
    notes: '',
  }));

  const stockMovements: StockMovement[] = Array.from({ length: rowScale }, (_, i) => ({
    id: `mov_${i}`,
    ownerUid: 'scale_owner_1',
    productId: `p_${i % rowScale}`,
    productName: `Product ${i % rowScale}`,
    movementType: 'sale',
    quantityChange: -2,
    previousStock: 27,
    newStock: 25,
    referenceId: `sale_${i}`,
    movementDate: '2026-03-01',
    notes: '',
  }));

  const stockAdjustments: StockAdjustment[] = Array.from({ length: 120 }, (_, i) => ({
    id: `adj_${i}`,
    ownerUid: 'scale_owner_1',
    productId: `p_${i % rowScale}`,
    productName: `Product ${i % rowScale}`,
    adjustmentType: 'damaged',
    quantity: 1,
    previousStock: 26,
    newStock: 25,
    adjustmentDate: '2026-03-01',
    reason: 'Damaged',
    notes: '',
  }));

  const staffMembers: StaffMember[] = Array.from({ length: 4 }, (_, i) => ({
    id: `staff_${i}`,
    ownerUid: 'scale_owner_1',
    shopId: 'scale_owner_1',
    shopCode: 'scale_s',
    name: `Staff ${i}`,
    phone: `0300111000${i}`,
    username: `staff${i}`,
    usernameLower: `staff${i}`,
    authUid: `staff_auth_${i}`,
    loginVersion: 1,
    role: 'sales_staff',
    permissions: {
      canAddSales: true,
      canViewOwnSales: true,
      canViewStock: true,
    },
    isActive: true,
  }));

  return {
    products,
    sales,
    saleItems,
    purchases,
    purchaseItems,
    expenses,
    stockMovements,
    stockAdjustments,
    suppliers,
    categories,
    brands,
    staffMembers,
  };
}

describe('Remaining Scalability 10k / 50k / 100k Synthetic Benchmarks & Verification', () => {
  beforeEach(() => {
    simFirestore.collections.clear();
    simFirestore.getDocsCalls = 0;
  });

  it('scales product search cleanly across 10k, 50k, and 100k items with WeakMap + prefix caching', () => {
    const metrics: Array<Record<string, unknown>> = [];

    for (const size of [10_000, 50_000, 100_000]) {
      const catalog = buildSyntheticSearchCatalog(size);

      const tCold0 = performance.now();
      const rPrefix = searchProductsCatalog(catalog, 'para');
      const coldMs = Number((performance.now() - tCold0).toFixed(2));

      // Incremental extension hits prefix-narrowing candidate list!
      const tNarrow0 = performance.now();
      const rExact = searchProductsCatalog(catalog, 'paracetamol');
      const narrowMs = Number((performance.now() - tNarrow0).toFixed(2));

      // Exact repeat query hits recentQueries cache immediately
      const tHit0 = performance.now();
      const rHit = searchProductsCatalog(catalog, 'paracetamol');
      const repeatHitMs = Number((performance.now() - tHit0).toFixed(2));

      expect(rPrefix.map((r) => r.item.name)).toEqual([
        'Paracetamol Syrup 120ml',
        'Paramount Baby Powder 200g',
      ]);
      expect(rExact).toHaveLength(1);
      expect(rExact[0].item.name).toBe('Paracetamol Syrup 120ml');
      expect(rHit).toBe(rExact);

      // Inactive items (every 20th index -> brand matches still skip inactive)
      const brandResults = searchProductsCatalog(catalog, 'Pampers');
      expect(brandResults.every((r) => r.item.isActive !== false)).toBe(true);

      metrics.push({ size, coldMs, narrowMs, repeatHitMs, activeBrandMatches: brandResults.length });
    }

    console.log('[BENCH_SCALE_SEARCH]', JSON.stringify(metrics));
  });

  it('scales SearchableSelect option ranking cleanly across 10k, 50k, and 100k options', () => {
    const metrics: Array<Record<string, unknown>> = [];

    for (const size of [10_000, 50_000, 100_000]) {
      const options = buildSyntheticSelectOptions(size);

      const tCold0 = performance.now();
      const rPrefix = filterAndRankSelectOptions(options, 'zam');
      const coldMs = Number((performance.now() - tCold0).toFixed(2));

      const tNarrow0 = performance.now();
      const rExact = filterAndRankSelectOptions(options, 'zamzam');
      const narrowMs = Number((performance.now() - tNarrow0).toFixed(2));

      const tKeyword0 = performance.now();
      const rKw = filterAndRankSelectOptions(options, 'specialkeyword');
      const keywordMs = Number((performance.now() - tKeyword0).toFixed(2));

      expect(rPrefix.map((o) => o.label)).toEqual([
        'Zamindar Oil 5L',
        'Zamzam Cola 1.5L',
      ]);
      expect(rExact.map((o) => o.label)).toEqual(['Zamzam Cola 1.5L']);
      expect(rKw).toHaveLength(1);

      metrics.push({ size, coldMs, narrowMs, keywordMs });
    }

    console.log('[BENCH_SCALE_SELECT]', JSON.stringify(metrics));
  });

  it('paginates products, staffCatalog, and owner collection slices via startAfter cursors', async () => {
    const shopId = 'scale_owner_1';
    const ownerProdDocs = Array.from({ length: 120 }, (_, i) => ({
      id: `p_${String(i).padStart(3, '0')}`,
      data: {
        ownerUid: shopId,
        name: `Catalog Item ${String(i).padStart(3, '0')}`,
        categoryName: 'Baby Care',
        brandName: 'Brand',
        salePrice: 100.2,
        purchasePrice: 70,
        currentStock: 10,
        unit: 'Piece',
        isActive: i % 15 !== 0,
      },
    }));
    const staffCatDocs = Array.from({ length: 55 }, (_, i) => ({
      id: `sc_${String(i).padStart(3, '0')}`,
      data: {
        ownerUid: shopId,
        productId: `p_${i}`,
        name: `Staff Item ${String(i).padStart(3, '0')}`,
        categoryName: 'Baby Care',
        brandName: 'Brand',
        salePrice: 99.1,
        currentStock: 8,
        unit: 'Piece',
        isActive: true,
        allowedStaffUids: ['staff_uid_1'],
      },
    }));
    const supplierDocs = Array.from({ length: 75 }, (_, i) => ({
      id: `sup_${String(i).padStart(3, '0')}`,
      data: {
        ownerUid: shopId,
        name: `Supplier ${i}`,
        phone: '03001112233',
        address: '',
        totalPurchased: 0,
        totalPaid: 0,
        outstandingBalance: 0,
        notes: '',
      },
    }));

    simFirestore.collections.set(`shops/${shopId}/products`, ownerProdDocs);
    simFirestore.collections.set(`shops/${shopId}/staffCatalog`, staffCatDocs);
    simFirestore.collections.set(`shops/${shopId}/suppliers`, supplierDocs);

    // 1) Owner products cursor pagination (pageSize 50 across 120 docs -> 50, 50, 20)
    const p1 = await queryProductsPageFromDatabase({
      shopId,
      role: 'owner',
      pageSize: 50,
      includeInactive: true,
    });
    expect(p1.items).toHaveLength(50);
    expect(p1.hasMore).toBe(true);
    expect(p1.items[0].salePrice).toBe(101); // roundMoneyUp preserved

    const p2 = await queryProductsPageFromDatabase({
      shopId,
      role: 'owner',
      pageSize: 50,
      afterDoc: p1.lastDoc as QueryDocumentSnapshot,
      includeInactive: true,
    });
    expect(p2.items).toHaveLength(50);
    expect(p2.hasMore).toBe(true);

    const p3 = await queryProductsPageFromDatabase({
      shopId,
      role: 'owner',
      pageSize: 50,
      afterDoc: p2.lastDoc as QueryDocumentSnapshot,
      includeInactive: true,
    });
    expect(p3.items).toHaveLength(20);
    expect(p3.hasMore).toBe(false);

    const uniqueProdIds = new Set([...p1.items, ...p2.items, ...p3.items].map((i) => i.id));
    expect(uniqueProdIds.size).toBe(120);

    // 2) Staff catalog cursor pagination (55 docs -> 30, 25)
    const s1 = await queryProductsPageFromDatabase({
      shopId,
      role: 'sales_staff',
      authUid: 'staff_uid_1',
      pageSize: 30,
    });
    expect(s1.items).toHaveLength(30);
    expect(s1.hasMore).toBe(true);
    expect(s1.items[0].salePrice).toBe(100); // roundMoneyUp(99.1)

    const s2 = await queryProductsPageFromDatabase({
      shopId,
      role: 'sales_staff',
      authUid: 'staff_uid_1',
      pageSize: 30,
      afterDoc: s1.lastDoc as QueryDocumentSnapshot,
    });
    expect(s2.items).toHaveLength(25);
    expect(s2.hasMore).toBe(false);

    // 3) Owner collection slice pagination (suppliers: 75 docs -> 40, 35)
    const sup1 = await queryOwnerCollectionPageSlice<Omit<Supplier, 'id'>>(shopId, 'suppliers', {
      pageSize: 40,
    });
    expect(sup1.items).toHaveLength(40);
    expect(sup1.hasMore).toBe(true);

    const sup2 = await queryOwnerCollectionPageSlice<Omit<Supplier, 'id'>>(shopId, 'suppliers', {
      pageSize: 40,
      afterDoc: sup1.lastDoc as QueryDocumentSnapshot,
    });
    expect(sup2.items).toHaveLength(35);
    expect(sup2.hasMore).toBe(false);
  });

  it('matches buildSheetSyncPayload row counts 100% via countSheetSyncRecords without building row matrices', () => {
    const snapshot = buildSyntheticSnapshotData(3000);
    const tabs = [
      'Products',
      'Sales',
      'Sales Details',
      'Purchases',
      'Purchase Details',
      'Expenses',
      'Inventory',
      'Stock Movements',
      'Stock Adjustments',
      'Suppliers',
      'Categories & Brands',
      'Daily Summary',
      'Monthly Summary',
      'Staff Performance',
    ] as const;

    const tPayload0 = performance.now();
    const fullPayload = buildSheetSyncPayload(snapshot, [...tabs]);
    const payloadMs = Number((performance.now() - tPayload0).toFixed(2));

    const tCount0 = performance.now();
    const fastTotal = countSheetSyncRecords(snapshot, [...tabs]);
    const countMs = Number((performance.now() - tCount0).toFixed(2));

    const actualTotal = Object.values(fullPayload).reduce(
      (sum, rows) => sum + (rows?.length || 0),
      0
    );
    expect(fastTotal).toBe(actualTotal);

    // Verify per-tab parity individually
    for (const tab of tabs) {
      const singlePayload = buildSheetSyncPayload(snapshot, [tab]);
      const singleCount = countSheetSyncRecords(snapshot, [tab]);
      expect(singleCount).toBe(singlePayload[tab]?.length || 0);
    }

    // Verify O(1) entity-only count path runs instantaneously
    const tEntityOnly0 = performance.now();
    const entityCount = countSheetSyncRecords(snapshot, ['Products', 'Sales', 'Sales Details']);
    const entityOnlyMs = Number((performance.now() - tEntityOnly0).toFixed(2));
    expect(entityCount).toBe(
      snapshot.products.length + snapshot.sales.length + snapshot.saleItems.length
    );
    expect(entityOnlyMs).toBeLessThan(10);

    console.log('[BENCH_SHEETS_COUNT]', JSON.stringify({ payloadMs, countMs, entityOnlyMs, fastTotal }));
  });

  it('preserves whole-PKR roundMoneyUp vs internal accounting roundMoney invariants', () => {
    expect(roundMoneyUp(101.0)).toBe(101);
    expect(roundMoneyUp(101.01)).toBe(102);
    expect(roundMoneyUp(101.5)).toBe(102);
    expect(roundMoneyUp(0.01)).toBe(1);
    expect(roundMoney(101.234)).toBe(101.23);
  });
});
