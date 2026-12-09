import {
  collection,
  getDocs,
  limit,
  orderBy,
  query,
  startAfter,
  where,
  type DocumentData,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import type {
  Category,
  OriginType,
  Product,
  ProductPackagingUnit,
  ProductTemplate,
  StaffCatalogItem,
  StaffPackagingOption,
} from '../types/shop';
import { roundMoneyUp } from '../utils/formatters';
import { getEffectiveBaseUnit } from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';

export interface ProductSearchIndex {
  nameLower: string;
  brandLower: string;
  categoryLower: string;
  combined: string;
  nameWords: string[];
}

export interface SearchableProductItem {
  id: string;
  name: string;
  brandId?: string;
  brandName: string;
  categoryId?: string;
  categoryName: string;
  categoryDescription?: string;
  variant?: string;
  searchKeywords?: string[];
  salePrice: number;
  wholesalePrice?: number;
  purchasePrice?: number;
  currentStock: number;
  unit: string;
  baseUnit: string;
  packagingUnits?: Array<ProductPackagingUnit | StaffPackagingOption>;
  originType?: OriginType;
  bottleSize?: string;
  storageLocation?: string;
  isReturnable?: boolean;
  returnableUnitName?: string;
  depositPerReturnable?: number;
  isActive: boolean;
  _searchIdx?: ProductSearchIndex;
}

export interface ProductSearchResult {
  item: SearchableProductItem;
  score: number;
}

export interface HighlightSegment {
  text: string;
  match: boolean;
}

const WORD_SPLIT_REGEX = /[\s\-_/]+/;
const MULTI_SPACE_REGEX = /\s+/g;
const PRODUCT_NAME_COLLATOR = new Intl.Collator();
const MAX_RECENT_COMPILED_CATALOGS = 4;

interface CachedProductQueryEntry {
  normalizedQuery: string;
  tokens: string[];
  candidateIndices: number[];
  results: ProductSearchResult[] | null;
}

interface CompiledCatalogIndex {
  activeItems: SearchableProductItem[];
  activeIndices: ProductSearchIndex[];
  recentQueries: CachedProductQueryEntry[];
}

export interface ProductSearchPerfStats {
  indexBuilds: number;
  compiledCatalogRebuilds: number;
  compiledIndexReuses: number;
  candidateCacheHits: number;
}

const searchPerfStats: ProductSearchPerfStats = {
  indexBuilds: 0,
  compiledCatalogRebuilds: 0,
  compiledIndexReuses: 0,
  candidateCacheHits: 0,
};

export function getProductSearchPerfStats(): ProductSearchPerfStats {
  return { ...searchPerfStats };
}

export function resetProductSearchPerfStats(): void {
  searchPerfStats.indexBuilds = 0;
  searchPerfStats.compiledCatalogRebuilds = 0;
  searchPerfStats.compiledIndexReuses = 0;
  searchPerfStats.candidateCacheHits = 0;
}

const compiledCatalogCache = new WeakMap<SearchableProductItem[], CompiledCatalogIndex>();
const itemSearchIndexCache = new WeakMap<SearchableProductItem, ProductSearchIndex>();
const recentCompiledCatalogs: CompiledCatalogIndex[] = [];

function normalizeSearchValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (!trimmed) return '';
  const lower = trimmed.toLowerCase();
  return lower.indexOf('  ') === -1 && lower.indexOf('\t') === -1 && lower.indexOf('\n') === -1
    ? lower
    : lower.replace(MULTI_SPACE_REGEX, ' ');
}

function normalizeSearchKeywords(keywords: unknown): string[] {
  if (!Array.isArray(keywords) || keywords.length === 0) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (let i = 0; i < keywords.length; i += 1) {
    const kw = normalizeSearchValue(keywords[i]);
    if (!kw || seen.has(kw)) continue;
    seen.add(kw);
    normalized.push(kw);
  }
  return normalized;
}

function recordRecentCompiledCatalog(compiled: CompiledCatalogIndex): void {
  const existingPos = recentCompiledCatalogs.indexOf(compiled);
  if (existingPos !== -1) {
    recentCompiledCatalogs.splice(existingPos, 1);
  } else if (recentCompiledCatalogs.length >= MAX_RECENT_COMPILED_CATALOGS) {
    recentCompiledCatalogs.shift();
  }
  recentCompiledCatalogs.push(compiled);
}

function getOrCreateItemIndex(item: SearchableProductItem): ProductSearchIndex {
  if (item._searchIdx) return item._searchIdx;
  const cached = itemSearchIndexCache.get(item);
  if (cached) return cached;
  const built = buildProductSearchIndex({
    name: item.name,
    brandName: item.brandName,
    categoryName: item.categoryName,
    originType: item.originType,
    bottleSize: item.bottleSize,
    storageLocation: item.storageLocation,
    variant: item.variant,
    searchKeywords: item.searchKeywords,
    categoryDescription: item.categoryDescription,
  });
  itemSearchIndexCache.set(item, built);
  return built;
}

function tryReuseCompiledCatalog(activeItems: SearchableProductItem[]): CompiledCatalogIndex | null {
  for (let c = recentCompiledCatalogs.length - 1; c >= 0; c -= 1) {
    const prev = recentCompiledCatalogs[c];
    if (prev.activeItems.length !== activeItems.length) continue;

    let sameTopology = true;
    let allItemsIdentical = true;
    for (let i = 0; i < activeItems.length; i += 1) {
      const nextItem = activeItems[i];
      const prevItem = prev.activeItems[i];
      if (nextItem.id !== prevItem.id) {
        sameTopology = false;
        break;
      }
      if (nextItem !== prevItem) {
        allItemsIdentical = false;
        const nextIdx = nextItem._searchIdx ?? itemSearchIndexCache.get(nextItem);
        if (!nextIdx || nextIdx !== prev.activeIndices[i]) {
          sameTopology = false;
          break;
        }
      }
    }

    if (!sameTopology) continue;

    if (allItemsIdentical) {
      return prev;
    }

    searchPerfStats.compiledIndexReuses += 1;
    const reused: CompiledCatalogIndex = {
      activeItems,
      activeIndices: prev.activeIndices,
      recentQueries: prev.recentQueries.map((entry) => ({
        normalizedQuery: entry.normalizedQuery,
        tokens: entry.tokens,
        candidateIndices: entry.candidateIndices,
        results: null,
      })),
    };
    recentCompiledCatalogs[c] = reused;
    return reused;
  }
  return null;
}

function getCompiledCatalog(items: SearchableProductItem[]): CompiledCatalogIndex {
  const existing = compiledCatalogCache.get(items);
  if (existing) return existing;

  const activeItems: SearchableProductItem[] = [];
  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.isActive === false) continue;
    activeItems.push(item);
  }

  const reused = tryReuseCompiledCatalog(activeItems);
  if (reused) {
    compiledCatalogCache.set(items, reused);
    return reused;
  }

  const activeIndices: ProductSearchIndex[] = new Array(activeItems.length);
  for (let i = 0; i < activeItems.length; i += 1) {
    activeIndices[i] = getOrCreateItemIndex(activeItems[i]);
  }

  searchPerfStats.compiledCatalogRebuilds += 1;
  const compiled: CompiledCatalogIndex = {
    activeItems,
    activeIndices,
    recentQueries: [],
  };
  compiledCatalogCache.set(items, compiled);
  recordRecentCompiledCatalog(compiled);
  return compiled;
}

function buildProductSearchIndex(fields: {
  name: string;
  brandName: string;
  categoryName: string;
  originType?: string;
  bottleSize?: string;
  storageLocation?: string;
  variant?: string;
  searchKeywords?: string[];
  categoryDescription?: string;
}): ProductSearchIndex {
  searchPerfStats.indexBuilds += 1;
  const nameLower = normalizeSearchValue(fields.name);
  const brandLower = normalizeSearchValue(fields.brandName);
  const categoryLower = normalizeSearchValue(fields.categoryName);
  const originLower = normalizeSearchValue(fields.originType);
  const sizeLower = normalizeSearchValue(fields.bottleSize);
  const locLower = normalizeSearchValue(fields.storageLocation);
  const variantLower = normalizeSearchValue(fields.variant);
  const keywordsNormalized = normalizeSearchKeywords(fields.searchKeywords);
  const categoryDescLower = normalizeSearchValue(fields.categoryDescription);

  let combined = nameLower;
  if (brandLower) combined = combined ? `${combined} ${brandLower}` : brandLower;
  if (categoryLower) combined = combined ? `${combined} ${categoryLower}` : categoryLower;
  if (originLower) combined = combined ? `${combined} ${originLower}` : originLower;
  if (sizeLower) combined = combined ? `${combined} ${sizeLower}` : sizeLower;
  if (locLower) combined = combined ? `${combined} ${locLower}` : locLower;
  if (variantLower) combined = combined ? `${combined} ${variantLower}` : variantLower;
  for (let i = 0; i < keywordsNormalized.length; i += 1) {
    const kw = keywordsNormalized[i];
    combined = combined ? `${combined} ${kw}` : kw;
  }
  if (categoryDescLower) combined = combined ? `${combined} ${categoryDescLower}` : categoryDescLower;

  return {
    nameLower,
    brandLower,
    categoryLower,
    combined,
    nameWords: nameLower ? nameLower.split(WORD_SPLIT_REGEX).filter(Boolean) : [],
  };
}

export function mapProductsToSearchable(
  products: Product[],
  enrichment?: {
    categories?: Category[];
    productTemplates?: ProductTemplate[];
  }
): SearchableProductItem[] {
  const categoryDescById = new Map<string, string>();
  const categoryDescByName = new Map<string, string>();
  if (enrichment?.categories) {
    for (const cat of enrichment.categories) {
      const desc = typeof cat?.description === 'string' ? cat.description.trim() : '';
      if (!desc) continue;
      if (typeof cat.id === 'string' && cat.id) categoryDescById.set(cat.id, desc);
      if (typeof cat.name === 'string') {
        const catNameLower = cat.name.trim().toLowerCase();
        if (catNameLower) categoryDescByName.set(catNameLower, desc);
      }
    }
  }

  const templateByKey = new Map<string, ProductTemplate>();
  const templateByName = new Map<string, ProductTemplate>();
  if (enrichment?.productTemplates) {
    for (const tpl of enrichment.productTemplates) {
      const cleanName = typeof tpl?.name === 'string' ? tpl.name.trim().toLowerCase() : '';
      if (!cleanName) continue;
      const tplCatId = typeof tpl.categoryId === 'string' ? tpl.categoryId.trim() : '';
      const tplBrandId = typeof tpl.brandId === 'string' ? tpl.brandId.trim() : '';
      const key = `${tplCatId}::${tplBrandId}::${cleanName}`;
      templateByKey.set(key, tpl);
      if (!templateByName.has(cleanName)) {
        templateByName.set(cleanName, tpl);
      }
    }
  }

  const hasCategoryDescs = categoryDescById.size > 0 || categoryDescByName.size > 0;
  const hasTemplates = templateByKey.size > 0 || templateByName.size > 0;

  return products.map((p) => {
    const baseUnit = getEffectiveBaseUnit(p);
    const name = typeof p.name === 'string' ? p.name : '';
    const brandId = typeof p.brandId === 'string' ? p.brandId : '';
    const brandName = typeof p.brandName === 'string' ? p.brandName : '';
    const categoryId = typeof p.categoryId === 'string' ? p.categoryId : '';
    const categoryName = typeof p.categoryName === 'string' ? p.categoryName : '';
    const originType = typeof p.originType === 'string' ? (p.originType as OriginType) : '';
    const bottleSize = typeof p.bottleSize === 'string' ? p.bottleSize : '';
    const storageLocation = typeof p.storageLocation === 'string' ? p.storageLocation : '';

    let categoryDescription: string | undefined;
    if (hasCategoryDescs) {
      categoryDescription =
        categoryDescById.get(categoryId) ||
        categoryDescByName.get(categoryName.trim().toLowerCase()) ||
        undefined;
    }

    let matchedTemplate: ProductTemplate | undefined;
    if (hasTemplates) {
      const cleanName = name.trim().toLowerCase();
      if (cleanName) {
        matchedTemplate =
          templateByKey.get(`${categoryId.trim()}::${brandId.trim()}::${cleanName}`) ||
          templateByName.get(cleanName);
      }
    }

    const variant =
      typeof matchedTemplate?.variant === 'string'
        ? matchedTemplate.variant.trim() || undefined
        : undefined;
    const rawKeywords = Array.isArray(matchedTemplate?.searchKeywords)
      ? matchedTemplate.searchKeywords
          .filter((k): k is string => typeof k === 'string')
          .map((k) => k.trim())
          .filter(Boolean)
      : undefined;
    const searchKeywords = rawKeywords && rawKeywords.length > 0 ? rawKeywords : undefined;

    return {
      id: p.id,
      name,
      brandId,
      brandName,
      categoryId,
      categoryName,
      categoryDescription,
      variant,
      searchKeywords,
      salePrice: Math.max(0, roundMoneyUp(p.salePrice ?? 0)),
      wholesalePrice: Math.max(0, roundMoneyUp(p.wholesalePrice ?? 0)),
      purchasePrice: p.purchasePrice,
      currentStock: p.currentStock,
      unit: baseUnit,
      baseUnit,
      packagingUnits: Array.isArray(p.packagingUnits) ? p.packagingUnits : [],
      originType,
      bottleSize,
      storageLocation,
      isReturnable: Boolean(p.isReturnable),
      returnableUnitName: typeof p.returnableUnitName === 'string' ? p.returnableUnitName : '',
      depositPerReturnable: Math.max(0, roundMoneyUp(p.depositPerReturnable ?? 0)),
      isActive: p.isActive !== false,
      _searchIdx: buildProductSearchIndex({
        name,
        brandName,
        categoryName,
        originType,
        bottleSize,
        storageLocation,
        variant,
        searchKeywords,
        categoryDescription,
      }),
    };
  });
}

export function mapStaffCatalogToSearchable(catalog: StaffCatalogItem[]): SearchableProductItem[] {
  return catalog.map((c) => {
    const baseUnit = getEffectiveBaseUnit(c);
    const name = typeof c.name === 'string' ? c.name : '';
    const brandName = typeof c.brandName === 'string' ? c.brandName : '';
    const categoryName = typeof c.categoryName === 'string' ? c.categoryName : '';
    const originType = typeof c.originType === 'string' ? (c.originType as OriginType) : '';
    const bottleSize = typeof c.bottleSize === 'string' ? c.bottleSize : '';
    const storageLocation = typeof c.storageLocation === 'string' ? c.storageLocation : '';
    const ext = c as StaffCatalogItem & {
      variant?: unknown;
      searchKeywords?: unknown;
      categoryDescription?: unknown;
    };
    const variant =
      typeof ext.variant === 'string' ? ext.variant.trim() || undefined : undefined;
    const categoryDescription =
      typeof ext.categoryDescription === 'string'
        ? ext.categoryDescription.trim() || undefined
        : undefined;
    const rawKeywords = Array.isArray(ext.searchKeywords)
      ? ext.searchKeywords
          .filter((k): k is string => typeof k === 'string')
          .map((k) => k.trim())
          .filter(Boolean)
      : undefined;
    const searchKeywords = rawKeywords && rawKeywords.length > 0 ? rawKeywords : undefined;

    return {
      id: c.productId,
      name,
      brandName,
      categoryName,
      categoryDescription,
      variant,
      searchKeywords,
      salePrice: Math.max(0, roundMoneyUp(c.salePrice ?? 0)),
      wholesalePrice: Math.max(0, roundMoneyUp(c.wholesalePrice ?? 0)),
      currentStock: c.currentStock,
      unit: baseUnit,
      baseUnit,
      packagingUnits: Array.isArray(c.packagingUnits) ? c.packagingUnits : [],
      originType,
      bottleSize,
      storageLocation,
      isReturnable: Boolean(c.isReturnable),
      returnableUnitName: typeof c.returnableUnitName === 'string' ? c.returnableUnitName : '',
      depositPerReturnable: Math.max(0, roundMoneyUp(c.depositPerReturnable ?? 0)),
      isActive: c.isActive !== false,
      _searchIdx: buildProductSearchIndex({
        name,
        brandName,
        categoryName,
        originType,
        bottleSize,
        storageLocation,
        variant,
        searchKeywords,
        categoryDescription,
      }),
    };
  });
}

function haveSamePackagingArray(
  pkgsA: Array<ProductPackagingUnit | StaffPackagingOption> | undefined,
  pkgsB: Array<ProductPackagingUnit | StaffPackagingOption> | undefined
): boolean {
  const listA = Array.isArray(pkgsA) ? pkgsA : [];
  const listB = Array.isArray(pkgsB) ? pkgsB : [];
  if (listA.length !== listB.length) return false;
  for (let i = 0; i < listA.length; i += 1) {
    const u = listA[i];
    const v = listB[i];
    if (
      !u ||
      !v ||
      u.unitName !== v.unitName ||
      u.conversionQty !== v.conversionQty ||
      (u.containsQty ?? 0) !== (v.containsQty ?? 0) ||
      (u.parentUnitName || '') !== (v.parentUnitName || '') ||
      Boolean(u.allowSale) !== Boolean(v.allowSale) ||
      Boolean('allowPurchase' in u ? u.allowPurchase : false) !== Boolean('allowPurchase' in v ? v.allowPurchase : false) ||
      u.salePrice !== v.salePrice ||
      u.wholesalePrice !== v.wholesalePrice ||
      ('purchasePrice' in u ? u.purchasePrice : undefined) !== ('purchasePrice' in v ? v.purchasePrice : undefined) ||
      Boolean(u.isDefaultSale) !== Boolean(v.isDefaultSale)
    ) {
      return false;
    }
  }
  return true;
}

export function haveSameProductSearchMetadata(a: Product, b: Product): boolean {
  if (
    a.name !== b.name ||
    (a.brandId || '') !== (b.brandId || '') ||
    (a.brandName || '') !== (b.brandName || '') ||
    (a.categoryId || '') !== (b.categoryId || '') ||
    (a.categoryName || '') !== (b.categoryName || '') ||
    a.salePrice !== b.salePrice ||
    (a.wholesalePrice ?? 0) !== (b.wholesalePrice ?? 0) ||
    a.purchasePrice !== b.purchasePrice ||
    a.unit !== b.unit ||
    (a.baseUnit || '') !== (b.baseUnit || '') ||
    (a.originType || '') !== (b.originType || '') ||
    (a.bottleSize || '') !== (b.bottleSize || '') ||
    (a.storageLocation || '') !== (b.storageLocation || '') ||
    Boolean(a.isReturnable) !== Boolean(b.isReturnable) ||
    (a.returnableUnitName || '') !== (b.returnableUnitName || '') ||
    (a.depositPerReturnable ?? 0) !== (b.depositPerReturnable ?? 0) ||
    (a.isActive !== false) !== (b.isActive !== false)
  ) {
    return false;
  }
  return haveSamePackagingArray(a.packagingUnits, b.packagingUnits);
}

export function haveSameStaffCatalogSearchMetadata(a: StaffCatalogItem, b: StaffCatalogItem): boolean {
  if (
    a.productId !== b.productId ||
    a.name !== b.name ||
    (a.brandName || '') !== (b.brandName || '') ||
    (a.categoryName || '') !== (b.categoryName || '') ||
    a.salePrice !== b.salePrice ||
    (a.wholesalePrice ?? 0) !== (b.wholesalePrice ?? 0) ||
    a.unit !== b.unit ||
    (a.baseUnit || '') !== (b.baseUnit || '') ||
    (a.originType || '') !== (b.originType || '') ||
    (a.bottleSize || '') !== (b.bottleSize || '') ||
    (a.storageLocation || '') !== (b.storageLocation || '') ||
    Boolean(a.isReturnable) !== Boolean(b.isReturnable) ||
    (a.returnableUnitName || '') !== (b.returnableUnitName || '') ||
    (a.depositPerReturnable ?? 0) !== (b.depositPerReturnable ?? 0) ||
    (a.isActive !== false) !== (b.isActive !== false)
  ) {
    return false;
  }
  return haveSamePackagingArray(a.packagingUnits, b.packagingUnits);
}

export interface SearchableProductsReconcileState {
  categories?: Category[];
  productTemplates?: ProductTemplate[];
  includeInactive: boolean;
  byId: Map<string, { source: Product; item: SearchableProductItem }>;
  items: SearchableProductItem[];
}

/**
 * Incrementally updates SearchableProductItem[] when products change.
 * Reuses untouched items by reference and updates stock-only changes without
 * rebuilding ProductSearchIndex strings or calling mapProductsToSearchable across the full catalog.
 */
export function reconcileSearchableProducts(
  products: Product[],
  enrichment: {
    categories?: Category[];
    productTemplates?: ProductTemplate[];
  } | undefined,
  prevState: SearchableProductsReconcileState | null,
  options?: { includeInactive?: boolean }
): SearchableProductsReconcileState {
  const includeInactive = Boolean(options?.includeInactive);
  const categories = enrichment?.categories;
  const productTemplates = enrichment?.productTemplates;

  if (
    prevState &&
    prevState.includeInactive === includeInactive &&
    prevState.categories === categories &&
    prevState.productTemplates === productTemplates
  ) {
    const nextItems: SearchableProductItem[] = [];
    const dirtyProducts: Product[] = [];
    const dirtySlots: number[] = [];
    const nextById = new Map<string, { source: Product; item: SearchableProductItem }>();
    let anyChanged = false;

    for (let i = 0; i < products.length; i += 1) {
      const p = products[i];
      if (!includeInactive && p.isActive === false) continue;

      const cached = prevState.byId.get(p.id);
      const slot = nextItems.length;
      if (cached && haveSameProductSearchMetadata(cached.source, p)) {
        if (cached.source.currentStock === p.currentStock) {
          nextItems.push(cached.item);
          nextById.set(p.id, { source: p, item: cached.item });
          if (slot >= prevState.items.length || prevState.items[slot] !== cached.item) {
            anyChanged = true;
          }
        } else {
          const updatedItem: SearchableProductItem = {
            ...cached.item,
            currentStock: p.currentStock,
          };
          nextItems.push(updatedItem);
          nextById.set(p.id, { source: p, item: updatedItem });
          anyChanged = true;
        }
      } else {
        dirtyProducts.push(p);
        dirtySlots.push(slot);
        nextItems.push(null as unknown as SearchableProductItem);
        anyChanged = true;
      }
    }

    if (!anyChanged && nextItems.length === prevState.items.length) {
      return prevState;
    }

    if (dirtyProducts.length > 0) {
      const builtDirty = mapProductsToSearchable(dirtyProducts, enrichment);
      for (let j = 0; j < dirtySlots.length; j += 1) {
        const slot = dirtySlots[j];
        const built = builtDirty[j];
        nextItems[slot] = built;
        nextById.set(dirtyProducts[j].id, { source: dirtyProducts[j], item: built });
      }
    }

    return {
      categories,
      productTemplates,
      includeInactive,
      byId: nextById,
      items: nextItems,
    };
  }

  const targetProducts = includeInactive
    ? products
    : products.filter((p) => p.isActive !== false);
  const items = mapProductsToSearchable(targetProducts, enrichment);
  const byId = new Map<string, { source: Product; item: SearchableProductItem }>();
  for (let i = 0; i < targetProducts.length; i += 1) {
    const p = targetProducts[i];
    const item = items[i];
    if (p && item) {
      byId.set(p.id, { source: p, item });
    }
  }
  return {
    categories,
    productTemplates,
    includeInactive,
    byId,
    items,
  };
}

export interface SearchableStaffReconcileState {
  includeInactive: boolean;
  byId: Map<string, { source: StaffCatalogItem; item: SearchableProductItem }>;
  items: SearchableProductItem[];
}

/**
 * Incrementally updates SearchableProductItem[] for Staff POS catalog items so
 * stock updates after offline/online sales do not rebuild search indexes across the entire catalog.
 */
export function reconcileSearchableStaffCatalog(
  catalog: StaffCatalogItem[],
  prevState: SearchableStaffReconcileState | null,
  options?: { includeInactive?: boolean }
): SearchableStaffReconcileState {
  const includeInactive = Boolean(options?.includeInactive);

  if (prevState && prevState.includeInactive === includeInactive) {
    const nextItems: SearchableProductItem[] = [];
    const dirtyEntries: StaffCatalogItem[] = [];
    const dirtySlots: number[] = [];
    const nextById = new Map<string, { source: StaffCatalogItem; item: SearchableProductItem }>();
    let anyChanged = false;

    for (let i = 0; i < catalog.length; i += 1) {
      const entry = catalog[i];
      if (!includeInactive && entry.isActive === false) continue;

      const cached = prevState.byId.get(entry.productId);
      const slot = nextItems.length;
      if (cached && haveSameStaffCatalogSearchMetadata(cached.source, entry)) {
        if (cached.source.currentStock === entry.currentStock) {
          nextItems.push(cached.item);
          nextById.set(entry.productId, { source: entry, item: cached.item });
          if (slot >= prevState.items.length || prevState.items[slot] !== cached.item) {
            anyChanged = true;
          }
        } else {
          const updatedItem: SearchableProductItem = {
            ...cached.item,
            currentStock: entry.currentStock,
          };
          nextItems.push(updatedItem);
          nextById.set(entry.productId, { source: entry, item: updatedItem });
          anyChanged = true;
        }
      } else {
        dirtyEntries.push(entry);
        dirtySlots.push(slot);
        nextItems.push(null as unknown as SearchableProductItem);
        anyChanged = true;
      }
    }

    if (!anyChanged && nextItems.length === prevState.items.length) {
      return prevState;
    }

    if (dirtyEntries.length > 0) {
      const builtDirty = mapStaffCatalogToSearchable(dirtyEntries);
      for (let j = 0; j < dirtySlots.length; j += 1) {
        const slot = dirtySlots[j];
        const built = builtDirty[j];
        nextItems[slot] = built;
        nextById.set(dirtyEntries[j].productId, { source: dirtyEntries[j], item: built });
      }
    }

    return {
      includeInactive,
      byId: nextById,
      items: nextItems,
    };
  }

  const targetEntries = includeInactive
    ? catalog
    : catalog.filter((c) => c.isActive !== false);
  const items = mapStaffCatalogToSearchable(targetEntries);
  const byId = new Map<string, { source: StaffCatalogItem; item: SearchableProductItem }>();
  for (let i = 0; i < targetEntries.length; i += 1) {
    const entry = targetEntries[i];
    const item = items[i];
    if (entry && item) {
      byId.set(entry.productId, { source: entry, item });
    }
  }
  return {
    includeInactive,
    byId,
    items,
  };
}

export function normalizeSearchTokens(rawQuery: string): string[] {
  const normalized = rawQuery.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!normalized) return [];
  return normalized.split(' ').filter(Boolean);
}

export interface PaginatedProductsPage {
  items: SearchableProductItem[];
  lastDoc: QueryDocumentSnapshot<DocumentData> | null;
  hasMore: boolean;
}

/**
 * Cursor-paginated (`startAfter`) Firestore product query using existing
 * composite indexes (`products`: [ownerUid, name], `staffCatalog`: [allowedStaffUids, isActive, name]).
 */
export async function queryProductsPageFromDatabase(params: {
  shopId: string;
  role: 'owner' | 'sales_staff';
  authUid?: string;
  pageSize?: number;
  afterDoc?: QueryDocumentSnapshot<DocumentData> | null;
  includeInactive?: boolean;
}): Promise<PaginatedProductsPage> {
  const pageSize = Math.min(Math.max(params.pageSize ?? 200, 1), 1000);
  if (params.role === 'owner') {
    const q = params.afterDoc
      ? query(
          collection(db, 'shops', params.shopId, 'products'),
          where('ownerUid', '==', params.shopId),
          orderBy('name', 'asc'),
          startAfter(params.afterDoc),
          limit(pageSize + 1)
        )
      : query(
          collection(db, 'shops', params.shopId, 'products'),
          where('ownerUid', '==', params.shopId),
          orderBy('name', 'asc'),
          limit(pageSize + 1)
        );
    const snap = await getDocs(q);
    const hasMore = snap.docs.length > pageSize;
    const docsSlice = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
    const mapped = mapProductsToSearchable(
      docsSlice.map((d) => ({ id: d.id, ...(d.data() as Omit<Product, 'id'>) }))
    );
    return {
      items: params.includeInactive ? mapped : mapped.filter((item) => item.isActive !== false),
      lastDoc: docsSlice.length > 0 ? docsSlice[docsSlice.length - 1] : null,
      hasMore,
    };
  }

  if (!params.authUid) {
    return { items: [], lastDoc: null, hasMore: false };
  }
  const q = params.afterDoc
    ? query(
        collection(db, 'shops', params.shopId, 'staffCatalog'),
        where('allowedStaffUids', 'array-contains', params.authUid),
        where('isActive', '==', true),
        orderBy('name', 'asc'),
        startAfter(params.afterDoc),
        limit(pageSize + 1)
      )
    : query(
        collection(db, 'shops', params.shopId, 'staffCatalog'),
        where('allowedStaffUids', 'array-contains', params.authUid),
        where('isActive', '==', true),
        orderBy('name', 'asc'),
        limit(pageSize + 1)
      );
  const snap = await getDocs(q);
  const hasMore = snap.docs.length > pageSize;
  const docsSlice = hasMore ? snap.docs.slice(0, pageSize) : snap.docs;
  const mapped = mapStaffCatalogToSearchable(
    docsSlice.map((d) => ({ id: d.id, ...(d.data() as Omit<StaffCatalogItem, 'id'>) }))
  );
  return {
    items: params.includeInactive ? mapped : mapped.filter((item) => item.isActive !== false),
    lastDoc: docsSlice.length > 0 ? docsSlice[docsSlice.length - 1] : null,
    hasMore,
  };
}

/**
 * Direct Firestore query helper for large catalogs when caller needs a fresh
 * bounded slice from the database without composite index dependencies.
 */
export async function queryProductsFromDatabase(params: {
  shopId: string;
  role: 'owner' | 'sales_staff';
  authUid?: string;
  maxDocs?: number;
  includeInactive?: boolean;
}): Promise<SearchableProductItem[]> {
  const maxDocs = Math.min(Math.max(params.maxDocs ?? 500, 1), 2000);
  if (params.role === 'owner') {
    const q = query(
      collection(db, 'shops', params.shopId, 'products'),
      where('ownerUid', '==', params.shopId),
      limit(maxDocs)
    );
    const snap = await getDocs(q);
    const mapped = mapProductsToSearchable(
      snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<Product, 'id'>) }))
    );
    return params.includeInactive ? mapped : mapped.filter((item) => item.isActive !== false);
  }

  if (!params.authUid) return [];
  const q = query(
    collection(db, 'shops', params.shopId, 'staffCatalog'),
    where('allowedStaffUids', 'array-contains', params.authUid),
    limit(maxDocs)
  );
  const snap = await getDocs(q);
  const mapped = mapStaffCatalogToSearchable(
    snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<StaffCatalogItem, 'id'>) }))
  );
  return params.includeInactive ? mapped : mapped.filter((item) => item.isActive !== false);
}

function isCachedTokenSuperset(cachedTokens: string[], queryTokens: string[]): boolean {
  for (let i = 0; i < cachedTokens.length; i += 1) {
    const ct = cachedTokens[i];
    let covered = false;
    for (let j = 0; j < queryTokens.length; j += 1) {
      if (queryTokens[j].includes(ct)) {
        covered = true;
        break;
      }
    }
    if (!covered) return false;
  }
  return true;
}

export function searchProductsCatalog(
  items: SearchableProductItem[],
  rawQuery: string
): ProductSearchResult[] {
  const tokens = normalizeSearchTokens(rawQuery);
  if (tokens.length === 0) {
    return [];
  }

  const stopTimer = startPerfTimer();
  const normalizedQuery = tokens.join(' ');
  const compiled = getCompiledCatalog(items);
  const { activeItems, activeIndices, recentQueries } = compiled;

  // Reuse cached exact result or narrow scan set when extending a recent query prefix / token superset
  let narrowSource: number[] | null = null;
  let exactCandidateEntry: CachedProductQueryEntry | null = null;
  let bestCandidateCount = Infinity;
  for (let q = 0; q < recentQueries.length; q += 1) {
    const cached = recentQueries[q];
    if (cached.normalizedQuery === normalizedQuery) {
      if (cached.results !== null) {
        if (items.length >= 25) {
          recordPerfMetric('catalog_search', 'search_products', stopTimer(), {
            catalogSize: items.length,
            matchCount: cached.results.length,
          });
        }
        return cached.results;
      }
      // Stock changed while catalog text metadata stayed intact: rescore matched candidates only
      searchPerfStats.candidateCacheHits += 1;
      narrowSource = cached.candidateIndices;
      exactCandidateEntry = cached;
      break;
    }
    if (
      cached.candidateIndices.length < bestCandidateCount &&
      (normalizedQuery.startsWith(cached.normalizedQuery) ||
        isCachedTokenSuperset(cached.tokens, tokens))
    ) {
      bestCandidateCount = cached.candidateIndices.length;
      narrowSource = cached.candidateIndices;
    }
  }

  const results: ProductSearchResult[] = [];
  const matchedIndices: number[] = [];
  const tokenCount = tokens.length;
  const loopLen = narrowSource ? narrowSource.length : activeItems.length;

  if (tokenCount === 1) {
    const token = tokens[0];
    for (let pos = 0; pos < loopLen; pos += 1) {
      const idxPos = narrowSource ? narrowSource[pos] : pos;
      const idx = activeIndices[idxPos];
      if (exactCandidateEntry === null && !idx.combined.includes(token)) {
        continue;
      }

      const item = activeItems[idxPos];
      const { nameLower, brandLower, categoryLower, nameWords } = idx;
      let score: number;

      if (nameLower === token) {
        score = 200;
      } else if (nameLower.startsWith(token)) {
        score = 125;
      } else if (nameLower.includes(token)) {
        let wordStarts = false;
        for (let w = 0; w < nameWords.length; w += 1) {
          if (nameWords[w].startsWith(token)) {
            wordStarts = true;
            break;
          }
        }
        score = wordStarts ? 77 : 63;
      } else if (brandLower.startsWith(token)) {
        score = 20;
      } else if (brandLower.includes(token)) {
        score = 14;
      } else if (categoryLower.startsWith(token)) {
        score = 12;
      } else {
        score = 8;
      }

      if (item.currentStock > 0) score += 5;

      if (exactCandidateEntry === null) {
        matchedIndices.push(idxPos);
      }
      results.push({ item, score });
    }
  } else {
    for (let pos = 0; pos < loopLen; pos += 1) {
      const idxPos = narrowSource ? narrowSource[pos] : pos;
      const idx = activeIndices[idxPos];
      if (exactCandidateEntry === null) {
        const combined = idx.combined;
        let allMatched = true;
        for (let t = 0; t < tokenCount; t += 1) {
          if (!combined.includes(tokens[t])) {
            allMatched = false;
            break;
          }
        }
        if (!allMatched) continue;
      }

      const item = activeItems[idxPos];
      const { nameLower, brandLower, categoryLower, nameWords } = idx;
      let score = 0;

      for (let t = 0; t < tokenCount; t += 1) {
        const token = tokens[t];
        if (nameLower === token) {
          score += 80;
        } else if (nameLower.startsWith(token)) {
          score += 55;
        } else if (nameLower.includes(token)) {
          let wordStarts = false;
          for (let w = 0; w < nameWords.length; w += 1) {
            if (nameWords[w].startsWith(token)) {
              wordStarts = true;
              break;
            }
          }
          score += wordStarts ? 42 : 28;
        } else if (brandLower.startsWith(token)) {
          score += 20;
        } else if (brandLower.includes(token)) {
          score += 14;
        } else if (categoryLower.startsWith(token)) {
          score += 12;
        } else {
          score += 8;
        }
      }

      if (nameLower === normalizedQuery) score += 120;
      else if (nameLower.startsWith(normalizedQuery)) score += 70;
      else if (nameLower.includes(normalizedQuery)) score += 35;

      // Slightly favor in-stock products at equal relevance so sellable items rank first
      if (item.currentStock > 0) score += 5;

      if (exactCandidateEntry === null) {
        matchedIndices.push(idxPos);
      }
      results.push({ item, score });
    }
  }

  if (results.length > 1) {
    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const aInStock = a.item.currentStock > 0;
      const bInStock = b.item.currentStock > 0;
      if (bInStock !== aInStock) {
        return bInStock ? 1 : -1;
      }
      const aName = typeof a.item.name === 'string' ? a.item.name : '';
      const bName = typeof b.item.name === 'string' ? b.item.name : '';
      if (aName === bName) return 0;
      return PRODUCT_NAME_COLLATOR.compare(aName, bName);
    });
  }

  if (exactCandidateEntry !== null) {
    exactCandidateEntry.results = results;
  } else {
    if (recentQueries.length >= 6) {
      recentQueries.shift();
    }
    recentQueries.push({
      normalizedQuery,
      tokens,
      candidateIndices: matchedIndices,
      results,
    });
  }

  if (items.length >= 25) {
    recordPerfMetric('catalog_search', 'search_products', stopTimer(), {
      catalogSize: items.length,
      matchCount: results.length,
    });
  }

  return results;
}

export function getHighlightSegments(text: string, rawQuery: string): HighlightSegment[] {
  if (!text) return [{ text: '', match: false }];
  const tokens = Array.from(new Set(normalizeSearchTokens(rawQuery))).sort(
    (a, b) => b.length - a.length
  );
  if (tokens.length === 0) return [{ text, match: false }];

  const escaped = tokens.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  const regex = new RegExp(`(${escaped.join('|')})`, 'gi');
  const parts = text.split(regex);

  return parts
    .filter((p) => p.length > 0)
    .map((part) => {
      const lower = part.toLowerCase();
      return {
        text: part,
        match: tokens.some((t) => t === lower),
      };
    });
}
