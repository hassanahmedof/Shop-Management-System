// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Brand, Category, Product, ProductTemplate } from '../types/shop';
import { DEFAULT_PRODUCT_BRANDS } from '../utils/brands';
import { DEFAULT_PRODUCT_CATEGORIES } from '../utils/packaging';
import { normalizeTemplateKey } from '../utils/productTemplateHelpers';
import { DEFAULT_PRODUCT_TEMPLATES } from '../utils/productTemplates';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  batchCommitCount: 0,
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'shop_legacy_1' } },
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

  const getDoc = async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path));

  const getDocs = async (q: {
    __type: string;
    path: string;
    constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
  }) => {
    const prefix = `${q.path}/`;
    const matched: Array<{ id: string; data: () => Record<string, unknown>; ref: { path: string } }> = [];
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
        }
      }
      if (!ok) continue;

      matched.push({
        id: remainder,
        ref: { path: docPath },
        data: () => structuredClone(raw),
      });
      if (maxCount !== null && matched.length >= maxCount) break;
    }

    return {
      empty: matched.length === 0,
      docs: matched,
    };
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
        state.batchCommitCount += 1;
        for (const op of ops) op();
      },
    };
  };

  return {
    collection,
    doc,
    where,
    limit,
    query,
    getDoc,
    getDocs,
    runTransaction: vi.fn(),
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

import {
  ensureDefaultBrands,
  ensureDefaultCategories,
  ensureDefaultProductTemplates,
  runDefaultBrandsSync,
  runDefaultProductTemplatesSync,
  runLiveCatalogAuditAndSync,
} from './shopService';

const UID = 'shop_legacy_1';

const NEW_CATEGORY_IDS = [
  'cat_tea_coffee',
  'cat_dairy_milk',
  'cat_cooking_oil_ghee',
  'cat_spices_condiments',
  'cat_grocery_staples',
  'cat_frozen_foods',
  'cat_batteries',
] as const;

const NEW_CATEGORY_SET = new Set<string>(NEW_CATEGORY_IDS);

function buildLegacyShopFixture() {
  // Pre-reorg shop had 16 categories (missing the 7 newly added categories)
  const legacyCategories: Category[] = DEFAULT_PRODUCT_CATEGORIES.filter(
    (c) => !NEW_CATEGORY_SET.has(c.id)
  ).map((c) => {
    const docData: Category = {
      id: c.id,
      ownerUid: UID,
      name: c.name,
      description: c.description,
    };
    state.docs.set(`shops/${UID}/categories/${c.id}`, { ...docData });
    return docData;
  });

  // Pre-reorg brands: missing brand_nofea; reorganized brands still tagged with 'cat_other'
  // (or 'cat_water_juices' for Dayfresh/Prema); plus user custom category on Tapal + custom brand
  const catNameById = new Map(DEFAULT_PRODUCT_CATEGORIES.map((c) => [c.id, c.name]));
  const legacyBrands: Brand[] = [];
  const NEW_DEFAULT_BRAND_IDS = new Set([
    'brand_nofea',
    'brand_comfrey',
    'brand_trust',
    'brand_bliss',
    'brand_eunaturals',
    'brand_bigpaki',
  ]);
  for (const def of DEFAULT_PRODUCT_BRANDS) {
    if (NEW_DEFAULT_BRAND_IDS.has(def.id)) continue;
    const mappedCats = def.categoryIds.map((cid) => {
      if (NEW_CATEGORY_SET.has(cid)) return 'cat_other';
      return cid;
    });
    const uniqueCats = Array.from(new Set(mappedCats));
    if (def.id === 'brand_dayfresh' || def.id === 'brand_prema') {
      uniqueCats.splice(0, uniqueCats.length, 'cat_water_juices');
    }
    if (def.id === 'brand_pakola') {
      const filtered = uniqueCats.filter((c) => c !== 'cat_dairy_milk');
      uniqueCats.splice(0, uniqueCats.length, ...filtered);
    }
    if (def.id === 'brand_tapal') {
      uniqueCats.push('custom_cat_beverages');
    }
    const brandDoc: Brand = {
      id: def.id,
      ownerUid: UID,
      name: def.name,
      categoryIds: uniqueCats,
      isActive: true,
    };
    state.docs.set(`shops/${UID}/brands/${def.id}`, { ...brandDoc });
    legacyBrands.push(brandDoc);
  }

  const customBrand: Brand = {
    id: 'custom_brand_karachi_bakery',
    ownerUid: UID,
    name: 'Karachi Bakery',
    categoryIds: ['cat_snacks'],
    isActive: true,
  };
  state.docs.set(`shops/${UID}/brands/${customBrand.id}`, { ...customBrand });
  legacyBrands.push(customBrand);

  // Pre-reorg legacy templates: simulate unexpanded shop before Nofea & 21-brand expansion
  const NEW_BRAND_ONLY_IDS = new Set([
    'brand_nofea',
    'brand_comfrey',
    'brand_trust',
    'brand_bliss',
    'brand_eunaturals',
    'brand_bigpaki',
  ]);
  const legacyTemplates: ProductTemplate[] = [];
  for (const def of DEFAULT_PRODUCT_TEMPLATES) {
    if (NEW_BRAND_ONLY_IDS.has(def.brandId)) continue;
    let legacyCatId = NEW_CATEGORY_SET.has(def.categoryId) ? 'cat_other' : def.categoryId;
    let legacyCatName =
      NEW_CATEGORY_SET.has(def.categoryId)
        ? 'Other Products'
        : catNameById.get(def.categoryId) || 'Other Products';

    if (def.brandId === 'brand_dayfresh' || def.brandId === 'brand_prema') {
      legacyCatId = 'cat_water_juices';
      legacyCatName = 'Bottled Water & Juices';
    }
    if (def.id === 'tpl_pakola_milk_235ml') {
      legacyCatId = 'cat_water_juices';
      legacyCatName = 'Bottled Water & Juices';
    }

    const brandDef = DEFAULT_PRODUCT_BRANDS.find((b) => b.id === def.brandId);
    let tplDoc: ProductTemplate = {
      ...def,
      ownerUid: UID,
      categoryId: legacyCatId,
      categoryName: legacyCatName,
      brandId: def.brandId,
      brandName: brandDef?.name || 'Generic',
      isActive: true,
      isCustom: false,
    };

    // Simulate a user-edited default template (edited via Catalog Manager, so isCustom: true)
    if (def.id === 'tpl_tapal_danedar_900g') {
      tplDoc = {
        ...tplDoc,
        categoryId: 'cat_snacks',
        categoryName: 'Snacks & Biscuits',
        suggestedSalePrice: 1750,
        suggestedPurchasePrice: 1580,
        isCustom: true,
      };
    }

    // Simulate a non-custom default template where user toggled status off & tuned price
    if (def.id === 'tpl_lipton_yellow_450g') {
      tplDoc = {
        ...tplDoc,
        isActive: false,
        suggestedSalePrice: 890,
        isCustom: false,
      };
    }

    // Simulate legacy incomplete Bona Papa small template prior to verified 50-pc confirmation
    if (def.id === 'tpl_bonapapa_small') {
      tplDoc = {
        ...tplDoc,
        name: 'Bona Papa Super Soft Small Diapers',
        variant: 'Small · 3-6 kg (Confirm Pack Count)',
        packagingUnits: [
          {
            unitName: 'Packet',
            containsQty: 45,
            parentUnitName: 'Piece',
            conversionQty: 45,
            allowPurchase: true,
            allowSale: true,
            isDefaultPurchase: true,
            isDefaultSale: false,
            needsConfirmation: true,
          },
        ],
        hasUnconfirmedPackaging: true,
        isCustom: false,
      };
    }

    state.docs.set(`shops/${UID}/productTemplates/${tplDoc.id}`, { ...tplDoc });
    legacyTemplates.push(tplDoc);
  }

  // Add a user-created custom template in 'cat_other'
  const customTpl: ProductTemplate = {
    id: 'custom_tpl_shop_special',
    ownerUid: UID,
    name: 'House Special Gift Hamper',
    categoryId: 'cat_other',
    categoryName: 'Other Products',
    brandId: 'custom_brand_karachi_bakery',
    brandName: 'Karachi Bakery',
    variant: 'Large Box',
    baseUnit: 'Box',
    suggestedPurchasePrice: 1200,
    suggestedSalePrice: 1650,
    isActive: true,
    isCustom: true,
  };
  state.docs.set(`shops/${UID}/productTemplates/${customTpl.id}`, { ...customTpl });
  legacyTemplates.push(customTpl);

  // Existing store products & sales that MUST remain untouched
  const existingProduct: Product = {
    id: 'prod_store_1',
    ownerUid: UID,
    name: 'Tapal Danedar 900g',
    categoryId: 'cat_other',
    categoryName: 'Other Products',
    brandId: 'brand_tapal',
    brandName: 'Tapal',
    purchasePrice: 1450,
    salePrice: 1650,
    wholesalePrice: 1580,
    currentStock: 24,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Main Distributor',
    expiryDate: '',
    profitMarginPct: 12.12,
    isActive: true,
  };
  state.docs.set(`shops/${UID}/products/${existingProduct.id}`, { ...existingProduct });
  state.docs.set(`shops/${UID}/sales/sale_1`, {
    ownerUid: UID,
    saleNumber: 'SL-1001',
    totalAmount: 1650,
    status: 'completed',
  });

  // Set legacy localStorage completion flags that previously blocked migration
  window.localStorage.setItem(`cm_templates_v4_seeded_${UID}`, '1');
  window.localStorage.setItem(`cm_brands_v5_seeded_${UID}`, '1');

  return { legacyCategories, legacyBrands, legacyTemplates, existingProduct };
}

function readCollection<T>(subcollection: string): Array<T & { id: string }> {
  const prefix = `shops/${UID}/${subcollection}/`;
  const list: Array<T & { id: string }> = [];
  for (const [docPath, raw] of state.docs.entries()) {
    if (!docPath.startsWith(prefix)) continue;
    const id = docPath.slice(prefix.length);
    if (id.includes('/')) continue;
    list.push({ id, ...(structuredClone(raw) as Omit<T, 'id'>) } as T & { id: string });
  }
  return list;
}

describe('Firebase catalog template & brand migration across newly added categories', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.batchCommitCount = 0;
    window.localStorage.clear();
  });

  it('migrates legacy Firebase templates & brands to all 7 new categories, seeds Nofea, preserves custom/user-edited data, leaves products & sales untouched, and is idempotent', async () => {
    const { legacyCategories, legacyBrands, legacyTemplates, existingProduct } =
      buildLegacyShopFixture();

    expect(DEFAULT_PRODUCT_TEMPLATES.length).toBeGreaterThan(800);
    expect(legacyTemplates.length).toBeLessThan(DEFAULT_PRODUCT_TEMPLATES.length);

    // Run exact owner backfill sequence from ShopDataContext
    const syncedCats = await ensureDefaultCategories(UID, legacyCategories, [existingProduct]);
    const syncedBrands = await ensureDefaultBrands(UID, legacyBrands, syncedCats);
    await ensureDefaultProductTemplates(UID, legacyTemplates, syncedCats, syncedBrands);

    // 1. Categories: all 7 new categories added cleanly with no duplicates
    const finalCats = readCollection<Category>('categories');
    expect(finalCats).toHaveLength(DEFAULT_PRODUCT_CATEGORIES.length);
    for (const newCatId of NEW_CATEGORY_IDS) {
      expect(finalCats.some((c) => c.id === newCatId)).toBe(true);
    }

    // 2. Brands: brand_nofea added, legacy cat_other removed from reorganized brands,
    //    Dayfresh/Prema moved to cat_dairy_milk, and user custom category preserved
    const finalBrands = readCollection<Brand>('brands');
    expect(finalBrands).toHaveLength(DEFAULT_PRODUCT_BRANDS.length + 1);
    const brandMap = new Map(finalBrands.map((b) => [b.id, b]));
    expect(brandMap.get('brand_nofea')?.categoryIds).toEqual(['cat_hygiene']);
    expect(brandMap.get('brand_tapal')?.categoryIds).toContain('cat_tea_coffee');
    expect(brandMap.get('brand_tapal')?.categoryIds).toContain('custom_cat_beverages');
    expect(brandMap.get('brand_tapal')?.categoryIds).not.toContain('cat_other');
    expect(brandMap.get('brand_dayfresh')?.categoryIds).toEqual(['cat_dairy_milk']);
    expect(brandMap.get('brand_prema')?.categoryIds).toEqual(['cat_dairy_milk']);
    expect(brandMap.get('custom_brand_karachi_bakery')?.name).toBe('Karachi Bakery');

    // 3. Templates: 668 default templates + 1 custom = 669, zero duplicates
    const finalTemplates = readCollection<ProductTemplate>('productTemplates');
    expect(finalTemplates).toHaveLength(DEFAULT_PRODUCT_TEMPLATES.length + 1);
    const tplIds = new Set(finalTemplates.map((t) => t.id));
    expect(tplIds.size).toBe(finalTemplates.length);
    const defaultOnlyKeys = new Set(
      finalTemplates
        .filter((t) => t.id !== 'custom_tpl_shop_special')
        .map((t) => normalizeTemplateKey(t.categoryId, t.brandId, t.name, t.variant))
    );
    expect(defaultOnlyKeys.size).toBe(DEFAULT_PRODUCT_TEMPLATES.length);

    // 4. Every newly added category has its migrated templates populated
    const expectedCountsByNewCat = new Map<string, number>();
    for (const def of DEFAULT_PRODUCT_TEMPLATES) {
      if (!NEW_CATEGORY_SET.has(def.categoryId)) continue;
      if (def.id === 'tpl_tapal_danedar_900g') continue; // user customized categoryId
      expectedCountsByNewCat.set(
        def.categoryId,
        (expectedCountsByNewCat.get(def.categoryId) || 0) + 1
      );
    }
    for (const newCatId of NEW_CATEGORY_IDS) {
      const catTemplates = finalTemplates.filter((t) => t.categoryId === newCatId);
      expect(catTemplates.length).toBeGreaterThan(0);
      expect(catTemplates.length).toBe(expectedCountsByNewCat.get(newCatId));
    }

    // Check Nofea templates seeded under Hygiene & Sanitary
    const nofeaTemplates = finalTemplates.filter((t) => t.brandId === 'brand_nofea');
    expect(nofeaTemplates).toHaveLength(5);
    expect(nofeaTemplates.every((t) => t.categoryId === 'cat_hygiene')).toBe(true);

    // 5. Custom template & user-edited data preserved untouched
    const tplMap = new Map(finalTemplates.map((t) => [t.id, t]));
    const customSaved = tplMap.get('custom_tpl_shop_special')!;
    expect(customSaved.categoryId).toBe('cat_other');
    expect(customSaved.categoryName).toBe('Other Products');
    expect(customSaved.suggestedSalePrice).toBe(1650);
    expect(customSaved.isCustom).toBe(true);

    const userEditedDefault = tplMap.get('tpl_tapal_danedar_900g')!;
    expect(userEditedDefault.categoryId).toBe('cat_snacks');
    expect(userEditedDefault.categoryName).toBe('Snacks & Biscuits');
    expect(userEditedDefault.suggestedSalePrice).toBe(1750);
    expect(userEditedDefault.suggestedPurchasePrice).toBe(1580);
    expect(userEditedDefault.isCustom).toBe(true);

    // Legacy incomplete Bona Papa small template upgraded in-place to confirmed 50-pc pack
    const bonapapaSmall = tplMap.get('tpl_bonapapa_small')!;
    expect(bonapapaSmall.name).toBe('Bona Papa Super Soft Small Diapers (50 Pcs)');
    expect(bonapapaSmall.hasUnconfirmedPackaging).toBe(false);
    expect(bonapapaSmall.packagingUnits?.[0]?.containsQty).toBe(50);
    expect(bonapapaSmall.packagingUnits?.[0]?.needsConfirmation).toBe(false);

    // Pakola Flavoured Milk migrated cleanly to Dairy & Milk
    const pakolaMilk = tplMap.get('tpl_pakola_milk_235ml')!;
    expect(pakolaMilk.categoryId).toBe('cat_dairy_milk');
    expect(pakolaMilk.categoryName).toBe('Dairy & Milk');

    // Non-custom default template migrated category while preserving user's isActive & price
    const lipton = tplMap.get('tpl_lipton_yellow_450g')!;
    expect(lipton.categoryId).toBe('cat_tea_coffee');
    expect(lipton.categoryName).toBe('Tea, Coffee & Whiteners');
    expect(lipton.isActive).toBe(false);
    expect(lipton.suggestedSalePrice).toBe(890);

    // 6. Product records, stock, prices, and sales data are completely unchanged
    const finalProduct = state.docs.get(`shops/${UID}/products/prod_store_1`)!;
    expect(finalProduct.categoryId).toBe('cat_other');
    expect(finalProduct.currentStock).toBe(24);
    expect(finalProduct.purchasePrice).toBe(1450);
    expect(finalProduct.salePrice).toBe(1650);
    expect(state.docs.get(`shops/${UID}/sales/sale_1`)?.totalAmount).toBe(1650);

    // 7. Re-running sync is completely idempotent (0 writes, 0 duplicates)
    state.batchCommitCount = 0;
    const secondBrandRes = await runDefaultBrandsSync(UID, finalBrands, finalCats);
    const secondTplRes = await runDefaultProductTemplatesSync(
      UID,
      finalTemplates,
      finalCats,
      finalBrands
    );
    expect(secondBrandRes.brandsAdded).toBe(0);
    expect(secondBrandRes.brandsUpdated).toBe(0);
    expect(secondTplRes.templatesAdded).toBe(0);
    expect(secondTplRes.templatesUpdated).toBe(0);
    expect(state.batchCommitCount).toBe(0);
  });

  it('migrates cleanly via runLiveCatalogAuditAndSync directly from stored Firestore documents', async () => {
    const { legacyTemplates } = buildLegacyShopFixture();

    const report = await runLiveCatalogAuditAndSync(UID, { syncMissing: true });

    expect(report.totalLiveCategories).toBe(DEFAULT_PRODUCT_CATEGORIES.length);
    expect(report.brandsAdded).toBe(6);
    expect(report.templatesAdded).toBe(DEFAULT_PRODUCT_TEMPLATES.length - (legacyTemplates.length - 1));
    expect(report.totalLiveTemplates).toBe(DEFAULT_PRODUCT_TEMPLATES.length + 1);

    for (const newCatId of NEW_CATEGORY_IDS) {
      const catSummary = report.categories.find((c) => c.categoryId === newCatId);
      expect(catSummary).toBeDefined();
      expect(catSummary!.liveTemplateCount).toBeGreaterThan(0);
      expect(catSummary!.liveBrandCount).toBeGreaterThan(0);
    }
  });
});
