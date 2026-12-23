import type {
  Brand,
  Category,
  PaymentMethod,
  Product,
  ProductTemplate,
  SaleType,
  StaffCatalogItem,
  StaffMember,
  StaffSale,
  StaffSaleLine,
} from '../types/shop';
import {
  buildSaleDateTime,
  normalizeCustomerWhatsapp,
  roundMoneyUp,
  validateOptionalCustomerWhatsapp,
} from '../utils/formatters';
import {
  assertSaleLineValidForSaleType,
  getEffectiveBaseUnit,
  getEffectiveSaleType,
  roundStockQty,
  sanitizePositiveRuleQty,
} from '../utils/packaging';
import {
  getSafeUserErrorMessage,
  isPermissionDeniedError,
  isQuotaExhaustedError,
  QUOTA_EXHAUSTED_USER_MESSAGE,
} from '../utils/userErrorMessage';
import { createStaffSale, toDeterministicStaffSaleId } from './staffService';

const SESSION_CACHE_PREFIX = 'cm_offline_staff_session_';
const CATALOG_CACHE_PREFIX = 'cm_offline_staff_catalog_';
const OWNER_CATALOG_CACHE_PREFIX = 'cm_owner_catalog_v1_';
const SALES_CACHE_PREFIX = 'cm_offline_staff_sales_';
const QUEUE_CACHE_PREFIX = 'cm_offline_sale_queue_';

export type OfflineSaleSyncStatus = 'pending' | 'syncing' | 'failed';

export interface CachedStaffSession {
  uid: string;
  shopId: string;
  staffProfile: StaffMember;
  cachedAtIso: string;
}

export interface OfflineQueuedSaleItem {
  productId: string;
  productName: string;
  unit: string;
  unitName: string;
  unitQuantity: number;
  conversionFactor: number;
  baseQuantity: number;
  quantity: number;
  saleType?: SaleType;
  salePricePerUnit: number;
  lineTotal: number;
}

export interface OfflineQueuedSale {
  localId: string;
  shopId: string;
  staffId: string;
  staffAuthUid: string;
  staffName: string;
  staffUsername: string;
  saleNumber: string;
  saleDate: string; // YYYY-MM-DD
  saleDateTime: string; // DD-MM-YYYY HH:mm
  saleType?: SaleType;
  paymentMethod: PaymentMethod;
  customerWhatsapp?: string;
  notes: string;
  items: OfflineQueuedSaleItem[];
  totalAmount: number;
  totalQuantity: number;
  itemCount: number;
  createdAtIso: string;
  syncStatus: OfflineSaleSyncStatus;
  lastError?: string;
  retryCount: number;
}

export interface DisplayStaffSale extends StaffSale {
  isOfflinePending?: boolean;
  offlineLocalId?: string;
  offlineSyncStatus?: OfflineSaleSyncStatus;
  offlineLastError?: string;
}

export interface SyncRunResult {
  syncedCount: number;
  failedCount: number;
  remainingCount: number;
  stoppedDueToOffline: boolean;
}

const MAX_STAFF_CATALOG_LOCAL_BYTES = 1_500_000;

function readJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function writeJson(key: string, value: unknown): boolean {
  try {
    localStorage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

function removeKey(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch {
    // Ignore storage errors
  }
}

function evictNonCriticalCaches(): void {
  try {
    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (
        key.startsWith(CATALOG_CACHE_PREFIX) ||
        key.startsWith(OWNER_CATALOG_CACHE_PREFIX) ||
        key.startsWith(SALES_CACHE_PREFIX) ||
        key.startsWith('cm_low_stock_state_v1_')
      ) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

export function isNetworkOrOfflineError(err: unknown): boolean {
  if (isQuotaExhaustedError(err) || isPermissionDeniedError(err)) {
    return false;
  }

  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = (err instanceof Error ? err.message : String(err || '')).toLowerCase();

  if (
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    code === 'invalid-argument' ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('permission_denied') ||
    msg.includes('requires an index')
  ) {
    return false;
  }

  if (typeof navigator !== 'undefined' && !navigator.onLine) {
    return true;
  }

  if (
    code === 'unavailable' ||
    code === 'auth/network-request-failed' ||
    code === 'failed-precondition' ||
    code === 'deadline-exceeded'
  ) {
    return true;
  }

  return (
    msg.includes('failed to fetch') ||
    msg.includes('networkerror') ||
    msg.includes('network request failed') ||
    msg.includes('network-request-failed') ||
    msg.includes('load failed') ||
    msg.includes('client is offline') ||
    msg.includes('offline') ||
    msg.includes('unavailable') ||
    msg.includes('connection failed') ||
    msg.includes('could not reach cloud firestore backend') ||
    msg.includes('failed to get document from server') ||
    msg.includes('failed to get documents from server') ||
    msg.includes('the operation could not be completed') ||
    msg.includes('request time out') ||
    msg.includes('network connection was lost') ||
    msg.includes('connection reset') ||
    msg.includes('err_internet_disconnected') ||
    msg.includes('timeout')
  );
}

// ---------------------------------------------------------------------------
// Staff Session Cache (Offline Reload Resilience)
// ---------------------------------------------------------------------------
export function saveCachedStaffSession(
  uid: string,
  shopId: string,
  staffProfile: StaffMember
): void {
  if (!uid || !shopId || !staffProfile?.isActive) return;
  const payload: CachedStaffSession = {
    uid,
    shopId,
    staffProfile,
    cachedAtIso: new Date().toISOString(),
  };
  writeJson(`${SESSION_CACHE_PREFIX}${uid}`, payload);
}

export function loadCachedStaffSession(uid: string): CachedStaffSession | null {
  if (!uid) return null;
  const cached = readJson<CachedStaffSession | null>(`${SESSION_CACHE_PREFIX}${uid}`, null);
  if (
    !cached ||
    cached.uid !== uid ||
    !cached.shopId ||
    !cached.staffProfile ||
    !cached.staffProfile.isActive ||
    cached.staffProfile.authUid !== uid
  ) {
    return null;
  }
  return cached;
}

export function clearCachedStaffSession(uid?: string): void {
  try {
    if (uid) {
      removeKey(`${SESSION_CACHE_PREFIX}${uid}`);
      for (let i = localStorage.length - 1; i >= 0; i -= 1) {
        const key = localStorage.key(i);
        if (!key) continue;
        if (
          (key.startsWith(CATALOG_CACHE_PREFIX) || key.startsWith(SALES_CACHE_PREFIX)) &&
          key.endsWith(`_${uid}`)
        ) {
          localStorage.removeItem(key);
        }
      }
      return;
    }

    for (let i = localStorage.length - 1; i >= 0; i -= 1) {
      const key = localStorage.key(i);
      if (!key) continue;
      if (
        key.startsWith(SESSION_CACHE_PREFIX) ||
        key.startsWith(CATALOG_CACHE_PREFIX) ||
        key.startsWith(SALES_CACHE_PREFIX)
      ) {
        localStorage.removeItem(key);
      }
    }
  } catch {
    // Ignore storage errors
  }
}

// ---------------------------------------------------------------------------
// Sanitized Staff Catalog & Own Sales Cache
// ---------------------------------------------------------------------------
function catalogCacheKey(shopId: string, staffAuthUid: string): string {
  return `${CATALOG_CACHE_PREFIX}${shopId}_${staffAuthUid}`;
}

function salesCacheKey(shopId: string, staffAuthUid: string): string {
  return `${SALES_CACHE_PREFIX}${shopId}_${staffAuthUid}`;
}

function queueCacheKey(shopId: string, staffAuthUid: string): string {
  return `${QUEUE_CACHE_PREFIX}${shopId}_${staffAuthUid}`;
}

export function saveCachedStaffCatalog(
  shopId: string,
  staffAuthUid: string,
  items: StaffCatalogItem[]
): void {
  if (!shopId || !staffAuthUid) return;
  const key = catalogCacheKey(shopId, staffAuthUid);
  const sanitized: StaffCatalogItem[] = items.map((item) => {
    const wholesaleMinQty = sanitizePositiveRuleQty(item.wholesaleMinQty);
    const wholesaleMultipleQty = sanitizePositiveRuleQty(item.wholesaleMultipleQty);
    return {
      id: item.id,
      ownerUid: item.ownerUid,
      productId: item.productId,
      name: item.name,
      categoryName: item.categoryName,
      brandName: item.brandName,
      salePrice: item.salePrice,
      wholesalePrice: item.wholesalePrice ?? 0,
      ...(wholesaleMinQty !== undefined ? { wholesaleMinQty } : {}),
      ...(wholesaleMultipleQty !== undefined ? { wholesaleMultipleQty } : {}),
      currentStock: item.currentStock,
      unit: item.unit,
      baseUnit: item.baseUnit || item.unit,
      packagingUnits: Array.isArray(item.packagingUnits) ? item.packagingUnits : [],
      originType: item.originType || '',
      bottleSize: item.bottleSize || '',
      storageLocation: item.storageLocation || '',
      isReturnable: Boolean(item.isReturnable),
      returnableUnitName: item.returnableUnitName || '',
      depositPerReturnable: item.depositPerReturnable ?? 0,
      isActive: item.isActive,
      allowedStaffUids: Array.isArray(item.allowedStaffUids) ? item.allowedStaffUids : [],
    };
  });
  try {
    const serialized = JSON.stringify(sanitized);
    // Reserve localStorage quota for pending offline sales queue; Firestore persistentLocalCache handles large catalogs
    if (serialized.length > MAX_STAFF_CATALOG_LOCAL_BYTES) {
      removeKey(key);
      return;
    }
    localStorage.setItem(key, serialized);
  } catch {
    removeKey(key);
  }
}

export function loadCachedStaffCatalog(
  shopId: string,
  staffAuthUid: string
): StaffCatalogItem[] {
  if (!shopId || !staffAuthUid) return [];
  const data = readJson<StaffCatalogItem[]>(catalogCacheKey(shopId, staffAuthUid), []);
  return Array.isArray(data) ? data : [];
}

export function saveCachedStaffSales(
  shopId: string,
  staffAuthUid: string,
  sales: StaffSale[]
): void {
  if (!shopId || !staffAuthUid) return;
  const key = salesCacheKey(shopId, staffAuthUid);
  const trimmed = sales.slice(0, 100).map((s) => ({
    id: s.id,
    ownerUid: s.ownerUid,
    shopId: s.shopId,
    saleNumber: s.saleNumber,
    saleDate: s.saleDate,
    saleDateTime: s.saleDateTime,
    saleType: getEffectiveSaleType(s.saleType),
    paymentMethod: s.paymentMethod,
    totalAmount: s.totalAmount,
    totalQuantity: s.totalQuantity,
    itemCount: s.itemCount,
    items: Array.isArray(s.items) ? s.items : [],
    staffId: s.staffId,
    staffAuthUid: s.staffAuthUid,
    staffName: s.staffName,
    staffUsername: s.staffUsername,
    ...(s.customerWhatsapp ? { customerWhatsapp: s.customerWhatsapp } : {}),
    notes: s.notes,
    status: s.status,
    syncedToLedger: Boolean(s.syncedToLedger),
  }));
  if (!writeJson(key, trimmed)) {
    removeKey(key);
  }
}

export function loadCachedStaffSales(shopId: string, staffAuthUid: string): StaffSale[] {
  if (!shopId || !staffAuthUid) return [];
  const data = readJson<StaffSale[]>(salesCacheKey(shopId, staffAuthUid), []);
  return Array.isArray(data) ? data : [];
}

// ---------------------------------------------------------------------------
// Owner Catalog Cache Metadata (~160 bytes; Firestore persistentLocalCache holds docs in IndexedDB)
// ---------------------------------------------------------------------------
export interface CachedOwnerCatalogSnapshot {
  version?: number;
  shopId: string;
  cachedAtIso: string;
  hasCategories: boolean;
  hasBrands: boolean;
  hasProducts: boolean;
  hasTemplates: boolean;
  categoriesCount?: number;
  brandsCount?: number;
  productsCount?: number;
  templatesCount?: number;
  categories: Category[];
  brands: Brand[];
  products: Product[];
  productTemplates: ProductTemplate[];
}

function ownerCatalogCacheKey(shopId: string): string {
  return `${OWNER_CATALOG_CACHE_PREFIX}${shopId}`;
}

export function saveCachedOwnerCatalog(
  shopId: string,
  snapshot: {
    categories: Category[];
    brands: Brand[];
    products: Product[];
    productTemplates?: ProductTemplate[];
  }
): void {
  if (!shopId) return;
  // Persist compact presence metadata only (~160 bytes) rather than multi-MB catalog arrays
  // so 10,000+ product catalogs never hit browser localStorage ~5MB QuotaExceededError.
  const prevMeta =
    snapshot.productTemplates === undefined ? loadCachedOwnerCatalog(shopId) : null;
  const hasTemplates =
    snapshot.productTemplates !== undefined
      ? snapshot.productTemplates.length > 0
      : Boolean(prevMeta?.hasTemplates);
  const templatesCount =
    snapshot.productTemplates !== undefined
      ? snapshot.productTemplates.length
      : (prevMeta?.templatesCount ?? 0);
  const compactMeta = {
    version: 2,
    shopId,
    cachedAtIso: new Date().toISOString(),
    hasCategories: snapshot.categories.length > 0,
    hasBrands: snapshot.brands.length > 0,
    hasProducts: snapshot.products.length > 0,
    hasTemplates,
    categoriesCount: snapshot.categories.length,
    brandsCount: snapshot.brands.length,
    productsCount: snapshot.products.length,
    templatesCount,
  };
  writeJson(ownerCatalogCacheKey(shopId), compactMeta);
}

export function loadCachedOwnerCatalog(shopId: string): CachedOwnerCatalogSnapshot | null {
  if (!shopId) return null;
  const data = readJson<Partial<CachedOwnerCatalogSnapshot> | null>(
    ownerCatalogCacheKey(shopId),
    null
  );
  if (!data || data.shopId !== shopId) return null;
  const categories = Array.isArray(data.categories) ? data.categories : [];
  const brands = Array.isArray(data.brands) ? data.brands : [];
  const products = Array.isArray(data.products) ? data.products : [];
  const productTemplates = Array.isArray(data.productTemplates) ? data.productTemplates : [];
  return {
    version: typeof data.version === 'number' ? data.version : 1,
    shopId: data.shopId,
    cachedAtIso: data.cachedAtIso || '',
    hasCategories: typeof data.hasCategories === 'boolean' ? data.hasCategories : categories.length > 0,
    hasBrands: typeof data.hasBrands === 'boolean' ? data.hasBrands : brands.length > 0,
    hasProducts: typeof data.hasProducts === 'boolean' ? data.hasProducts : products.length > 0,
    hasTemplates:
      typeof data.hasTemplates === 'boolean' ? data.hasTemplates : productTemplates.length > 0,
    categoriesCount: typeof data.categoriesCount === 'number' ? data.categoriesCount : categories.length,
    brandsCount: typeof data.brandsCount === 'number' ? data.brandsCount : brands.length,
    productsCount: typeof data.productsCount === 'number' ? data.productsCount : products.length,
    templatesCount:
      typeof data.templatesCount === 'number' ? data.templatesCount : productTemplates.length,
    categories,
    brands,
    products,
    productTemplates,
  };
}

// ---------------------------------------------------------------------------
// Offline Pending Sales Queue
// ---------------------------------------------------------------------------
export function generateOfflineSaleNumber(): string {
  const now = new Date();
  const y = now.getFullYear().toString().slice(-2);
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const suffix = Math.random().toString(36).slice(2, 8).toUpperCase().padEnd(6, '0');
  return `SL-${y}${m}${d}-${suffix}`;
}

export function getQueuedOfflineSales(
  shopId: string,
  staffAuthUid: string
): OfflineQueuedSale[] {
  if (!shopId || !staffAuthUid) return [];
  const list = readJson<OfflineQueuedSale[]>(queueCacheKey(shopId, staffAuthUid), []);
  if (!Array.isArray(list)) return [];
  return list.sort((a, b) => a.createdAtIso.localeCompare(b.createdAtIso));
}

function saveQueuedOfflineSales(
  shopId: string,
  staffAuthUid: string,
  queue: OfflineQueuedSale[]
): void {
  const key = queueCacheKey(shopId, staffAuthUid);
  if (!writeJson(key, queue)) {
    evictNonCriticalCaches();
    writeJson(key, queue);
  }
}

export function createAndEnqueueOfflineSale(
  shopId: string,
  staff: StaffMember,
  effectiveCatalogMap: Map<string, StaffCatalogItem>,
  input: {
    saleDate: string;
    saleType?: SaleType;
    paymentMethod: PaymentMethod;
    customerWhatsapp?: string;
    notes: string;
    items: Array<{
      productId: string;
      quantity: number;
      unitName?: string;
      conversionFactor?: number;
    }>;
  }
): OfflineQueuedSale {
  if (!staff.isActive || !staff.permissions.canAddSales) {
    throw new Error('You do not have permission to record sales.');
  }
  if (!input.items.length) {
    throw new Error('Add at least one product to record a sale.');
  }
  const phoneErr = validateOptionalCustomerWhatsapp(input.customerWhatsapp);
  if (phoneErr) {
    throw new Error(phoneErr);
  }
  const effectiveSaleType = getEffectiveSaleType(input.saleType);

  const merged = new Map<
    string,
    { productId: string; unitName: string; conversionFactor: number; unitQuantity: number }
  >();
  for (const row of input.items) {
    if (!row.productId) {
      throw new Error('Select a product for every row.');
    }
    const qty = roundStockQty(Number(row.quantity) || 0);
    if (!Number.isFinite(qty) || qty <= 0) {
      throw new Error('Quantity must be greater than zero.');
    }
    const unitKey = (row.unitName || '').trim();
    const conv = roundStockQty(Number(row.conversionFactor) || 1) || 1;
    const key = `${row.productId}::${unitKey}`;
    const prev = merged.get(key);
    if (prev) {
      prev.unitQuantity = roundStockQty(prev.unitQuantity + qty);
    } else {
      merged.set(key, {
        productId: row.productId,
        unitName: unitKey,
        conversionFactor: conv,
        unitQuantity: qty,
      });
    }
  }

  const lines: OfflineQueuedSaleItem[] = [];
  const totalBaseByProduct = new Map<string, number>();
  let totalAmount = 0;
  let totalQuantity = 0;

  for (const row of merged.values()) {
    const prod = effectiveCatalogMap.get(row.productId);
    if (!prod) {
      throw new Error('Selected product is not available in the catalog.');
    }
    if (prod.isActive === false) {
      throw new Error(`Selected product "${prod.name}" is inactive and cannot be sold.`);
    }
    const baseUnit = getEffectiveBaseUnit(prod);
    const lineMeta = assertSaleLineValidForSaleType(
      prod,
      row.unitName || baseUnit,
      row.unitQuantity,
      effectiveSaleType
    );

    const conv = roundStockQty(lineMeta.conversionQty || row.conversionFactor || 1);
    const baseQty = roundStockQty(row.unitQuantity * conv);
    const cumulativeBase = roundStockQty((totalBaseByProduct.get(prod.productId) || 0) + baseQty);
    totalBaseByProduct.set(prod.productId, cumulativeBase);

    if (cumulativeBase > prod.currentStock) {
      throw new Error(
        `Insufficient stock for "${prod.name}". Available: ${prod.currentStock} ${baseUnit}, Requested: ${cumulativeBase} ${baseUnit}.`
      );
    }

    const unitSalePrice = Math.max(0, roundMoneyUp(lineMeta.unitPrice));
    const lineTotal = roundMoneyUp(row.unitQuantity * unitSalePrice);
    totalAmount = roundMoneyUp(totalAmount + lineTotal);
    totalQuantity = roundStockQty(totalQuantity + baseQty);

    lines.push({
      productId: prod.productId,
      productName: prod.name.trim().slice(0, 180),
      unit: lineMeta.unitName,
      unitName: lineMeta.unitName,
      unitQuantity: row.unitQuantity,
      conversionFactor: conv,
      baseQuantity: baseQty,
      quantity: row.unitQuantity,
      saleType: effectiveSaleType,
      salePricePerUnit: unitSalePrice,
      lineTotal,
    });
  }

  const now = new Date();
  const cleanWhatsapp = normalizeCustomerWhatsapp(input.customerWhatsapp);
  const queued: OfflineQueuedSale = {
    localId: `off_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
    shopId,
    staffId: staff.id,
    staffAuthUid: staff.authUid,
    staffName: staff.name.trim().slice(0, 120),
    staffUsername: staff.username.trim().slice(0, 40),
    saleNumber: generateOfflineSaleNumber(),
    saleDate: input.saleDate,
    saleDateTime: buildSaleDateTime(input.saleDate, now),
    saleType: effectiveSaleType,
    paymentMethod: input.paymentMethod,
    ...(cleanWhatsapp ? { customerWhatsapp: cleanWhatsapp } : {}),
    notes: (input.notes || '').trim().slice(0, 500),
    items: lines,
    totalAmount,
    totalQuantity,
    itemCount: lines.length,
    createdAtIso: now.toISOString(),
    syncStatus: 'pending',
    retryCount: 0,
  };

  const existing = getQueuedOfflineSales(shopId, staff.authUid);
  saveQueuedOfflineSales(shopId, staff.authUid, [...existing, queued]);
  return queued;
}

export function updateQueuedOfflineSale(
  shopId: string,
  staffAuthUid: string,
  localId: string,
  patch: Partial<OfflineQueuedSale>
): OfflineQueuedSale[] {
  const queue = getQueuedOfflineSales(shopId, staffAuthUid);
  const next = queue.map((q) => (q.localId === localId ? { ...q, ...patch } : q));
  saveQueuedOfflineSales(shopId, staffAuthUid, next);
  return next;
}

export function removeQueuedOfflineSale(
  shopId: string,
  staffAuthUid: string,
  localId: string
): OfflineQueuedSale[] {
  const queue = getQueuedOfflineSales(shopId, staffAuthUid);
  const next = queue.filter((q) => q.localId !== localId);
  saveQueuedOfflineSales(shopId, staffAuthUid, next);
  return next;
}

// ---------------------------------------------------------------------------
// Catalog & Sales Merging for Seamless Offline UX
// ---------------------------------------------------------------------------
export function applyPendingSalesToCatalog(
  catalog: StaffCatalogItem[],
  pendingSales: OfflineQueuedSale[]
): StaffCatalogItem[] {
  if (!pendingSales.length) return catalog;
  const reservedQty = new Map<string, number>();
  for (const sale of pendingSales) {
    for (const line of sale.items) {
      const baseQty = roundStockQty(
        line.baseQuantity ?? line.quantity * (line.conversionFactor || 1)
      );
      reservedQty.set(
        line.productId,
        roundStockQty((reservedQty.get(line.productId) || 0) + baseQty)
      );
    }
  }
  if (reservedQty.size === 0) return catalog;

  return catalog.map((item) => {
    const reserved = reservedQty.get(item.productId) || 0;
    if (!reserved) return item;
    return {
      ...item,
      currentStock: roundStockQty(Math.max(0, item.currentStock - reserved)),
    };
  });
}

export function mapQueuedSaleToStaffSale(queued: OfflineQueuedSale): DisplayStaffSale {
  const effectiveSaleType = getEffectiveSaleType(queued.saleType);
  const lines: StaffSaleLine[] = queued.items.map((i) => ({
    productId: i.productId,
    productName: i.productName,
    quantity: i.quantity,
    unitName: i.unitName || i.unit,
    unitQuantity: i.unitQuantity ?? i.quantity,
    conversionFactor: i.conversionFactor ?? 1,
    baseQuantity: i.baseQuantity ?? i.quantity,
    saleType: getEffectiveSaleType(i.saleType ?? effectiveSaleType),
    salePricePerUnit: i.salePricePerUnit,
    lineTotal: i.lineTotal,
  }));

  return {
    id: queued.localId,
    ownerUid: queued.shopId,
    shopId: queued.shopId,
    saleNumber: queued.saleNumber,
    saleDate: queued.saleDate,
    saleDateTime: queued.saleDateTime,
    saleType: effectiveSaleType,
    paymentMethod: queued.paymentMethod,
    totalAmount: queued.totalAmount,
    totalQuantity: queued.totalQuantity,
    itemCount: queued.itemCount,
    items: lines,
    staffId: queued.staffId,
    staffAuthUid: queued.staffAuthUid,
    staffName: queued.staffName,
    staffUsername: queued.staffUsername,
    ...(queued.customerWhatsapp ? { customerWhatsapp: queued.customerWhatsapp } : {}),
    notes: queued.notes,
    status: 'completed',
    syncedToLedger: false,
    isOfflinePending: true,
    offlineLocalId: queued.localId,
    offlineSyncStatus: queued.syncStatus,
    offlineLastError: queued.lastError,
  };
}

// ---------------------------------------------------------------------------
// Sequential Mutex-Guarded Sync Runner
// ---------------------------------------------------------------------------
const activeSyncLocks = new Map<string, Promise<SyncRunResult>>();

export async function syncQueuedOfflineSales(
  shopId: string,
  staff: StaffMember,
  existingRemoteSales: StaffSale[],
  options?: {
    includeFailed?: boolean;
    onlyLocalId?: string;
    onQueueUpdated?: (nextQueue: OfflineQueuedSale[]) => void;
  }
): Promise<SyncRunResult> {
  const lockKey = `${shopId}_${staff.authUid}`;
  const inFlight = activeSyncLocks.get(lockKey);
  if (inFlight) {
    return inFlight;
  }

  const runPromise = (async (): Promise<SyncRunResult> => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      const current = getQueuedOfflineSales(shopId, staff.authUid);
      return {
        syncedCount: 0,
        failedCount: current.filter((q) => q.syncStatus === 'failed').length,
        remainingCount: current.length,
        stoppedDueToOffline: true,
      };
    }

    const remoteSaleIds = new Set(existingRemoteSales.map((s) => s.id));
    let queue = getQueuedOfflineSales(shopId, staff.authUid);
    const targets = queue.filter((q) => {
      if (options?.onlyLocalId) return q.localId === options.onlyLocalId;
      if (options?.includeFailed) return true;
      return q.syncStatus !== 'failed';
    });

    let syncedCount = 0;
    let failedCount = 0;
    let stoppedDueToOffline = false;

    for (const item of targets) {
      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        stoppedDueToOffline = true;
        break;
      }

      const deterministicId = toDeterministicStaffSaleId(item.localId);
      // Deduplication check: ONLY skip if this exact clientRequestId document already exists in Firestore
      if (deterministicId && remoteSaleIds.has(deterministicId)) {
        queue = removeQueuedOfflineSale(shopId, staff.authUid, item.localId);
        options?.onQueueUpdated?.(queue);
        syncedCount += 1;
        continue;
      }

      queue = updateQueuedOfflineSale(shopId, staff.authUid, item.localId, {
        syncStatus: 'syncing',
        lastError: undefined,
      });
      options?.onQueueUpdated?.(queue);

      try {
        const committedId = await createStaffSale(shopId, staff, {
          saleDate: item.saleDate,
          saleType: getEffectiveSaleType(item.saleType),
          paymentMethod: item.paymentMethod,
          customerWhatsapp: item.customerWhatsapp,
          notes: item.notes,
          saleNumber: item.saleNumber,
          saleDateTime: item.saleDateTime,
          clientRequestId: item.localId,
          items: item.items.map((l) => ({
            productId: l.productId,
            quantity: l.unitQuantity ?? l.quantity,
            unitName: l.unitName || l.unit,
            conversionFactor: l.conversionFactor ?? 1,
          })),
        });

        remoteSaleIds.add(committedId);
        queue = removeQueuedOfflineSale(shopId, staff.authUid, item.localId);
        options?.onQueueUpdated?.(queue);
        syncedCount += 1;
      } catch (err) {
        if (isQuotaExhaustedError(err)) {
          queue = updateQueuedOfflineSale(shopId, staff.authUid, item.localId, {
            syncStatus: 'failed',
            lastError: QUOTA_EXHAUSTED_USER_MESSAGE,
            retryCount: item.retryCount + 1,
          });
          options?.onQueueUpdated?.(queue);
          failedCount += 1;
          break;
        }

        if (isNetworkOrOfflineError(err)) {
          queue = updateQueuedOfflineSale(shopId, staff.authUid, item.localId, {
            syncStatus: 'pending',
            lastError: 'Waiting for internet connection to finish syncing.',
          });
          options?.onQueueUpdated?.(queue);
          stoppedDueToOffline = true;
          break;
        }

        const msg = getSafeUserErrorMessage(err, 'Failed to sync sale.');
        queue = updateQueuedOfflineSale(shopId, staff.authUid, item.localId, {
          syncStatus: 'failed',
          lastError: msg,
          retryCount: item.retryCount + 1,
        });
        options?.onQueueUpdated?.(queue);
        failedCount += 1;
      }
    }

    const finalQueue = getQueuedOfflineSales(shopId, staff.authUid);
    return {
      syncedCount,
      failedCount,
      remainingCount: finalQueue.length,
      stoppedDueToOffline,
    };
  })().finally(() => {
    activeSyncLocks.delete(lockKey);
  });

  activeSyncLocks.set(lockKey, runPromise);
  return runPromise;
}
