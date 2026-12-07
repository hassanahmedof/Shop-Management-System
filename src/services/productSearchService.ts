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
const PRODUCT_NAME_COLLATOR = new Intl.Collator();

interface CachedProductQueryEntry {
  normalizedQuery: string;
  candidateIndices: number[];
  results: ProductSearchResult[];
}

interface CompiledCatalogIndex {
  activeItems: SearchableProductItem[];
  activeIndices: ProductSearchIndex[];
  recentQueries: CachedProductQueryEntry[];
}

const compiledCatalogCache = new WeakMap<SearchableProductItem[], CompiledCatalogIndex>();

function getCompiledCatalog(items: SearchableProductItem[]): CompiledCatalogIndex {
  const existing = compiledCatalogCache.get(items);
  if (existing) return existing;

  const activeItems: SearchableProductItem[] = [];
  const activeIndices: ProductSearchIndex[] = [];

  for (let i = 0; i < items.length; i += 1) {
    const item = items[i];
    if (item.isActive === false) continue;
    activeItems.push(item);
    activeIndices.push(
      item._searchIdx ||
        buildProductSearchIndex({
          name: item.name,
          brandName: item.brandName,
          categoryName: item.categoryName,
          originType: item.originType,
          bottleSize: item.bottleSize,
          storageLocation: item.storageLocation,
        })
    );
  }

  const compiled: CompiledCatalogIndex = {
    activeItems,
    activeIndices,
    recentQueries: [],
  };
  compiledCatalogCache.set(items, compiled);
  return compiled;
}

function buildProductSearchIndex(fields: {
  name: string;
  brandName: string;
  categoryName: string;
  originType?: string;
  bottleSize?: string;
  storageLocation?: string;
}): ProductSearchIndex {
  const nameLower = fields.name.toLowerCase();
  const brandLower = fields.brandName.toLowerCase();
  const categoryLower = fields.categoryName.toLowerCase();
  const sizeLower = (fields.bottleSize || '').toLowerCase();
  const locLower = (fields.storageLocation || '').toLowerCase();
  const originLower = (fields.originType || '').toLowerCase();
  return {
    nameLower,
    brandLower,
    categoryLower,
    combined: `${nameLower} ${brandLower} ${categoryLower} ${originLower} ${sizeLower} ${locLower}`,
    nameWords: nameLower.split(WORD_SPLIT_REGEX).filter(Boolean),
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
      const desc = (cat.description || '').trim();
      if (!desc) continue;
      if (cat.id) categoryDescById.set(cat.id, desc);
      if (cat.name) categoryDescByName.set(cat.name.trim().toLowerCase(), desc);
    }
  }

  const templateByKey = new Map<string, ProductTemplate>();
  const templateByName = new Map<string, ProductTemplate>();
  if (enrichment?.productTemplates) {
    for (const tpl of enrichment.productTemplates) {
      const cleanName = (tpl.name || '').trim().toLowerCase();
      if (!cleanName) continue;
      const key = `${(tpl.categoryId || '').trim()}::${(tpl.brandId || '').trim()}::${cleanName}`;
      templateByKey.set(key, tpl);
      if (!templateByName.has(cleanName)) {
        templateByName.set(cleanName, tpl);
      }
    }
  }

  return products.map((p) => {
    const baseUnit = getEffectiveBaseUnit(p);
    const brandName = p.brandName || '';
    const categoryName = p.categoryName || '';
    const originType = p.originType || '';
    const bottleSize = p.bottleSize || '';
    const storageLocation = p.storageLocation || '';
    const categoryDescription =
      categoryDescById.get(p.categoryId || '') ||
      categoryDescByName.get(categoryName.trim().toLowerCase()) ||
      undefined;
    const cleanName = (p.name || '').trim().toLowerCase();
    const matchedTemplate =
      templateByKey.get(`${(p.categoryId || '').trim()}::${(p.brandId || '').trim()}::${cleanName}`) ||
      templateByName.get(cleanName);

    return {
      id: p.id,
      name: p.name,
      brandId: p.brandId || '',
      brandName,
      categoryId: p.categoryId || '',
      categoryName,
      categoryDescription,
      variant: matchedTemplate?.variant || undefined,
      searchKeywords: Array.isArray(matchedTemplate?.searchKeywords)
        ? matchedTemplate.searchKeywords
        : undefined,
      salePrice: Math.max(0, roundMoneyUp(p.salePrice)),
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
      returnableUnitName: p.returnableUnitName || '',
      depositPerReturnable: Math.max(0, roundMoneyUp(p.depositPerReturnable ?? 0)),
      isActive: p.isActive !== false,
      _searchIdx: buildProductSearchIndex({
        name: p.name,
        brandName,
        categoryName,
        originType,
        bottleSize,
        storageLocation,
      }),
    };
  });
}

export function mapStaffCatalogToSearchable(catalog: StaffCatalogItem[]): SearchableProductItem[] {
  return catalog.map((c) => {
    const baseUnit = getEffectiveBaseUnit(c);
    const brandName = c.brandName || '';
    const categoryName = c.categoryName || '';
    const originType = c.originType || '';
    const bottleSize = c.bottleSize || '';
    const storageLocation = c.storageLocation || '';
    return {
      id: c.productId,
      name: c.name,
      brandName,
      categoryName,
      salePrice: Math.max(0, roundMoneyUp(c.salePrice)),
      wholesalePrice: Math.max(0, roundMoneyUp(c.wholesalePrice ?? 0)),
      currentStock: c.currentStock,
      unit: baseUnit,
      baseUnit,
      packagingUnits: Array.isArray(c.packagingUnits) ? c.packagingUnits : [],
      originType,
      bottleSize,
      storageLocation,
      isReturnable: Boolean(c.isReturnable),
      returnableUnitName: c.returnableUnitName || '',
      depositPerReturnable: Math.max(0, roundMoneyUp(c.depositPerReturnable ?? 0)),
      isActive: c.isActive !== false,
      _searchIdx: buildProductSearchIndex({
        name: c.name,
        brandName,
        categoryName,
        originType,
        bottleSize,
        storageLocation,
      }),
    };
  });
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

  // Reuse cached exact result or narrow scan set when extending a recent query prefix
  let narrowSource: number[] | null = null;
  let bestPrefixLen = 0;
  for (let q = 0; q < recentQueries.length; q += 1) {
    const cached = recentQueries[q];
    if (cached.normalizedQuery === normalizedQuery) {
      if (items.length >= 25) {
        recordPerfMetric('catalog_search', 'search_products', stopTimer(), {
          catalogSize: items.length,
          matchCount: cached.results.length,
        });
      }
      return cached.results;
    }
    if (
      normalizedQuery.startsWith(cached.normalizedQuery) &&
      cached.normalizedQuery.length > bestPrefixLen
    ) {
      bestPrefixLen = cached.normalizedQuery.length;
      narrowSource = cached.candidateIndices;
    }
  }

  const results: ProductSearchResult[] = [];
  const matchedIndices: number[] = [];
  const tokenCount = tokens.length;
  const loopLen = narrowSource ? narrowSource.length : activeItems.length;

  for (let pos = 0; pos < loopLen; pos += 1) {
    const idxPos = narrowSource ? narrowSource[pos] : pos;
    const idx = activeIndices[idxPos];
    const combined = idx.combined;

    let allMatched = true;
    for (let t = 0; t < tokenCount; t += 1) {
      if (!combined.includes(tokens[t])) {
        allMatched = false;
        break;
      }
    }
    if (!allMatched) continue;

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

    matchedIndices.push(idxPos);
    results.push({ item, score });
  }

  results.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if ((b.item.currentStock > 0) !== (a.item.currentStock > 0)) {
      return b.item.currentStock > 0 ? 1 : -1;
    }
    if (a.item.name === b.item.name) return 0;
    return PRODUCT_NAME_COLLATOR.compare(a.item.name, b.item.name);
  });

  if (recentQueries.length >= 6) {
    recentQueries.shift();
  }
  recentQueries.push({
    normalizedQuery,
    candidateIndices: matchedIndices,
    results,
  });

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
