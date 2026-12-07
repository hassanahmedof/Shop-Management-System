import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Category, Product, ProductTemplate, StaffCatalogItem } from '../types/shop';

vi.mock('../lib/firebase', () => ({
  db: {},
}));

import {
  getProductSearchPerfStats,
  mapProductsToSearchable,
  reconcileSearchableProducts,
  reconcileSearchableStaffCatalog,
  resetProductSearchPerfStats,
  searchProductsCatalog,
} from './productSearchService';

function makeProduct(index: number, overrides: Partial<Product> = {}): Product {
  return {
    id: `prod_${index}`,
    ownerUid: 'shop_1',
    name: `CareMart Product ${String(index).padStart(5, '0')}`,
    brandId: index % 2 === 0 ? 'b_gsk' : 'b_pampers',
    brandName: index % 2 === 0 ? 'GSK' : 'Pampers',
    categoryId: index % 3 === 0 ? 'c_med' : 'c_baby',
    categoryName: index % 3 === 0 ? 'Medicine' : 'Baby Care',
    purchasePrice: 80,
    salePrice: 100,
    wholesalePrice: 95,
    currentStock: 25,
    minStockLevel: 5,
    maxStockLevel: 100,
    supplierId: 'sup_1',
    supplierName: 'Default Supplier',
    expiryDate: '',
    profitMarginPct: 25,
    unit: 'Piece',
    baseUnit: 'Piece',
    originType: index % 5 === 0 ? 'imported' : 'local',
    bottleSize: index % 4 === 0 ? '500ml' : '',
    storageLocation: `Rack ${index % 10}`,
    isActive: true,
    packagingUnits: [
      {
        unitName: 'Piece',
        conversionQty: 1,
        allowSale: true,
        allowPurchase: true,
        salePrice: 100,
        wholesalePrice: 95,
        purchasePrice: 80,
        isDefaultSale: true,
      },
      {
        unitName: 'Pack',
        conversionQty: 10,
        allowSale: true,
        allowPurchase: true,
        salePrice: 950,
        wholesalePrice: 900,
        purchasePrice: 780,
      },
    ],
    ...overrides,
  };
}

function makeStaffCatalogEntry(index: number, overrides: Partial<StaffCatalogItem> = {}): StaffCatalogItem {
  return {
    id: `prod_${index}`,
    productId: `prod_${index}`,
    ownerUid: 'shop_1',
    name: `Staff Item ${String(index).padStart(5, '0')}`,
    brandName: index % 2 === 0 ? 'GSK' : 'Pampers',
    categoryName: index % 3 === 0 ? 'Medicine' : 'Baby Care',
    salePrice: 100,
    wholesalePrice: 95,
    currentStock: 20,
    unit: 'Piece',
    baseUnit: 'Piece',
    originType: 'local',
    isActive: true,
    allowedStaffUids: ['staff_1'],
    ...overrides,
  };
}

describe('Sales & Staff search stabilization across post-sale stock updates', () => {
  beforeEach(() => {
    resetProductSearchPerfStats();
  });

  it('reconcileSearchableProducts skips search index rebuilds and reuses untouched items on stock updates', () => {
    const categories: Category[] = [
      { id: 'c_med', ownerUid: 'shop_1', name: 'Medicine', description: 'Pharmacy tablets and syrups' },
      { id: 'c_baby', ownerUid: 'shop_1', name: 'Baby Care', description: 'Diapers and baby wipes' },
    ];
    const productTemplates: ProductTemplate[] = [
      {
        id: 'tpl_1',
        ownerUid: 'shop_1',
        name: 'Panadol Extra Tablet',
        categoryId: 'c_med',
        categoryName: 'Medicine',
        brandId: 'b_gsk',
        brandName: 'GSK',
        variant: '20 Tabs',
        searchKeywords: ['paracetamol', 'fever'],
        defaultPurchaseUnit: 'Piece',
        defaultSaleUnit: 'Piece',
        baseUnit: 'Piece',
        suggestedPurchasePrice: 180,
        suggestedSalePrice: 220,
        isActive: true,
      },
    ];

    const products: Product[] = Array.from({ length: 2500 }, (_, i) =>
      i === 0
        ? makeProduct(0, { name: 'Panadol Extra Tablet', categoryId: 'c_med', categoryName: 'Medicine' })
        : i === 2499
          ? makeProduct(2499, { name: 'Archived Test Item', isActive: false })
          : makeProduct(i)
    );

    const state1 = reconcileSearchableProducts(
      products,
      { categories, productTemplates },
      null,
      { includeInactive: false }
    );
    expect(state1.items).toHaveLength(2499);
    expect(state1.items[0].variant).toBe('20 Tabs');
    expect(getProductSearchPerfStats().indexBuilds).toBe(2499);

    // Clone products array identically -> exact same reconcile state & items array reference
    const identicalClone = products.slice();
    const stateIdentical = reconcileSearchableProducts(
      identicalClone,
      { categories, productTemplates },
      state1,
      { includeInactive: false }
    );
    expect(stateIdentical).toBe(state1);
    expect(stateIdentical.items).toBe(state1.items);

    // Simulate post-sale stock update on 2 items (25->20, 25->0)
    resetProductSearchPerfStats();
    const postSaleProducts = products.map((p, idx) =>
      idx === 0
        ? { ...p, currentStock: 20 }
        : idx === 1
          ? { ...p, currentStock: 0 }
          : p
    );

    const stateAfterSale = reconcileSearchableProducts(
      postSaleProducts,
      { categories, productTemplates },
      state1,
      { includeInactive: false }
    );

    expect(getProductSearchPerfStats().indexBuilds).toBe(0);
    expect(stateAfterSale.items[0].currentStock).toBe(20);
    expect(stateAfterSale.items[1].currentStock).toBe(0);
    expect(stateAfterSale.items[0]._searchIdx).toBe(state1.items[0]._searchIdx);
    expect(stateAfterSale.items[1]._searchIdx).toBe(state1.items[1]._searchIdx);
    // All 2,497 untouched products preserve exact object reference
    for (let i = 2; i < stateAfterSale.items.length; i += 1) {
      expect(stateAfterSale.items[i]).toBe(state1.items[i]);
    }

    // Metadata change on 1 item rebuilds ONLY that 1 item
    resetProductSearchPerfStats();
    const editedProducts = postSaleProducts.map((p, idx) =>
      idx === 5 ? { ...p, name: 'Panadol Syrup 120ml', salePrice: 185 } : p
    );
    const stateAfterEdit = reconcileSearchableProducts(
      editedProducts,
      { categories, productTemplates },
      stateAfterSale,
      { includeInactive: false }
    );
    expect(getProductSearchPerfStats().indexBuilds).toBe(1);
    expect(stateAfterEdit.items[5].name).toBe('Panadol Syrup 120ml');
    expect(stateAfterEdit.items[5].salePrice).toBe(185);
    expect(stateAfterEdit.items[6]).toBe(stateAfterSale.items[6]);
  });

  it('reconcileSearchableStaffCatalog avoids index rebuilds after staff POS stock decrements', () => {
    const staffCatalog = Array.from({ length: 1500 }, (_, i) => makeStaffCatalogEntry(i));
    const s1 = reconcileSearchableStaffCatalog(staffCatalog, null, { includeInactive: false });
    expect(s1.items).toHaveLength(1500);
    expect(getProductSearchPerfStats().indexBuilds).toBe(1500);

    // Simulate offline/online sale decrementing 2 products
    resetProductSearchPerfStats();
    const updatedCatalog = staffCatalog.map((entry, idx) =>
      idx === 10
        ? { ...entry, currentStock: 14 }
        : idx === 11
          ? { ...entry, currentStock: 0 }
          : entry
    );
    const s2 = reconcileSearchableStaffCatalog(updatedCatalog, s1, { includeInactive: false });

    expect(getProductSearchPerfStats().indexBuilds).toBe(0);
    expect(s2.items[10].currentStock).toBe(14);
    expect(s2.items[11].currentStock).toBe(0);
    expect(s2.items[10]._searchIdx).toBe(s1.items[10]._searchIdx);
    expect(s2.items[11]._searchIdx).toBe(s1.items[11]._searchIdx);
    expect(s2.items[0]).toBe(s1.items[0]);
    expect(s2.items[1499]).toBe(s1.items[1499]);
  });

  it('searchProductsCatalog reuses compiled search indexes and candidate sets on stock updates while updating stock display and ranking', () => {
    const baseProducts: Product[] = [
      makeProduct(1, {
        name: 'Paracetamol Syrup 120ml',
        brandName: 'GSK',
        categoryName: 'Medicine',
        originType: 'imported',
        bottleSize: '120ml',
        currentStock: 10,
      }),
      makeProduct(2, {
        name: 'Paracetamol Extra',
        brandName: 'GSK',
        categoryName: 'Medicine',
        currentStock: 12,
      }),
      makeProduct(3, {
        name: 'Pampers Active Baby Diaper Jumbo',
        brandName: 'Pampers',
        categoryName: 'Baby Care',
        currentStock: 20,
      }),
      ...Array.from({ length: 4997 }, (_, idx) => makeProduct(idx + 10)),
    ];

    const state1 = reconcileSearchableProducts(baseProducts, undefined, null);

    // Warm queries exercising partial, mid-word, multi-keyword, brand, category, and size matching
    const beforeMidWord = searchProductsCatalog(state1.items, 'cetam');
    expect(beforeMidWord.map((r) => r.item.id)).toEqual(['prod_2', 'prod_1']);

    const beforeMulti = searchProductsCatalog(state1.items, 'pampers jumbo');
    expect(beforeMulti.map((r) => r.item.id)).toEqual(['prod_3']);

    const beforeBrandCat = searchProductsCatalog(state1.items, 'gsk imported 120ml');
    expect(beforeBrandCat.map((r) => r.item.id)).toEqual(['prod_1']);

    const beforeTie = searchProductsCatalog(state1.items, 'paracetamol');
    expect(beforeTie.map((r) => r.item.id)).toEqual(['prod_2', 'prod_1']);

    resetProductSearchPerfStats();

    // Post-sale stock update: prod_2 drops to 0 (Out of Stock), prod_1 drops 10 -> 7
    const t0 = performance.now();
    const afterProducts = baseProducts.map((p) => {
      if (p.id === 'prod_2') return { ...p, currentStock: 0 };
      if (p.id === 'prod_1') return { ...p, currentStock: 7 };
      return p;
    });
    const state2 = reconcileSearchableProducts(afterProducts, undefined, state1);
    const reconcileMs = Math.round((performance.now() - t0) * 100) / 100;

    const s0 = performance.now();
    const afterTie = searchProductsCatalog(state2.items, 'paracetamol');
    const searchReuseMs = Math.round((performance.now() - s0) * 100) / 100;

    const stats = getProductSearchPerfStats();
    console.info('[BENCH_SEARCH_STABILIZATION]', JSON.stringify({ catalogSize: state2.items.length, reconcileMs, searchReuseMs, ...stats }));

    // Zero index builds and zero full compiled-catalog rebuilds
    expect(stats.indexBuilds).toBe(0);
    expect(stats.compiledCatalogRebuilds).toBe(0);
    expect(stats.compiledIndexReuses).toBe(1);
    expect(stats.candidateCacheHits).toBe(1);

    // Fresh stock counts & in-stock product (prod_1) now ranks ahead of out-of-stock prod_2
    expect(afterTie.map((r) => r.item.id)).toEqual(['prod_1', 'prod_2']);
    expect(afterTie[0].item.currentStock).toBe(7);
    expect(afterTie[1].item.currentStock).toBe(0);

    // Mid-word, multi-keyword, and prefix narrowing remain exact
    const afterMidWord = searchProductsCatalog(state2.items, 'cetam');
    expect(afterMidWord.map((r) => r.item.id)).toEqual(['prod_1', 'prod_2']);

    const afterMulti = searchProductsCatalog(state2.items, 'pampers jumbo');
    expect(afterMulti.map((r) => r.item.id)).toEqual(['prod_3']);
    expect(afterMulti[0].item.currentStock).toBe(20);

    // Same-reference catalog still hits O(1) exact cache cleanly
    const cachedRepeat = searchProductsCatalog(state2.items, 'paracetamol');
    expect(cachedRepeat).toBe(afterTie);
  });

  it('still handles callers passing freshly mapped SearchableProductItem arrays with updated stock and preserved _searchIdx', () => {
    const initial = mapProductsToSearchable([
      makeProduct(1, { name: 'Alpha Milk', currentStock: 10 }),
      makeProduct(2, { name: 'Alpha Drops', currentStock: 10 }),
    ]);

    expect(searchProductsCatalog(initial, 'alpha').map((r) => r.item.currentStock)).toEqual([10, 10]);

    resetProductSearchPerfStats();
    const updated = initial.map((item) =>
      item.id === 'prod_2' ? { ...item, currentStock: 0 } : item
    );

    const nextResults = searchProductsCatalog(updated, 'alpha');
    expect(nextResults.map((r) => ({ id: r.item.id, stock: r.item.currentStock }))).toEqual([
      { id: 'prod_1', stock: 10 },
      { id: 'prod_2', stock: 0 },
    ]);
    expect(getProductSearchPerfStats().indexBuilds).toBe(0);
    expect(getProductSearchPerfStats().compiledIndexReuses).toBe(1);
  });
});
