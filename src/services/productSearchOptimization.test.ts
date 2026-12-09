import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Category, Product, ProductTemplate } from '../types/shop';

vi.mock('../lib/firebase', () => ({
  db: {},
}));

import {
  getProductSearchPerfStats,
  mapProductsToSearchable,
  reconcileSearchableProducts,
  resetProductSearchPerfStats,
  searchProductsCatalog,
  type SearchableProductItem,
} from './productSearchService';

function makeProduct(index: number, overrides: Partial<Product> = {}): Product {
  const brandPool = ['GSK', 'Pampers', 'Nestle', 'Shield', 'Tapal'];
  const catPool = [
    { id: 'c_med', name: 'Medicine' },
    { id: 'c_baby', name: 'Baby Care' },
    { id: 'c_bev', name: 'Beverages' },
  ];
  const cat = catPool[index % catPool.length];
  const brandName = brandPool[index % brandPool.length];
  return {
    id: `prod_${index}`,
    ownerUid: 'shop_1',
    name: `CareMart Product ${String(index).padStart(5, '0')}`,
    brandId: `b_${brandName.toLowerCase()}`,
    brandName,
    categoryId: cat.id,
    categoryName: cat.name,
    purchasePrice: 80,
    salePrice: 100,
    wholesalePrice: 95,
    currentStock: index % 7 === 0 ? 0 : 25,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Default Supplier',
    expiryDate: '',
    profitMarginPct: 25,
    originType: index % 2 === 0 ? 'local' : 'imported',
    bottleSize: index % 4 === 0 ? '500ml' : '',
    storageLocation: `Rack ${index % 20}`,
    isActive: true,
    ...overrides,
  };
}

function buildScenarioCatalog(size: number): {
  products: Product[];
  categories: Category[];
  productTemplates: ProductTemplate[];
} {
  const categories: Category[] = [
    {
      id: 'c_med',
      ownerUid: 'shop_1',
      name: 'Medicine',
      description: 'Painkillers fever antibiotics pharmacy tablets and syrups',
    },
    {
      id: 'c_baby',
      ownerUid: 'shop_1',
      name: 'Baby Care',
      description: 'Infant diapers wet wipes lotion and nursery skincare',
    },
    {
      id: 'c_bev',
      ownerUid: 'shop_1',
      name: 'Beverages',
      description: 'Refreshments juices mineral water and hydration',
    },
  ];

  const productTemplates: ProductTemplate[] = [
    {
      id: 'tpl_panadol',
      ownerUid: 'shop_1',
      name: 'Panadol Extra',
      categoryId: 'c_med',
      categoryName: 'Medicine',
      brandId: 'b_gsk',
      brandName: 'GSK',
      variant: '20 Tabs Blister',
      searchKeywords: ['paracetamol', 'headache', 'analgesic'],
      baseUnit: 'Piece',
      isActive: true,
    },
    {
      id: 'tpl_calpol',
      ownerUid: 'shop_1',
      name: 'Calpol Pediatric Syrup',
      categoryId: 'c_med',
      categoryName: 'Medicine',
      brandId: 'b_gsk',
      brandName: 'GSK',
      variant: '60ml Sugar Free',
      searchKeywords: ['pediatric', 'acetaminophen', 'antipyretic'],
      baseUnit: 'Piece',
      isActive: true,
    },
  ];

  const products: Product[] = Array.from({ length: size }, (_, i) => {
    if (i === size - 10) {
      return makeProduct(i, {
        name: 'Panadol Extra',
        brandId: 'b_gsk',
        brandName: 'GSK',
        categoryId: 'c_med',
        categoryName: 'Medicine',
        originType: 'imported',
        bottleSize: '',
        storageLocation: 'Rack A1',
        currentStock: 30,
      });
    }
    if (i === size - 20) {
      return makeProduct(i, {
        name: 'Calpol Pediatric Syrup',
        brandId: 'b_gsk',
        brandName: 'GSK',
        categoryId: 'c_med',
        categoryName: 'Medicine',
        originType: 'local',
        bottleSize: '60ml',
        storageLocation: 'Rack A2',
        currentStock: 12,
      });
    }
    if (i === size - 30) {
      return makeProduct(i, {
        name: 'Discontinued Panadol Drops',
        brandId: 'b_gsk',
        brandName: 'GSK',
        categoryId: 'c_med',
        categoryName: 'Medicine',
        isActive: false,
        currentStock: 50,
      });
    }
    return makeProduct(i, {
      isActive: i % 50 !== 0,
    });
  });

  return { products, categories, productTemplates };
}

describe('Sales Quick Add product search completeness, correctness, and scale benchmarks', () => {
  beforeEach(() => {
    resetProductSearchPerfStats();
  });

  it('indexes variant, template searchKeywords, and categoryDescription for matching and multi-keyword queries', () => {
    const categories: Category[] = [
      {
        id: 'c_med',
        ownerUid: 'shop_1',
        name: 'Medicine',
        description: 'Painkillers antipyretic pharmacy remedies',
      },
      {
        id: 'c_baby',
        ownerUid: 'shop_1',
        name: 'Baby Care',
        description: 'Gentle diapers and soothing lotions',
      },
    ];
    const productTemplates: ProductTemplate[] = [
      {
        id: 'tpl_1',
        ownerUid: 'shop_1',
        name: 'Panadol Extra',
        categoryId: 'c_med',
        categoryName: 'Medicine',
        brandId: 'b_gsk',
        brandName: 'GSK',
        variant: '20 Tabs Blister',
        searchKeywords: ['paracetamol', 'headache', 'migraine'],
        baseUnit: 'Piece',
        isActive: true,
      },
    ];
    const products: Product[] = [
      makeProduct(1, {
        name: 'Panadol Extra',
        brandId: 'b_gsk',
        brandName: 'GSK',
        categoryId: 'c_med',
        categoryName: 'Medicine',
        currentStock: 20,
      }),
      makeProduct(2, {
        name: 'Baby Soft Wipes',
        brandId: 'b_pampers',
        brandName: 'Pampers',
        categoryId: 'c_baby',
        categoryName: 'Baby Care',
        currentStock: 15,
      }),
    ];

    const searchable = mapProductsToSearchable(products, { categories, productTemplates });

    // Variant search (full, partial, case-insensitive)
    expect(searchProductsCatalog(searchable, 'blister').map((r) => r.item.id)).toEqual(['prod_1']);
    expect(searchProductsCatalog(searchable, '20 TABS').map((r) => r.item.id)).toEqual(['prod_1']);

    // Template searchKeywords (exact & mid-word partial)
    expect(searchProductsCatalog(searchable, 'migraine').map((r) => r.item.id)).toEqual(['prod_1']);
    expect(searchProductsCatalog(searchable, 'cetam').map((r) => r.item.id)).toEqual(['prod_1']);

    // Category description search
    expect(searchProductsCatalog(searchable, 'remedies').map((r) => r.item.id)).toEqual(['prod_1']);
    expect(searchProductsCatalog(searchable, 'soothing').map((r) => r.item.id)).toEqual(['prod_2']);

    // Unordered multi-keyword matching across name + variant + searchKeywords + categoryDescription
    expect(searchProductsCatalog(searchable, 'migraine blister panadol').map((r) => r.item.id)).toEqual([
      'prod_1',
    ]);
    expect(searchProductsCatalog(searchable, 'soothing wipes pampers').map((r) => r.item.id)).toEqual([
      'prod_2',
    ]);

    // Token-superset narrowing when extending or prepending keywords to a recent query
    expect(searchProductsCatalog(searchable, 'blister').map((r) => r.item.id)).toEqual(['prod_1']);
    expect(searchProductsCatalog(searchable, 'panadol blister').map((r) => r.item.id)).toEqual([
      'prod_1',
    ]);
    expect(searchProductsCatalog(searchable, 'blister migraine').map((r) => r.item.id)).toEqual([
      'prod_1',
    ]);
  });

  it('handles missing, null, empty, and malformed optional fields without runtime errors or false cross-field matches', () => {
    const malformedProducts = [
      {
        ...makeProduct(1, {
          name: 'Alpha  Syrup',
          brandName: null as unknown as string,
          categoryName: undefined as unknown as string,
          bottleSize: null as unknown as string,
          storageLocation: undefined as unknown as string,
          originType: '' as Product['originType'],
        }),
      },
      makeProduct(2, {
        name: 'Pan',
        brandName: 'Adol',
        categoryName: 'Medicine',
      }),
    ];
    const malformedCategories: Category[] = [
      {
        id: 'c_bad',
        ownerUid: 'shop_1',
        name: null as unknown as string,
        description: null as unknown as string,
      },
    ];
    const malformedTemplates: ProductTemplate[] = [
      {
        id: 'tpl_bad',
        ownerUid: 'shop_1',
        name: 'Alpha  Syrup',
        categoryId: '',
        categoryName: '',
        brandId: '',
        brandName: '',
        variant: null as unknown as string,
        searchKeywords: [null, undefined, 42, '   ', 'cough', 'COUGH'] as unknown as string[],
        baseUnit: 'Piece',
        isActive: true,
      },
    ];

    const mapped = mapProductsToSearchable(malformedProducts, {
      categories: malformedCategories,
      productTemplates: malformedTemplates,
    });

    expect(searchProductsCatalog(mapped, 'cough').map((r) => r.item.id)).toEqual(['prod_1']);
    expect(searchProductsCatalog(mapped, 'alpha syrup').map((r) => r.item.id)).toEqual(['prod_1']);

    // Direct SearchableProductItem without _searchIdx still indexes variant/keywords/categoryDescription safely
    const rawItems: SearchableProductItem[] = [
      {
        id: 'raw_1',
        name: 'Raw Item',
        brandName: 'BrandX',
        categoryName: 'CatY',
        variant: '50ml Dropper',
        searchKeywords: [null as unknown as string, 'pediatric', ''],
        categoryDescription: 'Ear and eye drops',
        salePrice: 100,
        currentStock: 5,
        unit: 'Piece',
        baseUnit: 'Piece',
        isActive: true,
      },
    ];
    expect(searchProductsCatalog(rawItems, 'dropper').map((r) => r.item.id)).toEqual(['raw_1']);
    expect(searchProductsCatalog(rawItems, 'pediatric').map((r) => r.item.id)).toEqual(['raw_1']);
    expect(searchProductsCatalog(rawItems, 'eye').map((r) => r.item.id)).toEqual(['raw_1']);

    // Must not falsely join adjacent fields ('Pan' + 'Adol' -> 'panadol')
    expect(searchProductsCatalog(mapped, 'panadol')).toEqual([]);
  });

  it('preserves exact relevance, in-stock priority, and Intl.Collator tie-breaking across large tied result sets', () => {
    const collator = new Intl.Collator();
    const items: SearchableProductItem[] = [];
    for (let i = 0; i < 200; i += 1) {
      const idx = 200 - i;
      items.push({
        id: `tie_${i}`,
        name: i % 10 === 0 ? `Special Care ${idx}` : `care item ${String(idx).padStart(3, '0')}`,
        brandName: i % 2 === 0 ? 'GSK' : 'Pampers',
        categoryName: 'Medicine',
        variant: 'Standard Pack',
        salePrice: 100,
        currentStock: i % 5 === 0 ? 0 : (i % 12) + 1,
        unit: 'Piece',
        baseUnit: 'Piece',
        isActive: true,
      });
    }

    const actual = searchProductsCatalog(items, 'medicine');
    expect(actual).toHaveLength(200);

    const expected = [...actual].sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aStock = a.item.currentStock > 0 ? 1 : 0;
      const bStock = b.item.currentStock > 0 ? 1 : 0;
      if (bStock !== aStock) return bStock - aStock;
      return collator.compare(a.item.name, b.item.name);
    });

    expect(actual.map((r) => r.item.id)).toEqual(expected.map((r) => r.item.id));
  });

  it('invalidates cached indexes on metadata, category description, template keyword edits, and deletions/deactivations', () => {
    const base = buildScenarioCatalog(250);
    const s1 = reconcileSearchableProducts(
      base.products,
      { categories: base.categories, productTemplates: base.productTemplates },
      null,
      { includeInactive: false }
    );

    expect(searchProductsCatalog(s1.items, 'blister').map((r) => r.item.name)).toEqual(['Panadol Extra']);
    expect(searchProductsCatalog(s1.items, 'painkillers').length).toBeGreaterThan(10);

    // 1. Metadata edit on Panadol Extra -> rename
    const editedProducts = base.products.map((p) =>
      p.name === 'Panadol Extra' ? { ...p, name: 'Panadol CF' } : p
    );
    const s2 = reconcileSearchableProducts(
      editedProducts,
      { categories: base.categories, productTemplates: base.productTemplates },
      s1,
      { includeInactive: false }
    );
    expect(searchProductsCatalog(s2.items, 'Panadol Extra')).toHaveLength(0);
    expect(searchProductsCatalog(s2.items, 'Panadol CF').map((r) => r.item.name)).toEqual(['Panadol CF']);

    // 2. Category description edit updates search matches cleanly
    const updatedCategories = base.categories.map((c) =>
      c.id === 'c_bev' ? { ...c, description: 'Electrolyte drinks and isotonic' } : c
    );
    const s3 = reconcileSearchableProducts(
      editedProducts,
      { categories: updatedCategories, productTemplates: base.productTemplates },
      s2,
      { includeInactive: false }
    );
    expect(searchProductsCatalog(s3.items, 'isotonic').length).toBeGreaterThan(50);

    // 3. Template keyword edit updates search matches cleanly
    const updatedTemplates = base.productTemplates.map((t) =>
      t.id === 'tpl_calpol' ? { ...t, searchKeywords: ['infant', 'feverdrop'] } : t
    );
    const s4 = reconcileSearchableProducts(
      editedProducts,
      { categories: updatedCategories, productTemplates: updatedTemplates },
      s3,
      { includeInactive: false }
    );
    expect(searchProductsCatalog(s4.items, 'acetaminophen')).toHaveLength(0);
    expect(searchProductsCatalog(s4.items, 'feverdrop').map((r) => r.item.name)).toEqual([
      'Calpol Pediatric Syrup',
    ]);

    // 4. Deleting or marking a product inactive removes it from search immediately
    const deactivatedProducts = editedProducts.filter((p) => p.name !== 'Panadol CF').map((p) =>
      p.name === 'Calpol Pediatric Syrup' ? { ...p, isActive: false } : p
    );
    const s5 = reconcileSearchableProducts(
      deactivatedProducts,
      { categories: updatedCategories, productTemplates: updatedTemplates },
      s4,
      { includeInactive: false }
    );
    expect(searchProductsCatalog(s5.items, 'Panadol CF')).toHaveLength(0);
    expect(searchProductsCatalog(s5.items, 'Calpol')).toHaveLength(0);
    expect(searchProductsCatalog(s5.items, 'feverdrop')).toHaveLength(0);
  });

  it('benchmarks 1,000, 5,000, and 10,000 synthetic catalogs across all query, typing, and update scenarios', () => {
    const report: Array<Record<string, unknown>> = [];

    for (const size of [1000, 5000, 10000]) {
      const { products, categories, productTemplates } = buildScenarioCatalog(size);
      resetProductSearchPerfStats();

      const tBuild0 = performance.now();
      const state1 = reconcileSearchableProducts(
        products,
        { categories, productTemplates },
        null,
        { includeInactive: false }
      );
      const reconcileColdMs = Number((performance.now() - tBuild0).toFixed(3));
      const coldStats = getProductSearchPerfStats();

      const timeQuery = (q: string) => {
        const t0 = performance.now();
        const res = searchProductsCatalog(state1.items, q);
        return {
          ms: Number((performance.now() - t0).toFixed(3)),
          count: res.length,
          res,
        };
      };

      const exact = timeQuery('Panadol Extra');
      const midWord = timeQuery('acetam');
      const brand = timeQuery('GSK');
      const category = timeQuery('Medicine');
      const variant = timeQuery('20 Tabs Blister');
      const keyword = timeQuery('analgesic');
      const catDesc = timeQuery('painkillers');
      const multi = timeQuery('rack imported medicine');
      const broad = timeQuery('CareMart');
      const repeatBroad = timeQuery('CareMart');

      // Prefix typing sequence
      const p1 = timeQuery('p');
      const p2 = timeQuery('pa');
      const p3 = timeQuery('pan');
      const p4 = timeQuery('pana');

      expect(exact.res[0]?.item.name).toBe('Panadol Extra');
      expect(midWord.res[0]?.item.name).toBe('Calpol Pediatric Syrup');
      expect(variant.res[0]?.item.name).toBe('Panadol Extra');
      expect(keyword.res[0]?.item.name).toBe('Panadol Extra');
      expect(catDesc.count).toBeGreaterThan(0);
      expect(multi.count).toBeGreaterThan(0);
      expect(broad.count).toBeGreaterThan(size * 0.9);
      expect(repeatBroad.res).toBe(broad.res);
      expect(p4.res.some((r) => r.item.name === 'Panadol Extra')).toBe(true);
      expect(p4.res.some((r) => r.item.isActive === false)).toBe(false);

      // Stock-only update test (must reuse compiled index without rebuilding text index)
      resetProductSearchPerfStats();
      const tStock0 = performance.now();
      const stockProducts = products.map((p, idx) =>
        idx === size - 10 ? { ...p, currentStock: 0 } : idx === 1 ? { ...p, currentStock: 99 } : p
      );
      const stateAfterStock = reconcileSearchableProducts(
        stockProducts,
        { categories, productTemplates },
        state1,
        { includeInactive: false }
      );
      const stockReconcileMs = Number((performance.now() - tStock0).toFixed(3));

      const tStockSearch0 = performance.now();
      const afterStockPanadol = searchProductsCatalog(stateAfterStock.items, 'Panadol Extra');
      const stockSearchMs = Number((performance.now() - tStockSearch0).toFixed(3));
      const stockStats = getProductSearchPerfStats();

      expect(stockStats.indexBuilds).toBe(0);
      expect(stockStats.compiledCatalogRebuilds).toBe(0);
      expect(stockStats.compiledIndexReuses).toBe(1);
      expect(afterStockPanadol[0]?.item.currentStock).toBe(0);

      // Single-item metadata edit rebuilds only that 1 item
      resetProductSearchPerfStats();
      const editedProducts = stockProducts.map((p, idx) =>
        idx === 1 ? { ...p, name: 'Edited CareMart Bottle' } : p
      );
      const stateAfterEdit = reconcileSearchableProducts(
        editedProducts,
        { categories, productTemplates },
        stateAfterStock,
        { includeInactive: false }
      );
      expect(getProductSearchPerfStats().indexBuilds).toBe(1);
      expect(searchProductsCatalog(stateAfterEdit.items, 'Edited CareMart Bottle')).toHaveLength(1);

      report.push({
        size,
        reconcileColdMs,
        coldIndexBuilds: coldStats.indexBuilds,
        exactMs: exact.ms,
        midWordMs: midWord.ms,
        brandMs: brand.ms,
        brandMatches: brand.count,
        categoryMs: category.ms,
        variantMs: variant.ms,
        keywordMs: keyword.ms,
        catDescMs: catDesc.ms,
        multiMs: multi.ms,
        broadMs: broad.ms,
        broadMatches: broad.count,
        repeatBroadMs: repeatBroad.ms,
        prefixMs: [p1.ms, p2.ms, p3.ms, p4.ms],
        stockReconcileMs,
        stockSearchMs,
      });
    }

    console.log('[BENCH_QUICK_ADD_SEARCH]', JSON.stringify(report));
    expect(report).toHaveLength(3);
  });
});
