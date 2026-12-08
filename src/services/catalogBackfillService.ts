import {
  doc,
  getDocs,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import type {
  Brand,
  Category,
  OriginType,
  Product,
  ProductTemplate,
  ProductTemplatePackaging,
} from '../types/shop';
import {
  DEFAULT_PRODUCT_BRANDS,
  normalizeBrandKey,
  resolveBrandCategoryIds,
} from '../utils/brands';
import { roundMoney, roundMoneyUp } from '../utils/formatters';
import {
  CATEGORY_MERGE_RULES,
  DEFAULT_PRODUCT_CATEGORIES,
  isImportedCategoryName,
  normalizeCategoryKey,
  roundStockQty,
} from '../utils/packaging';
import {
  normalizeTemplateKey,
  resolveTemplateCategoryAndBrand,
} from '../utils/productTemplateHelpers';
import { clip, shopCol, shopDoc } from './shopBase';

export const DEFAULT_CATEGORIES = DEFAULT_PRODUCT_CATEGORIES;
export const DEFAULT_BRANDS = DEFAULT_PRODUCT_BRANDS;

export async function ensureDefaultCategories(
  uid: string,
  existingCategories: Category[],
  existingProducts: Product[] = []
): Promise<Category[]> {
  try {
    type BatchOp =
      | { type: 'set'; ref: ReturnType<typeof shopDoc>; data: Record<string, unknown> }
      | { type: 'update'; ref: ReturnType<typeof shopDoc>; data: Record<string, unknown> }
      | { type: 'delete'; ref: ReturnType<typeof shopDoc> };

    const ops: BatchOp[] = [];
    const nextCatById = new Map<string, Category>(
      existingCategories.map((c) => [c.id, { ...c }])
    );
    const existingIds = new Set(existingCategories.map((c) => c.id));
    const handledCatIds = new Set<string>();
    const deletedCatIds = new Set<string>();
    const idRemap = new Map<string, { id: string; name: string }>();
    const aliasNameRemap = new Map<string, { id: string; name: string }>();
    const mergeRuleCanonicalIds = new Set(CATEGORY_MERGE_RULES.map((r) => r.canonicalId));

    // 1. Handle the 3 consolidated / renamed categories while preserving IDs wherever possible
    for (const rule of CATEGORY_MERGE_RULES) {
      const legacyIdSet = new Set(rule.legacyIds || []);
      const matches = existingCategories.filter(
        (c) =>
          !deletedCatIds.has(c.id) &&
          (c.id === rule.canonicalId ||
            legacyIdSet.has(c.id) ||
            rule.aliases.includes(normalizeCategoryKey(c.name)))
      );

      const keeper =
        matches.find((c) => c.id === rule.canonicalId) ||
        matches.find((c) => normalizeCategoryKey(c.name) === normalizeCategoryKey(rule.canonicalName)) ||
        matches[0];

      let targetId: string;
      if (keeper) {
        targetId = keeper.id;
        handledCatIds.add(keeper.id);
        if (keeper.name !== rule.canonicalName || (keeper.description || '') !== rule.description) {
          const nextName = clip(rule.canonicalName, 100);
          const nextDesc = clip(rule.description, 300);
          ops.push({
            type: 'update',
            ref: shopDoc(uid, 'categories', keeper.id),
            data: {
              name: nextName,
              description: nextDesc,
              updatedAt: serverTimestamp(),
            },
          });
          nextCatById.set(keeper.id, {
            ...keeper,
            name: nextName,
            description: nextDesc,
          });
        }
      } else {
        const freshRef = existingIds.has(rule.canonicalId)
          ? doc(shopCol(uid, 'categories'))
          : shopDoc(uid, 'categories', rule.canonicalId);
        targetId = freshRef.id;
        existingIds.add(targetId);
        const nextName = clip(rule.canonicalName, 100);
        const nextDesc = clip(rule.description, 300);
        ops.push({
          type: 'set',
          ref: freshRef,
          data: {
            ownerUid: uid,
            name: nextName,
            description: nextDesc,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
        nextCatById.set(targetId, {
          id: targetId,
          ownerUid: uid,
          name: nextName,
          description: nextDesc,
        });
      }

      idRemap.set(targetId, { id: targetId, name: rule.canonicalName });
      for (const alias of rule.aliases) {
        aliasNameRemap.set(alias, { id: targetId, name: rule.canonicalName });
      }

      for (const dup of matches) {
        if (dup.id === targetId) continue;
        handledCatIds.add(dup.id);
        deletedCatIds.add(dup.id);
        nextCatById.delete(dup.id);
        idRemap.set(dup.id, { id: targetId, name: rule.canonicalName });
        ops.push({
          type: 'delete',
          ref: shopDoc(uid, 'categories', dup.id),
        });
      }
    }

    // 2. Ensure the remaining standalone standard categories exist and are deduplicated
    for (const def of DEFAULT_CATEGORIES) {
      if (mergeRuleCanonicalIds.has(def.id)) continue;
      const defKey = normalizeCategoryKey(def.name);
      const matches = existingCategories.filter(
        (c) =>
          !deletedCatIds.has(c.id) &&
          !handledCatIds.has(c.id) &&
          (c.id === def.id || normalizeCategoryKey(c.name) === defKey)
      );

      const keeper = matches.find((c) => c.id === def.id) || matches[0];
      let targetId: string;

      if (keeper) {
        targetId = keeper.id;
        handledCatIds.add(keeper.id);
        if (keeper.name !== def.name) {
          const nextName = clip(def.name, 100);
          const nextDesc = clip(keeper.description || def.description, 300);
          ops.push({
            type: 'update',
            ref: shopDoc(uid, 'categories', keeper.id),
            data: {
              name: nextName,
              description: nextDesc,
              updatedAt: serverTimestamp(),
            },
          });
          nextCatById.set(keeper.id, {
            ...keeper,
            name: nextName,
            description: nextDesc,
          });
        }
      } else {
        const freshRef = existingIds.has(def.id)
          ? doc(shopCol(uid, 'categories'))
          : shopDoc(uid, 'categories', def.id);
        targetId = freshRef.id;
        existingIds.add(targetId);
        const nextName = clip(def.name, 100);
        const nextDesc = clip(def.description, 300);
        ops.push({
          type: 'set',
          ref: freshRef,
          data: {
            ownerUid: uid,
            name: nextName,
            description: nextDesc,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          },
        });
        nextCatById.set(targetId, {
          id: targetId,
          ownerUid: uid,
          name: nextName,
          description: nextDesc,
        });
      }

      idRemap.set(targetId, { id: targetId, name: def.name });
      aliasNameRemap.set(defKey, { id: targetId, name: def.name });

      for (const dup of matches) {
        if (dup.id === targetId) continue;
        handledCatIds.add(dup.id);
        deletedCatIds.add(dup.id);
        nextCatById.delete(dup.id);
        idRemap.set(dup.id, { id: targetId, name: def.name });
        ops.push({
          type: 'delete',
          ref: shopDoc(uid, 'categories', dup.id),
        });
      }
    }

    // 3. Remove legacy "Imported Products" category (migrating products to originType='imported' + Other Products)
    const importedMatches = existingCategories.filter(
      (c) =>
        !deletedCatIds.has(c.id) &&
        (c.id === 'cat_imported' || isImportedCategoryName(c.name))
    );
    const importedCatIds = new Set<string>(['cat_imported']);
    for (const impCat of importedMatches) {
      importedCatIds.add(impCat.id);
      handledCatIds.add(impCat.id);
      deletedCatIds.add(impCat.id);
      nextCatById.delete(impCat.id);
      ops.push({
        type: 'delete',
        ref: shopDoc(uid, 'categories', impCat.id),
      });
    }

    // 4. Deduplicate any remaining custom categories with matching normalized names
    const customKeepers = new Map<string, Category>();
    for (const c of existingCategories) {
      if (handledCatIds.has(c.id) || deletedCatIds.has(c.id)) continue;
      const key = normalizeCategoryKey(c.name);
      if (!key) continue;
      const existingKeeper = customKeepers.get(key);
      if (!existingKeeper) {
        customKeepers.set(key, c);
      } else {
        deletedCatIds.add(c.id);
        nextCatById.delete(c.id);
        idRemap.set(c.id, { id: existingKeeper.id, name: existingKeeper.name });
        ops.push({
          type: 'delete',
          ref: shopDoc(uid, 'categories', c.id),
        });
      }
    }

    // 5. Migrate products assigned to merged, renamed, duplicate, or Imported Products categories
    const otherTarget = aliasNameRemap.get('other products') || {
      id: 'cat_other',
      name: 'Other Products',
    };

    const needsProductMigration =
      ops.some((op) => op.type !== 'set') ||
      importedMatches.length > 0 ||
      existingCategories.some(
        (c) =>
          isImportedCategoryName(c.name) ||
          CATEGORY_MERGE_RULES.some(
            (r) =>
              (r.legacyIds && r.legacyIds.includes(c.id)) ||
              r.aliases.includes(normalizeCategoryKey(c.name))
          )
      );

    const productsToCheck =
      existingProducts.length > 0
        ? existingProducts
        : needsProductMigration
          ? await getDocs(query(shopCol(uid, 'products'), where('ownerUid', '==', uid))).then(
              (snap) => snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Product, 'id'>) }))
            )
          : [];

    for (const p of productsToCheck) {
      const fromImportedCat =
        importedCatIds.has(p.categoryId) || isImportedCategoryName(p.categoryName || '');

      if (fromImportedCat) {
        const nextOrigin: OriginType = p.originType === 'local' ? 'local' : 'imported';
        if (
          p.categoryId !== otherTarget.id ||
          p.categoryName !== otherTarget.name ||
          p.originType !== nextOrigin
        ) {
          ops.push({
            type: 'update',
            ref: shopDoc(uid, 'products', p.id),
            data: {
              categoryId: otherTarget.id,
              categoryName: clip(otherTarget.name, 100),
              originType: nextOrigin,
              updatedAt: serverTimestamp(),
            },
          });
        }
        continue;
      }

      const target =
        idRemap.get(p.categoryId) || aliasNameRemap.get(normalizeCategoryKey(p.categoryName || ''));
      if (target && (p.categoryId !== target.id || p.categoryName !== target.name)) {
        ops.push({
          type: 'update',
          ref: shopDoc(uid, 'products', p.id),
          data: {
            categoryId: target.id,
            categoryName: clip(target.name, 100),
            updatedAt: serverTimestamp(),
          },
        });
      }
    }

    if (ops.length > 0) {
      const CHUNK_SIZE = 400;
      for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
        const batch = writeBatch(db);
        const chunk = ops.slice(i, i + CHUNK_SIZE);
        for (const op of chunk) {
          if (op.type === 'set') batch.set(op.ref, op.data);
          else if (op.type === 'update') batch.update(op.ref, op.data);
          else batch.delete(op.ref);
        }
        await batch.commit();
      }
    }

    return Array.from(nextCatById.values());
  } catch (err) {
    console.warn('Category cleanup & backfill skipped:', err);
    return existingCategories;
  }
}

export function sanitizeBrandCategoryIds(categoryIds?: string[]): string[] {
  if (!Array.isArray(categoryIds)) return [];
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of categoryIds) {
    const val = clip(raw, 128);
    if (!val || seen.has(val)) continue;
    seen.add(val);
    cleaned.push(val);
    if (cleaned.length >= 25) break;
  }
  return cleaned;
}

export interface BrandBackfillStats {
  brandsAdded: number;
  brandsUpdated: number;
  addedByCategory: Record<string, number>;
  syncedBrands?: Brand[];
}

export async function runDefaultBrandsSync(
  uid: string,
  existingBrands: Brand[] = [],
  existingCategories?: Category[],
  _options?: { forceCheck?: boolean }
): Promise<BrandBackfillStats> {
  const stats: BrandBackfillStats = {
    brandsAdded: 0,
    brandsUpdated: 0,
    addedByCategory: {},
  };

  const storageKey = `cm_brands_v6_catalog_reorg_${uid}`;

  const currentBrands: Brand[] =
    existingBrands.length > 0
      ? existingBrands
      : await getDocs(query(shopCol(uid, 'brands'), where('ownerUid', '==', uid))).then(
          (brandsSnap) =>
            brandsSnap.docs.map((d) => ({
              id: d.id,
              ...(d.data() as Omit<Brand, 'id'>),
            }))
        );

  const liveCategories: Category[] =
    existingCategories && existingCategories.length > 0
      ? existingCategories
      : await getDocs(query(shopCol(uid, 'categories'), where('ownerUid', '==', uid))).then(
          (catsSnap) =>
            catsSnap.docs.map((d) => ({
              id: d.id,
              ...(d.data() as Omit<Category, 'id'>),
            }))
        );

  const resolvedOtherIds = new Set<string>(['cat_other']);
  const otherCatMatch = liveCategories.find(
    (c) => c.id === 'cat_other' || normalizeCategoryKey(c.name) === 'other products'
  );
  if (otherCatMatch) resolvedOtherIds.add(otherCatMatch.id);

  const resolvedWaterJuicesIds = new Set<string>(['cat_water_juices']);
  const waterJuicesMatch = liveCategories.find(
    (c) => c.id === 'cat_water_juices' || normalizeCategoryKey(c.name) === 'bottled water & juices'
  );
  if (waterJuicesMatch) resolvedWaterJuicesIds.add(waterJuicesMatch.id);

  const existingIds = new Set(currentBrands.map((b) => b.id));
  const existingById = new Map(currentBrands.map((b) => [b.id, b]));
  const existingByKey = new Map<string, Brand>();
  for (const b of currentBrands) {
    const k = normalizeBrandKey(b.name);
    if (k && !existingByKey.has(k)) {
      existingByKey.set(k, b);
    }
  }

  const nextBrandById = new Map<string, Brand>(currentBrands.map((b) => [b.id, { ...b }]));

  type BatchOp =
    | { type: 'set'; ref: ReturnType<typeof shopDoc>; data: Record<string, unknown> }
    | { type: 'update'; ref: ReturnType<typeof shopDoc>; data: Record<string, unknown> };

  const ops: BatchOp[] = [];

  for (const def of DEFAULT_BRANDS) {
    const resolvedCatIds = resolveBrandCategoryIds(def.categoryIds, liveCategories);
    const resolvedCatSet = new Set(resolvedCatIds);
    const matched = existingById.get(def.id) || existingByKey.get(normalizeBrandKey(def.name));

    if (matched) {
      const existingCats = Array.isArray(matched.categoryIds) ? matched.categoryIds : [];
      // Remove legacy cat_other dumping-ground tag when canonical categories no longer use cat_other,
      // and migrate Dayfresh / Prema away from legacy cat_water_juices when replaced by Dairy & Milk.
      const stripWaterJuices =
        (def.id === 'brand_dayfresh' || def.id === 'brand_prema') &&
        !resolvedCatIds.some((cid) => resolvedWaterJuicesIds.has(cid));
      const stripOther =
        resolvedCatIds.length > 0 && !resolvedCatIds.some((cid) => resolvedOtherIds.has(cid));

      const cleanedExisting = existingCats.filter((cid) => {
        if (stripOther && resolvedOtherIds.has(cid)) return false;
        if (stripWaterJuices && resolvedWaterJuicesIds.has(cid) && !resolvedCatSet.has(cid)) {
          return false;
        }
        return true;
      });

      const mergedCats = sanitizeBrandCategoryIds([...cleanedExisting, ...resolvedCatIds]);
      const finalCats = mergedCats.length > 0 ? mergedCats : resolvedCatIds;
      const catsChanged =
        finalCats.length !== existingCats.length ||
        finalCats.some((cid, idx) => existingCats[idx] !== cid);
      const needsActive = matched.isActive === undefined;
      if (catsChanged || existingCats.length === 0 || needsActive) {
        const nextIsActive = matched.isActive !== false;
        ops.push({
          type: 'update',
          ref: shopDoc(uid, 'brands', matched.id),
          data: {
            categoryIds: finalCats,
            isActive: nextIsActive,
            updatedAt: serverTimestamp(),
          },
        });
        nextBrandById.set(matched.id, {
          ...matched,
          categoryIds: finalCats,
          isActive: nextIsActive,
        });
        stats.brandsUpdated += 1;
      }
      continue;
    }

    const targetRef = existingIds.has(def.id)
      ? doc(shopCol(uid, 'brands'))
      : shopDoc(uid, 'brands', def.id);
    existingIds.add(targetRef.id);
    const clippedName = clip(def.name, 100);
    ops.push({
      type: 'set',
      ref: targetRef,
      data: {
        ownerUid: uid,
        name: clippedName,
        categoryIds: resolvedCatIds,
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      },
    });
    nextBrandById.set(targetRef.id, {
      id: targetRef.id,
      ownerUid: uid,
      name: clippedName,
      categoryIds: resolvedCatIds,
      isActive: true,
    });
    stats.brandsAdded += 1;
    for (const cid of resolvedCatIds) {
      stats.addedByCategory[cid] = (stats.addedByCategory[cid] || 0) + 1;
    }
  }

  if (ops.length > 0) {
    const CHUNK_SIZE = 350;
    for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = ops.slice(i, i + CHUNK_SIZE);
      for (const op of chunk) {
        if (op.type === 'set') batch.set(op.ref, op.data);
        else batch.update(op.ref, op.data);
      }
      await batch.commit();
    }
  }

  if (typeof window !== 'undefined') {
    window.localStorage.setItem(storageKey, '1');
  }
  stats.syncedBrands = Array.from(nextBrandById.values());
  return stats;
}

export async function ensureDefaultBrands(
  uid: string,
  existingBrands: Brand[] = [],
  existingCategories?: Category[]
): Promise<Brand[]> {
  try {
    const res = await runDefaultBrandsSync(uid, existingBrands, existingCategories);
    return res.syncedBrands || existingBrands;
  } catch (err) {
    console.warn('Default brand library backfill skipped:', err);
    return existingBrands;
  }
}

export interface ProductTemplateInput {
  name: string;
  categoryId: string;
  categoryName: string;
  brandId: string;
  brandName: string;
  variant: string;
  originType?: OriginType;
  baseUnit: string;
  defaultPurchaseUnit?: string;
  defaultSaleUnit?: string;
  packagingUnits?: ProductTemplatePackaging[];
  hasUnconfirmedPackaging?: boolean;
  suggestedPurchasePrice?: number;
  suggestedSalePrice?: number;
  suggestedWholesalePrice?: number;
  priceSource?: string;
  priceUpdatedAt?: string;
  trackExpiry?: boolean;
  bottleSize?: string;
  storageLocation?: string;
  isReturnable?: boolean;
  returnableUnitName?: string;
  searchKeywords?: string[];
  isActive?: boolean;
  isCustom?: boolean;
}

function sanitizeTemplatePackaging(
  units: ProductTemplatePackaging[] | undefined,
  baseUnit: string
): ProductTemplatePackaging[] {
  if (!Array.isArray(units)) return [];
  const baseLower = baseUnit.trim().toLowerCase();
  const seen = new Set<string>();
  const cleaned: ProductTemplatePackaging[] = [];
  for (const u of units) {
    const unitName = clip(u.unitName, 40);
    if (!unitName || unitName.toLowerCase() === baseLower || seen.has(unitName.toLowerCase())) {
      continue;
    }
    const containsQty = roundStockQty(Number(u.containsQty) || 0);
    const conversionQty = roundStockQty(Number(u.conversionQty) || containsQty);
    if (containsQty <= 0 || conversionQty <= 0) continue;
    seen.add(unitName.toLowerCase());
    cleaned.push({
      unitName,
      containsQty,
      parentUnitName: clip(u.parentUnitName || baseUnit, 40) || baseUnit,
      conversionQty,
      allowPurchase: u.allowPurchase !== false,
      allowSale: u.allowSale !== false,
      isDefaultPurchase: Boolean(u.isDefaultPurchase),
      isDefaultSale: Boolean(u.isDefaultSale),
      needsConfirmation: Boolean(u.needsConfirmation),
    });
    if (cleaned.length >= 15) break;
  }
  return cleaned;
}

function sanitizeTemplateKeywords(keywords?: string[]): string[] {
  if (!Array.isArray(keywords)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const kw of keywords) {
    const clean = clip(kw, 50).toLowerCase();
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= 15) break;
  }
  return out;
}

export function buildProductTemplateWritePayload(
  uid: string,
  input: ProductTemplateInput,
  options?: { isUpdate?: boolean }
): Record<string, unknown> {
  const baseUnit = clip(input.baseUnit || 'Piece', 40) || 'Piece';
  const packagingUnits = sanitizeTemplatePackaging(input.packagingUnits, baseUnit);
  const originType: OriginType =
    input.originType === 'local' || input.originType === 'imported' ? input.originType : '';
  const hasUnconfirmed =
    Boolean(input.hasUnconfirmedPackaging) ||
    packagingUnits.some((u) => Boolean(u.needsConfirmation));

  const payload: Record<string, unknown> = {
    name: clip(input.name, 180),
    categoryId: clip(input.categoryId, 128),
    categoryName: clip(input.categoryName || 'Other Products', 100),
    brandId: clip(input.brandId, 128),
    brandName: clip(input.brandName || 'Generic', 100),
    variant: clip(input.variant, 120),
    originType,
    baseUnit,
    defaultPurchaseUnit: clip(input.defaultPurchaseUnit, 40),
    defaultSaleUnit: clip(input.defaultSaleUnit, 40),
    packagingUnits,
    hasUnconfirmedPackaging: hasUnconfirmed,
    trackExpiry: Boolean(input.trackExpiry),
    bottleSize: clip(input.bottleSize, 40),
    storageLocation: clip(input.storageLocation, 80),
    isReturnable: Boolean(input.isReturnable),
    returnableUnitName: clip(input.returnableUnitName, 40),
    searchKeywords: sanitizeTemplateKeywords(input.searchKeywords),
    isActive: input.isActive !== false,
    isCustom: Boolean(input.isCustom),
    updatedAt: serverTimestamp(),
  };

  if (
    input.suggestedPurchasePrice !== undefined &&
    Number.isFinite(Number(input.suggestedPurchasePrice)) &&
    Number(input.suggestedPurchasePrice) >= 0
  ) {
    payload.suggestedPurchasePrice = roundMoney(Number(input.suggestedPurchasePrice));
  }
  if (
    input.suggestedSalePrice !== undefined &&
    Number.isFinite(Number(input.suggestedSalePrice)) &&
    Number(input.suggestedSalePrice) >= 0
  ) {
    payload.suggestedSalePrice = roundMoneyUp(Number(input.suggestedSalePrice));
  }
  if (
    input.suggestedWholesalePrice !== undefined &&
    Number.isFinite(Number(input.suggestedWholesalePrice)) &&
    Number(input.suggestedWholesalePrice) >= 0
  ) {
    payload.suggestedWholesalePrice = roundMoneyUp(Number(input.suggestedWholesalePrice));
  }
  if (input.priceSource !== undefined) {
    payload.priceSource = clip(input.priceSource, 150);
  }
  if (input.priceUpdatedAt !== undefined) {
    payload.priceUpdatedAt = clip(input.priceUpdatedAt, 40);
  }

  if (!options?.isUpdate) {
    payload.ownerUid = uid;
    payload.createdAt = serverTimestamp();
  }

  return payload;
}

export interface TemplateBackfillStats {
  templatesAdded: number;
  templatesUpdated: number;
  templatesSkippedExisting: number;
  addedByCategory: Record<string, number>;
  updatedByCategory: Record<string, number>;
  skippedByCategory: Record<string, number>;
}

export async function runDefaultProductTemplatesSync(
  uid: string,
  existingTemplates?: ProductTemplate[],
  existingCategories?: Category[],
  existingBrands?: Brand[],
  _options?: { forceCheck?: boolean }
): Promise<TemplateBackfillStats> {
  const stats: TemplateBackfillStats = {
    templatesAdded: 0,
    templatesUpdated: 0,
    templatesSkippedExisting: 0,
    addedByCategory: {},
    updatedByCategory: {},
    skippedByCategory: {},
  };

  const storageKey = `cm_templates_v5_catalog_reorg_${uid}`;

  const liveTemplates: ProductTemplate[] =
    existingTemplates && existingTemplates.length > 0
      ? existingTemplates
      : await getDocs(
          query(shopCol(uid, 'productTemplates'), where('ownerUid', '==', uid))
        ).then((snap) =>
          snap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<ProductTemplate, 'id'>),
          }))
        );

  const [liveCategories, liveBrands] = await Promise.all([
    existingCategories && existingCategories.length > 0
      ? Promise.resolve(existingCategories)
      : getDocs(query(shopCol(uid, 'categories'), where('ownerUid', '==', uid))).then(
          (catsSnap) =>
            catsSnap.docs.map((d) => ({
              id: d.id,
              ...(d.data() as Omit<Category, 'id'>),
            }))
        ),
    existingBrands && existingBrands.length > 0
      ? Promise.resolve(existingBrands)
      : getDocs(query(shopCol(uid, 'brands'), where('ownerUid', '==', uid))).then(
          (brandsSnap) =>
            brandsSnap.docs.map((d) => ({
              id: d.id,
              ...(d.data() as Omit<Brand, 'id'>),
            }))
        ),
  ]);

  const existingById = new Map(liveTemplates.map((t) => [t.id, t]));
  const existingByKey = new Map<string, ProductTemplate>();
  const existingByNameVariant = new Map<string, ProductTemplate[]>();
  for (const t of liveTemplates) {
    const fullKey = normalizeTemplateKey(t.categoryId, t.brandId, t.name, t.variant);
    if (!existingByKey.has(fullKey)) existingByKey.set(fullKey, t);
    const nvKey = normalizeTemplateKey('', '', t.name, t.variant);
    const bucket = existingByNameVariant.get(nvKey);
    if (bucket) bucket.push(t);
    else existingByNameVariant.set(nvKey, [t]);
  }

  const { DEFAULT_PRODUCT_TEMPLATES } = await import('../utils/productTemplates');
  type TemplateBatchOp =
    | { type: 'set'; id: string; data: Record<string, unknown> }
    | { type: 'update'; id: string; data: Record<string, unknown> };
  const ops: TemplateBatchOp[] = [];

  for (const def of DEFAULT_PRODUCT_TEMPLATES) {
    const resolved = resolveTemplateCategoryAndBrand(def, liveCategories, liveBrands);
    const key = normalizeTemplateKey(
      resolved.categoryId,
      resolved.brandId,
      def.name,
      def.variant
    );
    const looseKey = normalizeTemplateKey('', '', def.name, def.variant);
    const looseCandidates = existingByNameVariant.get(looseKey) || [];
    const looseCandidate = looseCandidates.find(
      (c) =>
        !c.brandId ||
        c.brandId === resolved.brandId ||
        normalizeBrandKey(c.brandName || '') === normalizeBrandKey(resolved.brandName)
    );

    const matched =
      existingById.get(def.id) ||
      existingByKey.get(key) ||
      looseCandidate;

    if (matched) {
      const updatePatch: Record<string, unknown> = {};
      const isUserManaged = matched.isCustom === true;
      const targetCatId = clip(resolved.categoryId, 128);
      const targetCatName = clip(resolved.categoryName, 100);

      // Migrate outdated category IDs/names for seeded default templates while preserving
      // custom templates (isCustom: true) and user-edited category choices.
      const isSeededDefaultTemplate =
        !isUserManaged &&
        (matched.id === def.id ||
          !matched.categoryId ||
          matched.categoryId === 'cat_other' ||
          normalizeCategoryKey(matched.categoryName || '') === 'other products');

      if (isSeededDefaultTemplate) {
        if (targetCatId && matched.categoryId !== targetCatId) {
          updatePatch.categoryId = targetCatId;
        }
        if (targetCatName && matched.categoryName !== targetCatName) {
          updatePatch.categoryName = targetCatName;
        }

        const matchedHasUnconfirmed =
          Boolean(matched.hasUnconfirmedPackaging) ||
          /\(Confirm\b/i.test(matched.variant || '') ||
          /\(Confirm\b/i.test(matched.name || '') ||
          Boolean(
            Array.isArray(matched.packagingUnits) &&
              matched.packagingUnits.some((u) => Boolean(u.needsConfirmation))
          );
        const defIsNowConfirmed =
          !def.hasUnconfirmedPackaging &&
          !(def.packagingUnits || []).some((u) => Boolean(u.needsConfirmation));

        if (matchedHasUnconfirmed && defIsNowConfirmed) {
          const nextBaseUnit = clip(def.baseUnit || 'Piece', 40) || 'Piece';
          const nextPackaging = sanitizeTemplatePackaging(def.packagingUnits, nextBaseUnit);
          const nextName = clip(def.name, 180);
          const nextVariant = clip(def.variant, 120);
          const nextDefaultPurchaseUnit = clip(def.defaultPurchaseUnit, 40);
          const nextDefaultSaleUnit = clip(def.defaultSaleUnit, 40);
          const nextBottleSize = clip(def.bottleSize, 40);

          if (nextName && matched.name !== nextName) updatePatch.name = nextName;
          if (matched.variant !== nextVariant) updatePatch.variant = nextVariant;
          if (matched.baseUnit !== nextBaseUnit) updatePatch.baseUnit = nextBaseUnit;
          if ((matched.defaultPurchaseUnit || '') !== nextDefaultPurchaseUnit) {
            updatePatch.defaultPurchaseUnit = nextDefaultPurchaseUnit;
          }
          if ((matched.defaultSaleUnit || '') !== nextDefaultSaleUnit) {
            updatePatch.defaultSaleUnit = nextDefaultSaleUnit;
          }
          updatePatch.packagingUnits = nextPackaging;
          updatePatch.hasUnconfirmedPackaging = false;
          if (nextBottleSize && (matched.bottleSize || '') !== nextBottleSize) {
            updatePatch.bottleSize = nextBottleSize;
          }
          if (def.searchKeywords && def.searchKeywords.length > 0) {
            updatePatch.searchKeywords = sanitizeTemplateKeywords(def.searchKeywords);
          }
        }
      } else {
        if (!matched.categoryId && targetCatId) {
          updatePatch.categoryId = targetCatId;
        }
        if (!matched.categoryName && targetCatName) {
          updatePatch.categoryName = targetCatName;
        }
      }

      if (!matched.brandId && resolved.brandId) {
        updatePatch.brandId = clip(resolved.brandId, 128);
      }
      if ((!matched.brandName || matched.brandName === 'Generic') && resolved.brandName) {
        updatePatch.brandName = clip(resolved.brandName, 100);
      }
      if (
        !isUserManaged &&
        def.searchKeywords &&
        def.searchKeywords.length > 0 &&
        (!matched.searchKeywords || matched.searchKeywords.length === 0) &&
        !('searchKeywords' in updatePatch)
      ) {
        updatePatch.searchKeywords = sanitizeTemplateKeywords(def.searchKeywords);
      }
      if (Object.keys(updatePatch).length > 0) {
        updatePatch.updatedAt = serverTimestamp();
        ops.push({ type: 'update', id: matched.id, data: updatePatch });
        stats.templatesUpdated += 1;
        stats.updatedByCategory[resolved.categoryId] =
          (stats.updatedByCategory[resolved.categoryId] || 0) + 1;
      }
      stats.templatesSkippedExisting += 1;
      stats.skippedByCategory[resolved.categoryId] =
        (stats.skippedByCategory[resolved.categoryId] || 0) + 1;
      continue;
    }

    const createdTemplate: ProductTemplate = {
      id: def.id,
      ownerUid: uid,
      name: def.name,
      categoryId: resolved.categoryId,
      categoryName: resolved.categoryName,
      brandId: resolved.brandId,
      brandName: resolved.brandName,
      variant: def.variant,
      baseUnit: def.baseUnit,
      isActive: true,
      isCustom: false,
    };
    existingById.set(def.id, createdTemplate);
    existingByKey.set(key, createdTemplate);
    const nvBucket = existingByNameVariant.get(looseKey);
    if (nvBucket) nvBucket.push(createdTemplate);
    else existingByNameVariant.set(looseKey, [createdTemplate]);

    ops.push({
      type: 'set',
      id: def.id,
      data: buildProductTemplateWritePayload(uid, {
        ...def,
        categoryId: resolved.categoryId,
        categoryName: resolved.categoryName,
        brandId: resolved.brandId,
        brandName: resolved.brandName,
        isActive: true,
        isCustom: false,
      }),
    });
    stats.templatesAdded += 1;
    stats.addedByCategory[resolved.categoryId] =
      (stats.addedByCategory[resolved.categoryId] || 0) + 1;
  }

  if (ops.length > 0) {
    const CHUNK_SIZE = 350;
    for (let i = 0; i < ops.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = ops.slice(i, i + CHUNK_SIZE);
      for (const op of chunk) {
        const ref = shopDoc(uid, 'productTemplates', op.id);
        if (op.type === 'set') batch.set(ref, op.data);
        else batch.update(ref, op.data);
      }
      await batch.commit();
    }
  }

  if (typeof window !== 'undefined') {
    window.localStorage.setItem(storageKey, '1');
  }
  return stats;
}

export async function ensureDefaultProductTemplates(
  uid: string,
  existingTemplates?: ProductTemplate[],
  existingCategories?: Category[],
  existingBrands?: Brand[]
): Promise<void> {
  try {
    await runDefaultProductTemplatesSync(
      uid,
      existingTemplates,
      existingCategories,
      existingBrands
    );
  } catch (err) {
    console.warn('Default product templates backfill skipped:', err);
  }
}
