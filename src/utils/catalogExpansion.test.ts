import { describe, expect, it } from 'vitest';
import type { Brand, Category, ProductTemplate } from '../types/shop';
import {
  DEFAULT_PRODUCT_BRANDS,
  findExactBrandMatch,
  getBrandSearchAliases,
  normalizeBrandKey,
} from './brands';
import {
  DEFAULT_PRODUCT_CATEGORIES,
  normalizeCategoryKey,
  sortCategoriesForDisplay,
} from './packaging';
import {
  createTemplateSearchIndex,
  normalizeTemplateKey,
  queryTemplateIndex,
  resolveTemplateCategoryAndBrand,
  suggestCategoryAndBrandFromName,
} from './productTemplateHelpers';
import { DEFAULT_PRODUCT_TEMPLATES } from './productTemplates';

function toLiveBrand(def: (typeof DEFAULT_PRODUCT_BRANDS)[number]): Brand {
  return {
    id: def.id,
    ownerUid: 'test_owner',
    name: def.name,
    categoryIds: def.categoryIds,
    isActive: true,
  };
}

function toLiveCategory(def: (typeof DEFAULT_PRODUCT_CATEGORIES)[number]): Category {
  return {
    id: def.id,
    ownerUid: 'test_owner',
    name: def.name,
    description: def.description,
  };
}

describe('CareMart catalog integrity & 6-brand expansion', () => {
  const liveBrands: Brand[] = DEFAULT_PRODUCT_BRANDS.map(toLiveBrand);
  const liveCategories: Category[] = DEFAULT_PRODUCT_CATEGORIES.map(toLiveCategory);

  it('keeps zero duplicate category IDs or normalized names and keeps cat_other as fallback', () => {
    const idSet = new Set<string>();
    const keySet = new Set<string>();

    for (const cat of DEFAULT_PRODUCT_CATEGORIES) {
      expect(idSet.has(cat.id), `Duplicate category id: ${cat.id}`).toBe(false);
      idSet.add(cat.id);

      const key = normalizeCategoryKey(cat.name);
      expect(key.length).toBeGreaterThan(0);
      expect(keySet.has(key), `Duplicate category key: ${key}`).toBe(false);
      keySet.add(key);
    }

    expect(DEFAULT_PRODUCT_CATEGORIES[DEFAULT_PRODUCT_CATEGORIES.length - 1].id).toBe('cat_other');
    expect(idSet.has('cat_tea_coffee')).toBe(true);
    expect(idSet.has('cat_dairy_milk')).toBe(true);
    expect(idSet.has('cat_cooking_oil_ghee')).toBe(true);
    expect(idSet.has('cat_spices_condiments')).toBe(true);
    expect(idSet.has('cat_grocery_staples')).toBe(true);
    expect(idSet.has('cat_frozen_foods')).toBe(true);
    expect(idSet.has('cat_batteries')).toBe(true);

    const sorted = sortCategoriesForDisplay([...liveCategories].reverse());
    expect(sorted.map((c) => c.id)).toEqual(DEFAULT_PRODUCT_CATEGORIES.map((c) => c.id));
  });

  it('keeps zero duplicate brand IDs and zero normalized brand key collisions', () => {
    const idSet = new Set<string>();
    const keySet = new Set<string>();

    for (const def of DEFAULT_PRODUCT_BRANDS) {
      expect(idSet.has(def.id), `Duplicate brand id: ${def.id}`).toBe(false);
      idSet.add(def.id);

      const key = normalizeBrandKey(def.name);
      expect(key.length).toBeGreaterThan(0);
      expect(keySet.has(key), `Duplicate normalized brand key: ${key} (${def.name})`).toBe(false);
      keySet.add(key);

      expect(def.categoryIds.length).toBeLessThanOrEqual(25);
    }
  });

  it('includes all 6 target brands and Nofea with accurate category associations', () => {
    const byId = new Map(DEFAULT_PRODUCT_BRANDS.map((b) => [b.id, b]));

    expect(byId.get('brand_leo')?.categoryIds).toEqual(
      expect.arrayContaining(['cat_diapers', 'cat_wipes'])
    );
    expect(byId.get('brand_royalozone')?.categoryIds).toEqual(
      expect.arrayContaining(['cat_diapers', 'cat_wipes'])
    );
    expect(byId.get('brand_mothercare')?.categoryIds).toEqual(
      expect.arrayContaining(['cat_baby_care', 'cat_wipes'])
    );
    expect(byId.get('brand_shangrila')?.categoryIds).toEqual(['cat_spices_condiments']);
    expect(byId.get('brand_shan')?.categoryIds).toEqual(
      expect.arrayContaining(['cat_spices_condiments', 'cat_snacks'])
    );
    expect(byId.get('brand_national')?.categoryIds).toEqual(
      expect.arrayContaining(['cat_spices_condiments', 'cat_grocery_staples', 'cat_snacks'])
    );
    expect(byId.get('brand_nofea')?.categoryIds).toEqual(['cat_hygiene']);
    expect(byId.get('brand_nofea')?.name).toBe('Nofea');
  });

  it('removes miscategorized brands from cat_other and places them into proper categories', () => {
    const byId = new Map(DEFAULT_PRODUCT_BRANDS.map((b) => [b.id, b]));

    const brandsInOther = DEFAULT_PRODUCT_BRANDS.filter((b) => b.categoryIds.includes('cat_other'));
    expect(brandsInOther).toHaveLength(0);

    // Tea, Coffee & Whiteners
    for (const id of [
      'brand_tapal',
      'brand_lipton',
      'brand_brookebond',
      'brand_vitaltea',
      'brand_kashmirtea',
      'brand_everyday',
      'brand_nescafe',
      'brand_tarang',
      'brand_mezan',
      'brand_hemani',
    ]) {
      expect(byId.get(id)?.categoryIds).toContain('cat_tea_coffee');
    }

    // Dairy & Milk
    for (const id of [
      'brand_olpers',
      'brand_milkpak',
      'brand_nurpur',
      'brand_haleeb',
      'brand_dayfresh',
      'brand_prema',
      'brand_adams',
      'brand_tarang',
      'brand_nido',
      'brand_milo',
      'brand_blueband',
    ]) {
      expect(byId.get(id)?.categoryIds).toContain('cat_dairy_milk');
    }

    // Cooking Oil & Ghee
    for (const id of [
      'brand_dalda',
      'brand_mezan',
      'brand_habib',
      'brand_kisan',
      'brand_soyasupreme',
      'brand_kashmiroil',
      'brand_tullo',
      'brand_sufi',
    ]) {
      expect(byId.get(id)?.categoryIds).toContain('cat_cooking_oil_ghee');
    }
    expect(byId.get('brand_sufi')?.categoryIds).toContain('cat_household_cleaning');

    // Spices, Sauces & Condiments
    for (const id of [
      'brand_shan',
      'brand_national',
      'brand_shangrila',
      'brand_mitchells',
      'brand_tops',
      'brand_shezan',
      'brand_ahmedfoods',
      'brand_laziza',
    ]) {
      expect(byId.get(id)?.categoryIds).toContain('cat_spices_condiments');
    }

    // Pantry Staples, Rice & Spreads
    for (const id of [
      'brand_guard',
      'brand_falak',
      'brand_rafhan',
      'brand_youngs',
      'brand_knorr',
      'brand_kolson',
      'brand_bakeparlor',
      'brand_indomie',
      'brand_maggi',
      'brand_nutella',
    ]) {
      expect(byId.get(id)?.categoryIds).toContain('cat_grocery_staples');
    }

    // Frozen & Batteries
    expect(byId.get('brand_kns')?.categoryIds).toEqual(['cat_frozen_foods']);
    expect(byId.get('brand_energizer')?.categoryIds).toEqual(['cat_batteries']);
    expect(byId.get('brand_duracell')?.categoryIds).toEqual(['cat_batteries']);

    // Unrelated core brands remain strictly unchanged
    expect(byId.get('brand_pampers')?.categoryIds).toEqual(['cat_diapers', 'cat_wipes']);
    expect(byId.get('brand_always')?.categoryIds).toEqual(['cat_hygiene']);
    expect(byId.get('brand_butterfly')?.categoryIds).toEqual(['cat_hygiene']);
    expect(byId.get('brand_pepsi')?.categoryIds).toEqual(['cat_cold_drinks']);
    expect(byId.get('brand_aquafina')?.categoryIds).toEqual(['cat_water_juices']);
    expect(byId.get('brand_lays')?.categoryIds).toEqual(['cat_snacks']);
    expect(byId.get('brand_durex')?.categoryIds).toEqual(['cat_sexual_wellness']);
    expect(byId.get('brand_surfexcel')?.categoryIds).toEqual(['cat_household_cleaning']);
  });

  it('recognizes spelling and search aliases without creating duplicate brands', () => {
    expect(normalizeBrandKey('Shaan')).toBe('shan');
    expect(normalizeBrandKey('Shan Foods')).toBe('shan');
    expect(normalizeBrandKey('National Foods')).toBe('national');
    expect(normalizeBrandKey('Mother Care')).toBe('mothercare');
    expect(normalizeBrandKey('LEO')).toBe('leo');
    expect(normalizeBrandKey('RoyalOzone')).toBe('royal ozone');

    expect(findExactBrandMatch('Shaan', liveBrands)?.id).toBe('brand_shan');
    expect(findExactBrandMatch('Shan Foods', liveBrands)?.id).toBe('brand_shan');
    expect(findExactBrandMatch('Mother Care', liveBrands)?.id).toBe('brand_mothercare');
    expect(findExactBrandMatch('LEO', liveBrands)?.id).toBe('brand_leo');
    expect(findExactBrandMatch('RoyalOzone', liveBrands)?.id).toBe('brand_royalozone');
    expect(findExactBrandMatch('Shangrila', liveBrands)?.id).toBe('brand_shangrila');
    expect(findExactBrandMatch('Nofea', liveBrands)?.id).toBe('brand_nofea');

    expect(getBrandSearchAliases('Shan')).toContain('shaan');
  });

  it('keeps zero duplicate template IDs or normalized template keys and enforces Firestore rule limits', () => {
    const idSet = new Set<string>();
    const keySet = new Set<string>();
    const brandMap = new Map(DEFAULT_PRODUCT_BRANDS.map((b) => [b.id, b]));
    const catIdSet = new Set(DEFAULT_PRODUCT_CATEGORIES.map((c) => c.id));

    for (const tpl of DEFAULT_PRODUCT_TEMPLATES) {
      expect(idSet.has(tpl.id), `Duplicate template id: ${tpl.id}`).toBe(false);
      idSet.add(tpl.id);

      const nKey = normalizeTemplateKey(tpl.categoryId, tpl.brandId, tpl.name, tpl.variant);
      expect(keySet.has(nKey), `Duplicate normalized template key: ${nKey}`).toBe(false);
      keySet.add(nKey);

      expect(catIdSet.has(tpl.categoryId), `Unknown categoryId ${tpl.categoryId} on ${tpl.id}`).toBe(true);
      expect(tpl.categoryId, `Leftover cat_other on ${tpl.id}`).not.toBe('cat_other');
      const brandDef = brandMap.get(tpl.brandId);
      expect(brandDef, `Unknown brandId ${tpl.brandId} on ${tpl.id}`).toBeDefined();
      expect(
        brandDef?.categoryIds.includes(tpl.categoryId),
        `Brand ${tpl.brandId} missing categoryId ${tpl.categoryId} for ${tpl.id}`
      ).toBe(true);

      // Firestore rules string/array constraints
      expect(tpl.name.length).toBeGreaterThanOrEqual(1);
      expect(tpl.name.length).toBeLessThanOrEqual(180);
      expect(tpl.variant.length).toBeLessThanOrEqual(120);
      expect(tpl.baseUnit.length).toBeGreaterThanOrEqual(1);
      expect(tpl.baseUnit.length).toBeLessThanOrEqual(40);
      if (tpl.bottleSize) expect(tpl.bottleSize.length).toBeLessThanOrEqual(40);
      if (tpl.storageLocation) expect(tpl.storageLocation.length).toBeLessThanOrEqual(80);
      if (tpl.packagingUnits) {
        expect(tpl.packagingUnits.length).toBeLessThanOrEqual(15);
      }
      if (tpl.searchKeywords) {
        expect(tpl.searchKeywords.length).toBeLessThanOrEqual(15);
        for (const kw of tpl.searchKeywords) {
          expect(kw.length).toBeLessThanOrEqual(50);
        }
      }
    }
  });

  it('preserves existing legacy template IDs and adds verified SKU coverage for all 6 brands and Nofea', () => {
    const ids = new Set(DEFAULT_PRODUCT_TEMPLATES.map((t) => t.id));
    expect(ids.has('tpl_leo_diapers')).toBe(true);
    expect(ids.has('tpl_mothercare_bath_300')).toBe(true);
    expect(ids.has('tpl_mothercare_wipes_60')).toBe(true);
    expect(ids.has('tpl_national_salt_800g')).toBe(true);
    expect(ids.has('tpl_national_pickle_300g')).toBe(true);
    expect(ids.has('tpl_shan_biryani_masala_50g')).toBe(true);
    expect(ids.has('tpl_shan_karahi_50g')).toBe(true);

    // Nofea feminine hygiene templates
    const nofeaTemplates = DEFAULT_PRODUCT_TEMPLATES.filter((t) => t.brandId === 'brand_nofea');
    expect(nofeaTemplates).toHaveLength(5);
    expect(nofeaTemplates.every((t) => t.categoryId === 'cat_hygiene')).toBe(true);
    expect(nofeaTemplates.every((t) => (t.suggestedSalePrice || 0) > 0)).toBe(true);
    expect(ids.has('tpl_nofea_maxi_thick_long_9')).toBe(true);
    expect(ids.has('tpl_nofea_maxi_thick_xl_8')).toBe(true);
    expect(ids.has('tpl_nofea_ultra_thin_xl_7')).toBe(true);
    expect(ids.has('tpl_nofea_maxi_thick_16')).toBe(true);
    expect(ids.has('tpl_nofea_maxi_thick_26')).toBe(true);

    const countByBrand = (brandId: string) =>
      DEFAULT_PRODUCT_TEMPLATES.filter((t) => t.brandId === brandId).length;

    expect(countByBrand('brand_leo')).toBeGreaterThanOrEqual(16);
    expect(countByBrand('brand_shangrila')).toBeGreaterThanOrEqual(35);
    expect(countByBrand('brand_shan')).toBeGreaterThanOrEqual(30);
    expect(countByBrand('brand_national')).toBeGreaterThanOrEqual(40);
    expect(countByBrand('brand_mothercare')).toBeGreaterThanOrEqual(22);
    expect(countByBrand('brand_royalozone')).toBeGreaterThanOrEqual(9);
  });

  it('filters templates accurately by category and brand and resolves "Shaan" and "Nofea" searches', () => {
    const liveTemplates: ProductTemplate[] = DEFAULT_PRODUCT_TEMPLATES.map((def) => {
      const resolved = resolveTemplateCategoryAndBrand(def, liveCategories, liveBrands);
      return {
        ...def,
        ownerUid: 'test_owner',
        categoryId: resolved.categoryId,
        categoryName: resolved.categoryName,
        brandId: resolved.brandId,
        brandName: resolved.brandName,
        isActive: true,
        isCustom: false,
      };
    });

    const index = createTemplateSearchIndex(liveTemplates);

    // Searching "shaan" finds both legacy and expanded Shan items
    const shaanMatches = queryTemplateIndex(index, { query: 'shaan' });
    expect(shaanMatches.some((t) => t.id === 'tpl_shan_biryani_masala_50g')).toBe(true);
    expect(shaanMatches.some((t) => t.id === 'tpl_shan_shoop_chatpata_65g')).toBe(true);

    // Searching "nofea" within Hygiene & Sanitary finds all 5 sanitary pad SKUs
    const nofeaMatches = queryTemplateIndex(index, {
      categoryId: 'cat_hygiene',
      brandId: 'brand_nofea',
      query: 'nofea',
    });
    expect(nofeaMatches).toHaveLength(5);

    // Category + brand filtering isolates matching items cleanly
    const wipesLeo = queryTemplateIndex(index, { categoryId: 'cat_wipes', brandId: 'brand_leo' });
    expect(wipesLeo.length).toBeGreaterThanOrEqual(3);
    expect(wipesLeo.every((t) => t.categoryId === 'cat_wipes' && t.brandId === 'brand_leo')).toBe(true);

    const diapersRoyalOzone = queryTemplateIndex(index, {
      categoryId: 'cat_diapers',
      brandId: 'brand_royalozone',
    });
    expect(diapersRoyalOzone).toHaveLength(6);

    const shangrilaCondiments = queryTemplateIndex(index, {
      categoryId: 'cat_spices_condiments',
      brandId: 'brand_shangrila',
    });
    expect(shangrilaCondiments.some((t) => t.id === 'tpl_shangrila_worcestershire_300ml')).toBe(true);
    expect(shangrilaCondiments.some((t) => t.id === 'tpl_shangrila_apple_cider_vinegar_485ml')).toBe(true);

    const tapalTea = queryTemplateIndex(index, {
      categoryId: 'cat_tea_coffee',
      brandId: 'brand_tapal',
    });
    expect(tapalTea.length).toBeGreaterThanOrEqual(6);

    const olpersDairy = queryTemplateIndex(index, {
      categoryId: 'cat_dairy_milk',
      brandId: 'brand_olpers',
    });
    expect(olpersDairy).toHaveLength(4);

    // Smart name hints resolve to reclassified categories and Nofea hygiene
    const shaanHint = suggestCategoryAndBrandFromName('Shaan Sindhi Biryani 60g', liveCategories, liveBrands);
    expect(shaanHint.brandId).toBe('brand_shan');
    expect(shaanHint.categoryId).toBe('cat_spices_condiments');

    const nofeaHint = suggestCategoryAndBrandFromName(
      'Nofea Regular Maxi Thick Long (9 pads)',
      liveCategories,
      liveBrands
    );
    expect(nofeaHint.brandId).toBe('brand_nofea');
    expect(nofeaHint.categoryId).toBe('cat_hygiene');

    const royalOzoneHint = suggestCategoryAndBrandFromName(
      'Royal Ozone Baby Diapers Large',
      liveCategories,
      liveBrands
    );
    expect(royalOzoneHint.brandId).toBe('brand_royalozone');
    expect(royalOzoneHint.categoryId).toBe('cat_diapers');
  });

  it('covers all 21 audited brands/groups cleanly without parent-company brands, duplicate Josh, or short-alias false positives', () => {
    const brandMap = new Map(DEFAULT_PRODUCT_BRANDS.map((b) => [b.id, b]));
    const tplById = new Map(DEFAULT_PRODUCT_TEMPLATES.map((t) => [t.id, t]));

    // New brands added cleanly
    expect(brandMap.get('brand_comfrey')?.name).toBe('Comfrey');
    expect(brandMap.get('brand_eunaturals')?.name).toBe('EU Naturals');
    expect(brandMap.get('brand_bigpaki')?.name).toBe('Big Paki');
    expect(brandMap.get('brand_trust')?.name).toBe('Trust');
    expect(brandMap.get('brand_bliss')?.name).toBe('Bliss');
    expect(brandMap.get('brand_comfy')).toBeUndefined();

    // No parent-company pseudo-brands for Reckitt or Greenstar, and Josh stays strictly 1 brand
    expect(DEFAULT_PRODUCT_BRANDS.filter((b) => /reckitt|recket/i.test(b.name))).toHaveLength(0);
    expect(DEFAULT_PRODUCT_BRANDS.filter((b) => /greenstar/i.test(b.name))).toHaveLength(0);
    expect(DEFAULT_PRODUCT_BRANDS.filter((b) => normalizeBrandKey(b.name) === 'josh')).toHaveLength(1);

    // Spelling/short aliases resolve accurately
    expect(findExactBrandMatch('Comfery', liveBrands)?.id).toBe('brand_comfrey');
    expect(findExactBrandMatch('Comfy', liveBrands)?.id).toBe('brand_comfrey');
    expect(findExactBrandMatch('EU', liveBrands)?.id).toBe('brand_eunaturals');
    expect(findExactBrandMatch('BigPaki', liveBrands)?.id).toBe('brand_bigpaki');
    expect(findExactBrandMatch('Sathi', liveBrands)?.id).toBe('brand_sathi');

    // Short 2-letter alias ("eu") must not false-match inside longer brand words like Neutrogena
    const neutrogenaHint = suggestCategoryAndBrandFromName(
      'Neutrogena Hydro Boost Cream',
      liveCategories,
      liveBrands
    );
    expect(neutrogenaHint.brandId).toBe('brand_neutrogena');

    // Bona Papa incomplete templates updated with verified counts
    expect(tplById.get('tpl_bonapapa_small')?.hasUnconfirmedPackaging).toBeFalsy();
    expect(tplById.get('tpl_bonapapa_small')?.packagingUnits?.[0]?.containsQty).toBe(50);
    expect(tplById.get('tpl_bonapapa_medium')?.packagingUnits?.[0]?.containsQty).toBe(44);
    expect(tplById.get('tpl_bonapapa_large')?.packagingUnits?.[0]?.containsQty).toBe(40);

    // Pakola Flavoured Milk placed in Dairy & Milk
    expect(tplById.get('tpl_pakola_milk_235ml')?.categoryId).toBe('cat_dairy_milk');
    expect(tplById.get('tpl_pakola_milk_yum_125ml')?.categoryId).toBe('cat_dairy_milk');

    // Expanded brand template coverage checks
    const countByBrand = (brandId: string) =>
      DEFAULT_PRODUCT_TEMPLATES.filter((t) => t.brandId === brandId).length;
    expect(countByBrand('brand_comfrey')).toBeGreaterThanOrEqual(10);
    expect(countByBrand('brand_nexton')).toBeGreaterThanOrEqual(20);
    expect(countByBrand('brand_johnsons')).toBeGreaterThanOrEqual(25);
    expect(countByBrand('brand_mothercare')).toBeGreaterThanOrEqual(30);
    expect(countByBrand('brand_shield')).toBeGreaterThanOrEqual(20);
    expect(countByBrand('brand_bonapapa')).toBeGreaterThanOrEqual(14);
    expect(countByBrand('brand_pepsi')).toBeGreaterThanOrEqual(10);
    expect(countByBrand('brand_dettol')).toBeGreaterThanOrEqual(15);
    expect(countByBrand('brand_airwick')).toBeGreaterThanOrEqual(6);
    expect(countByBrand('brand_veet')).toBeGreaterThanOrEqual(8);
    expect(countByBrand('brand_eunaturals')).toBeGreaterThanOrEqual(8);
    expect(countByBrand('brand_treet')).toBeGreaterThanOrEqual(8);
    expect(countByBrand('brand_bigpaki')).toBeGreaterThanOrEqual(2);
    expect(countByBrand('brand_trust')).toBeGreaterThanOrEqual(6);
    expect(countByBrand('brand_butterfly')).toBeGreaterThanOrEqual(8);
    expect(countByBrand('brand_josh')).toBeGreaterThanOrEqual(12);
    expect(countByBrand('brand_bliss')).toBeGreaterThanOrEqual(2);
    expect(countByBrand('brand_pakola')).toBeGreaterThanOrEqual(15);

    // Search index resolves "comfery" and "eu" queries accurately
    const liveTemplates: ProductTemplate[] = DEFAULT_PRODUCT_TEMPLATES.map((def) => {
      const resolved = resolveTemplateCategoryAndBrand(def, liveCategories, liveBrands);
      return {
        ...def,
        ownerUid: 'test_owner',
        categoryId: resolved.categoryId,
        categoryName: resolved.categoryName,
        brandId: resolved.brandId,
        brandName: resolved.brandName,
        isActive: true,
        isCustom: false,
      };
    });
    const index = createTemplateSearchIndex(liveTemplates);
    expect(queryTemplateIndex(index, { query: 'comfery' }).some((t) => t.brandId === 'brand_comfrey')).toBe(true);
    expect(queryTemplateIndex(index, { query: 'comfy' }).some((t) => t.brandId === 'brand_comfrey')).toBe(true);
    expect(queryTemplateIndex(index, { query: 'eu wax' }).some((t) => t.brandId === 'brand_eunaturals')).toBe(true);
  });
});
