import {
  collection,
  doc,
  documentId,
  getCountFromServer,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  serverTimestamp,
  startAfter,
  where,
  writeBatch,
  type QueryDocumentSnapshot,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import type {
  Product,
  StaffCatalogItem,
  StaffMember,
  StorefrontCatalogItem,
  WebsiteOrder,
  WebsiteOrderHeader,
  WebsiteOrderItem,
} from '../types/shop';
import { roundMoneyUp } from '../utils/formatters';
import { isQuotaExhaustedError } from '../utils/userErrorMessage';
import {
  getEffectiveBaseUnit,
  roundStockQty,
  sanitizePositiveRuleQty,
  toStaffPackagingUnits,
  toStorefrontPackagingUnits,
} from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';

const STOREFRONT_ENABLED_STORAGE_PREFIX = 'cm_storefront_catalog_enabled_v1_';
const CATALOG_PROJECTION_RETRY_PREFIX = 'cm_catalog_proj_retry_v1_';
const BATCH_WRITE_LIMIT = 400;
const PAGINATION_BATCH_SIZE = 500;
export const DEFAULT_CATALOG_PROJECTION_TIMEOUT_MS = 10_000;

let configuredProjectionTimeoutMs = DEFAULT_CATALOG_PROJECTION_TIMEOUT_MS;
let syncEpochCounter = 0;
let retryEnqueueSeqCounter = 0;

export class CatalogProjectionTimeoutError extends Error {
  readonly code = 'CATALOG_PROJECTION_TIMEOUT';
  readonly operation: string;
  readonly timeoutMs: number;

  constructor(operation: string, timeoutMs: number) {
    super(`Catalog projection operation "${operation}" timed out after ${timeoutMs}ms.`);
    this.name = 'CatalogProjectionTimeoutError';
    this.operation = operation;
    this.timeoutMs = timeoutMs;
  }
}

export function getCatalogProjectionTimeoutMs(): number {
  return configuredProjectionTimeoutMs;
}

export function setCatalogProjectionTimeoutMs(ms: number): void {
  if (!Number.isFinite(ms) || ms <= 0) {
    configuredProjectionTimeoutMs = DEFAULT_CATALOG_PROJECTION_TIMEOUT_MS;
    return;
  }
  configuredProjectionTimeoutMs = Math.max(1, Math.floor(ms));
}

export interface CachedProjectionContext {
  allowedStaffUids?: string[];
  pendingReservedByProduct?: Map<string, number>;
}

const projectionContextCache = new Map<string, CachedProjectionContext>();
const pendingScheduledProductIds = new Map<string, Set<string>>();
const pendingScheduledTimers = new Map<string, ReturnType<typeof setTimeout>>();
const latestProductSyncEpoch = new Map<string, number>();
const shopCommitQueue = new Map<string, Promise<void>>();
const lastRetryEnqueueSeq = new Map<string, number>();

interface ProjectionTimeoutGuard {
  deadlineAt: number;
  timeoutMs: number;
  isAborted: () => boolean;
  abort: () => void;
  run: <T>(operation: string, promise: Promise<T>) => Promise<T>;
}

function createProjectionTimeoutGuard(timeoutMs: number): ProjectionTimeoutGuard {
  const effectiveTimeoutMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0
      ? Math.max(1, Math.floor(timeoutMs))
      : DEFAULT_CATALOG_PROJECTION_TIMEOUT_MS;
  const deadlineAt = Date.now() + effectiveTimeoutMs;
  let aborted = false;

  const abort = () => {
    aborted = true;
  };

  return {
    deadlineAt,
    timeoutMs: effectiveTimeoutMs,
    isAborted: () => aborted,
    abort,
    async run<T>(operation: string, promise: Promise<T>): Promise<T> {
      // Prevent late-settling Firestore promises from raising unhandled rejections after timeout.
      promise.catch(() => undefined);

      if (aborted) {
        throw new CatalogProjectionTimeoutError(operation, effectiveTimeoutMs);
      }

      const remainingMs = deadlineAt - Date.now();
      if (remainingMs <= 0) {
        aborted = true;
        throw new CatalogProjectionTimeoutError(operation, effectiveTimeoutMs);
      }

      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race<T>([
          promise,
          new Promise<never>((_resolve, reject) => {
            timer = setTimeout(() => {
              aborted = true;
              reject(new CatalogProjectionTimeoutError(operation, effectiveTimeoutMs));
            }, remainingMs);
          }),
        ]);
      } finally {
        if (timer !== undefined) {
          clearTimeout(timer);
        }
      }
    },
  };
}

function clip(val: string | undefined | null, maxLen: number): string {
  return (val || '').trim().slice(0, maxLen);
}

export function setCachedCatalogProjectionContext(
  shopId: string,
  ctx: CachedProjectionContext
): void {
  if (!shopId) return;
  const existing = projectionContextCache.get(shopId) || {};
  projectionContextCache.set(shopId, {
    ...existing,
    ...(ctx.allowedStaffUids !== undefined
      ? { allowedStaffUids: [...ctx.allowedStaffUids] }
      : {}),
    ...(ctx.pendingReservedByProduct !== undefined
      ? { pendingReservedByProduct: new Map(ctx.pendingReservedByProduct) }
      : {}),
  });
}

export function clearCachedCatalogProjectionContext(shopId?: string): void {
  if (shopId) {
    projectionContextCache.delete(shopId);
    const timer = pendingScheduledTimers.get(shopId);
    if (timer !== undefined) {
      clearTimeout(timer);
      pendingScheduledTimers.delete(shopId);
    }
    pendingScheduledProductIds.delete(shopId);
    const prefix = `${shopId}::`;
    for (const key of latestProductSyncEpoch.keys()) {
      if (key.startsWith(prefix)) {
        latestProductSyncEpoch.delete(key);
      }
    }
    shopCommitQueue.delete(shopId);
    return;
  }
  projectionContextCache.clear();
  for (const timer of pendingScheduledTimers.values()) {
    clearTimeout(timer);
  }
  pendingScheduledTimers.clear();
  pendingScheduledProductIds.clear();
  latestProductSyncEpoch.clear();
  shopCommitQueue.clear();
  configuredProjectionTimeoutMs = DEFAULT_CATALOG_PROJECTION_TIMEOUT_MS;
}

export function getStorefrontCatalogEnabled(shopId: string): boolean {
  if (!shopId) return true;
  try {
    if (typeof localStorage === 'undefined') return true;
    const raw = localStorage.getItem(`${STOREFRONT_ENABLED_STORAGE_PREFIX}${shopId}`);
    if (raw === 'false') return false;
    if (raw === 'true') return true;
  } catch {
    // Ignore storage access errors
  }
  return true;
}

export function setStorefrontCatalogEnabled(shopId: string, enabled: boolean): void {
  if (!shopId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      `${STOREFRONT_ENABLED_STORAGE_PREFIX}${shopId}`,
      enabled ? 'true' : 'false'
    );
  } catch {
    // Ignore storage access errors
  }
}

export async function probeStorefrontCatalogEnabled(
  shopId: string,
  hasProducts = false
): Promise<boolean> {
  if (!shopId) return true;
  try {
    if (typeof localStorage !== 'undefined') {
      const existing = localStorage.getItem(`${STOREFRONT_ENABLED_STORAGE_PREFIX}${shopId}`);
      if (existing === 'true') return true;
      if (existing === 'false') return false;
    }
  } catch {
    // Continue to probe
  }

  try {
    const snap = await getDocs(
      query(
        collection(db, 'shops', shopId, 'storefrontCatalog'),
        where('ownerUid', '==', shopId),
        limit(1)
      )
    );
    if (!snap.empty) {
      setStorefrontCatalogEnabled(shopId, true);
      return true;
    }
    if (hasProducts) {
      setStorefrontCatalogEnabled(shopId, false);
      return false;
    }
  } catch {
    // Non-fatal probe failure; preserve safe default
  }
  return getStorefrontCatalogEnabled(shopId);
}

export function loadCatalogProjectionRetries(shopId: string): string[] {
  if (!shopId) return [];
  try {
    if (typeof localStorage === 'undefined') return [];
    const raw = localStorage.getItem(`${CATALOG_PROJECTION_RETRY_PREFIX}${shopId}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return Array.from(
      new Set(
        parsed
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
      )
    );
  } catch {
    return [];
  }
}

function saveCatalogProjectionRetries(shopId: string, productIds: string[]): void {
  if (!shopId) return;
  try {
    if (typeof localStorage === 'undefined') return;
    const cleaned = Array.from(
      new Set(
        productIds
          .filter((id): id is string => typeof id === 'string')
          .map((id) => id.trim())
          .filter(Boolean)
      )
    );
    if (cleaned.length === 0) {
      localStorage.removeItem(`${CATALOG_PROJECTION_RETRY_PREFIX}${shopId}`);
    } else {
      localStorage.setItem(
        `${CATALOG_PROJECTION_RETRY_PREFIX}${shopId}`,
        JSON.stringify(cleaned)
      );
    }
  } catch {
    // Ignore storage access errors
  }
}

export function enqueueCatalogProjectionRetry(shopId: string, productIds: string[]): void {
  if (!shopId || productIds.length === 0) return;
  const cleaned = Array.from(
    new Set(
      productIds
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim())
        .filter(Boolean)
    )
  );
  if (cleaned.length === 0) return;
  for (const pid of cleaned) {
    lastRetryEnqueueSeq.set(`${shopId}::${pid}`, ++retryEnqueueSeqCounter);
  }
  const existing = loadCatalogProjectionRetries(shopId);
  const merged = Array.from(new Set([...existing, ...cleaned]));
  saveCatalogProjectionRetries(shopId, merged);
}

function snapshotCatalogProjectionRetries(shopId: string): {
  ids: string[];
  seqById: Map<string, number>;
} {
  const ids = loadCatalogProjectionRetries(shopId);
  const seqById = new Map<string, number>();
  for (const pid of ids) {
    seqById.set(pid, lastRetryEnqueueSeq.get(`${shopId}::${pid}`) ?? 0);
  }
  return { ids, seqById };
}

function removeCatalogProjectionRetries(
  shopId: string,
  processedIds: string[],
  snapshotSeqById: Map<string, number>
): void {
  if (!shopId || processedIds.length === 0) return;
  const processedSet = new Set(processedIds);
  const current = loadCatalogProjectionRetries(shopId);
  if (current.length === 0) return;
  const remaining = current.filter((pid) => {
    if (!processedSet.has(pid)) return true;
    const currentSeq = lastRetryEnqueueSeq.get(`${shopId}::${pid}`) ?? 0;
    const snapshotSeq = snapshotSeqById.get(pid) ?? 0;
    return currentSeq > snapshotSeq;
  });
  saveCatalogProjectionRetries(shopId, remaining);
}

export function clearCatalogProjectionRetries(shopId: string): void {
  if (shopId) {
    const prefix = `${shopId}::`;
    for (const key of lastRetryEnqueueSeq.keys()) {
      if (key.startsWith(prefix)) {
        lastRetryEnqueueSeq.delete(key);
      }
    }
  }
  saveCatalogProjectionRetries(shopId, []);
}

export function computeAllowedStaffUidsFromList(staffList: StaffMember[]): string[] {
  const uids: string[] = [];
  for (const s of staffList) {
    if (s.isActive && (s.permissions?.canViewStock || s.permissions?.canAddSales) && s.authUid) {
      if (!uids.includes(s.authUid)) {
        uids.push(s.authUid);
      }
    }
  }
  return uids.slice(0, 50);
}

export function computePendingReservationsFromOrders(
  orders: Array<Pick<WebsiteOrder, 'status' | 'items'>>
): Map<string, number> {
  const reserved = new Map<string, number>();
  for (const order of orders) {
    if (order.status !== 'Pending Confirmation') continue;
    for (const item of order.items || []) {
      if (!item?.productId) continue;
      const baseQty = roundStockQty(
        Math.max(
          0,
          Number(item.baseQuantity) ||
            (Number(item.quantity) || 0) * (Number(item.conversionFactor) || 1)
        )
      );
      if (baseQty <= 0) continue;
      reserved.set(item.productId, roundStockQty((reserved.get(item.productId) || 0) + baseQty));
    }
  }
  return reserved;
}

export function buildStaffCatalogDocPayload(
  shopId: string,
  product: Product,
  allowedStaffUids: string[]
): Omit<StaffCatalogItem, 'id' | 'updatedAt'> {
  const baseUnit = clip(getEffectiveBaseUnit(product), 40) || 'Piece';
  const wholesaleMinQty = sanitizePositiveRuleQty(product.wholesaleMinQty);
  const wholesaleMultipleQty = sanitizePositiveRuleQty(product.wholesaleMultipleQty);
  return {
    ownerUid: shopId,
    productId: product.id,
    name: clip(product.name, 180) || 'Product',
    categoryName: clip(product.categoryName, 100),
    brandName: clip(product.brandName, 100),
    salePrice: Math.max(0, roundMoneyUp(product.salePrice)),
    wholesalePrice: Math.max(0, roundMoneyUp(product.wholesalePrice || 0)),
    ...(wholesaleMinQty !== undefined ? { wholesaleMinQty } : {}),
    ...(wholesaleMultipleQty !== undefined ? { wholesaleMultipleQty } : {}),
    currentStock: Math.max(0, roundStockQty(product.currentStock)),
    unit: baseUnit,
    baseUnit,
    packagingUnits: toStaffPackagingUnits(product.packagingUnits, baseUnit),
    originType: (product.originType || '') as StaffCatalogItem['originType'],
    bottleSize: clip(product.bottleSize, 40),
    storageLocation: clip(product.storageLocation, 80),
    isReturnable: Boolean(product.isReturnable),
    returnableUnitName: clip(product.returnableUnitName, 40),
    depositPerReturnable: Math.max(0, roundMoneyUp(product.depositPerReturnable || 0)),
    isActive: product.isActive !== false,
    allowedStaffUids: allowedStaffUids.slice(0, 50),
  };
}

export function buildStorefrontCatalogDocPayload(
  shopId: string,
  product: Product,
  pendingReservedQty = 0
): Omit<StorefrontCatalogItem, 'id' | 'updatedAt'> {
  const baseUnit = clip(getEffectiveBaseUnit(product), 40) || 'Piece';
  const availableStock = Math.max(0, roundStockQty((product.currentStock || 0) - pendingReservedQty));
  return {
    ownerUid: shopId,
    productId: product.id,
    name: clip(product.name, 180) || 'Product',
    category: clip(product.categoryName, 100),
    brand: clip(product.brandName, 100),
    salePrice: Math.max(0, roundMoneyUp(product.salePrice)),
    currentStock: availableStock,
    unit: baseUnit,
    baseUnit,
    packagingUnits: toStorefrontPackagingUnits(product.packagingUnits, baseUnit),
    image: clip(product.image, 500),
    isActive: Boolean(product.isActive),
  };
}

async function resolveAllowedStaffUids(
  shopId: string,
  override?: string[],
  guard?: ProjectionTimeoutGuard
): Promise<string[]> {
  if (override) return override.slice(0, 50);
  const cached = projectionContextCache.get(shopId)?.allowedStaffUids;
  if (cached) return [...cached];

  const fetchPromise = getDocs(
    query(collection(db, 'shops', shopId, 'staff'), where('ownerUid', '==', shopId))
  );
  const snap = guard
    ? await guard.run('fetch_allowed_staff', fetchPromise)
    : await fetchPromise;
  if (guard?.isAborted()) {
    throw new CatalogProjectionTimeoutError('fetch_allowed_staff', guard.timeoutMs);
  }
  const staffList = snap.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<StaffMember, 'id'>),
  }));
  const uids = computeAllowedStaffUidsFromList(staffList);
  if (!guard?.isAborted()) {
    setCachedCatalogProjectionContext(shopId, { allowedStaffUids: uids });
  }
  return uids;
}

async function resolvePendingReservations(
  shopId: string,
  override?: Map<string, number>,
  guard?: ProjectionTimeoutGuard
): Promise<Map<string, number>> {
  if (override) return override;
  const cached = projectionContextCache.get(shopId)?.pendingReservedByProduct;
  if (cached) return cached;

  const ordersQuery = getDocs(
    query(
      collection(db, 'shops', shopId, 'websiteOrders'),
      where('ownerUid', '==', shopId),
      where('status', '==', 'Pending Confirmation')
    )
  );
  const ordersSnap = guard
    ? await guard.run('fetch_pending_website_orders', ordersQuery)
    : await ordersQuery;
  if (guard?.isAborted()) {
    throw new CatalogProjectionTimeoutError('fetch_pending_website_orders', guard.timeoutMs);
  }
  if (ordersSnap.empty) {
    const emptyMap = new Map<string, number>();
    if (!guard?.isAborted()) {
      setCachedCatalogProjectionContext(shopId, { pendingReservedByProduct: emptyMap });
    }
    return emptyMap;
  }

  const ordersWithItems: Array<Pick<WebsiteOrder, 'status' | 'items'>> = await Promise.all(
    ordersSnap.docs.map(async (orderDoc) => {
      if (guard?.isAborted()) {
        throw new CatalogProjectionTimeoutError('fetch_website_order_items', guard.timeoutMs);
      }
      const header = orderDoc.data() as WebsiteOrderHeader & { items?: WebsiteOrderItem[] };
      const itemsQuery = getDocs(
        query(
          collection(db, 'shops', shopId, 'websiteOrders', orderDoc.id, 'items'),
          where('ownerUid', '==', shopId)
        )
      );
      const itemsSnap = guard
        ? await guard.run('fetch_website_order_items', itemsQuery)
        : await itemsQuery;
      const items: WebsiteOrderItem[] = !itemsSnap.empty
        ? itemsSnap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<WebsiteOrderItem, 'id'>),
          }))
        : Array.isArray(header.items)
        ? header.items
        : [];
      return {
        status: header.status,
        items,
      };
    })
  );

  if (guard?.isAborted()) {
    throw new CatalogProjectionTimeoutError('fetch_pending_website_orders', guard.timeoutMs);
  }

  const map = computePendingReservationsFromOrders(ordersWithItems);
  if (!guard?.isAborted()) {
    setCachedCatalogProjectionContext(shopId, { pendingReservedByProduct: map });
  }
  return map;
}

async function fetchProductsMapByIds(
  shopId: string,
  productIds: string[],
  guard?: ProjectionTimeoutGuard
): Promise<Map<string, Product>> {
  const map = new Map<string, Product>();
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean)));
  if (uniqueIds.length === 0) return map;

  if (uniqueIds.length <= 25 || typeof documentId !== 'function') {
    const fetchAllPromise = Promise.all(
      uniqueIds.map((pid) => getDoc(doc(db, 'shops', shopId, 'products', pid)))
    );
    const snaps = guard
      ? await guard.run('fetch_products_by_id', fetchAllPromise)
      : await fetchAllPromise;
    if (guard?.isAborted()) {
      throw new CatalogProjectionTimeoutError('fetch_products_by_id', guard.timeoutMs);
    }
    for (const s of snaps) {
      if (s.exists()) {
        map.set(s.id, { id: s.id, ...(s.data() as Omit<Product, 'id'>) });
      }
    }
    return map;
  }

  for (let i = 0; i < uniqueIds.length; i += 30) {
    if (guard?.isAborted()) {
      throw new CatalogProjectionTimeoutError('fetch_products_batch', guard.timeoutMs);
    }
    const chunk = uniqueIds.slice(i, i + 30);
    const chunkPromise = getDocs(
      query(
        collection(db, 'shops', shopId, 'products'),
        where('ownerUid', '==', shopId),
        where(documentId(), 'in', chunk)
      )
    );
    const snap = guard
      ? await guard.run('fetch_products_batch', chunkPromise)
      : await chunkPromise;
    for (const d of snap.docs) {
      map.set(d.id, { id: d.id, ...(d.data() as Omit<Product, 'id'>) });
    }
  }
  return map;
}

type BatchOp =
  | ((batch: ReturnType<typeof writeBatch>) => void)
  | {
      apply: (batch: ReturnType<typeof writeBatch>) => void;
      isActive?: () => boolean;
    };

async function commitBatchOps(
  shopId: string,
  ops: BatchOp[],
  guard?: ProjectionTimeoutGuard
): Promise<number> {
  if (!shopId || ops.length === 0) return 0;

  // Serialize commits per shop so a timed-out in-flight batch.commit() cannot resolve late
  // and overwrite a newer projection commit for the same shop.
  const previousTail = shopCommitQueue.get(shopId) ?? Promise.resolve();
  let releaseTail!: () => void;
  const currentTail = new Promise<void>((resolve) => {
    releaseTail = resolve;
  });
  shopCommitQueue.set(shopId, currentTail);

  const executionPromise = (async (): Promise<number> => {
    let committedOps = 0;
    try {
      await previousTail;
      if (guard?.isAborted()) {
        throw new CatalogProjectionTimeoutError('commit_projection_batch', guard.timeoutMs);
      }
      const activeOps = ops.filter((op) =>
        typeof op === 'function' ? true : !op.isActive || op.isActive()
      );
      if (activeOps.length === 0) {
        return 0;
      }
      for (let i = 0; i < activeOps.length; i += BATCH_WRITE_LIMIT) {
        if (guard?.isAborted()) {
          throw new CatalogProjectionTimeoutError('commit_projection_batch', guard.timeoutMs);
        }
        const chunk = activeOps
          .slice(i, i + BATCH_WRITE_LIMIT)
          .filter((op) => (typeof op === 'function' ? true : !op.isActive || op.isActive()));
        if (chunk.length === 0) continue;
        const batch = writeBatch(db);
        for (const op of chunk) {
          if (typeof op === 'function') {
            op(batch);
          } else {
            op.apply(batch);
          }
        }
        await batch.commit();
        committedOps += chunk.length;
      }
      return committedOps;
    } finally {
      releaseTail();
      if (shopCommitQueue.get(shopId) === currentTail) {
        shopCommitQueue.delete(shopId);
      }
    }
  })();

  // Prevent unhandled rejections if the caller times out before the underlying commit settles.
  executionPromise.catch(() => undefined);

  if (guard) {
    return await guard.run('commit_projection_batch', executionPromise);
  }
  return await executionPromise;
}

export async function syncCatalogProjectionsForProducts(
  shopId: string,
  productIds: string[],
  options?: {
    preloadedProducts?: Product[];
    allowedStaffUids?: string[];
    pendingReservedByProduct?: Map<string, number>;
    syncStaff?: boolean;
    syncStorefront?: boolean;
    suppressRetryEnqueue?: boolean;
    throwOnError?: boolean;
    timeoutMs?: number;
  }
): Promise<{ written: number; deleted: number }> {
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean)));
  if (!shopId || uniqueIds.length === 0) {
    return { written: 0, deleted: 0 };
  }

  const stopTimer = startPerfTimer();
  const syncStaff = options?.syncStaff !== false;
  const syncStorefront =
    options?.syncStorefront !== undefined
      ? options.syncStorefront
      : getStorefrontCatalogEnabled(shopId);

  if (!syncStaff && !syncStorefront) {
    return { written: 0, deleted: 0 };
  }

  const runEpoch = ++syncEpochCounter;
  for (const pid of uniqueIds) {
    latestProductSyncEpoch.set(`${shopId}::${pid}`, runEpoch);
  }
  const isLatestForProduct = (pid: string): boolean =>
    latestProductSyncEpoch.get(`${shopId}::${pid}`) === runEpoch;

  const guard = createProjectionTimeoutGuard(options?.timeoutMs ?? configuredProjectionTimeoutMs);

  try {
    const prodMap = new Map<string, Product>();
    const missingIds: string[] = [];
    const preloadedMap = new Map((options?.preloadedProducts || []).map((p) => [p.id, p]));
    for (const pid of uniqueIds) {
      const p = preloadedMap.get(pid);
      if (p) {
        prodMap.set(pid, p);
      } else {
        missingIds.push(pid);
      }
    }

    const [fetchedMap, allowedStaffUids, pendingReserved] = await Promise.all([
      missingIds.length > 0
        ? fetchProductsMapByIds(shopId, missingIds, guard)
        : Promise.resolve(new Map<string, Product>()),
      syncStaff
        ? resolveAllowedStaffUids(shopId, options?.allowedStaffUids, guard)
        : Promise.resolve<string[]>([]),
      syncStorefront
        ? resolvePendingReservations(shopId, options?.pendingReservedByProduct, guard)
        : Promise.resolve(new Map<string, number>()),
    ]);

    if (guard.isAborted()) {
      throw new CatalogProjectionTimeoutError('sync_catalog_reads', guard.timeoutMs);
    }

    for (const [id, prod] of fetchedMap.entries()) {
      prodMap.set(id, prod);
    }

    const ops: BatchOp[] = [];
    let written = 0;
    let deleted = 0;
    const deletedCandidateIds: string[] = [];

    for (const pid of uniqueIds) {
      if (!isLatestForProduct(pid)) {
        continue;
      }
      const product = prodMap.get(pid);
      if (!product) {
        deletedCandidateIds.push(pid);
        continue;
      }
      if (syncStaff) {
        const staffPayload = buildStaffCatalogDocPayload(shopId, product, allowedStaffUids);
        ops.push({
          apply: (batch) => {
            batch.set(doc(db, 'shops', shopId, 'staffCatalog', pid), {
              ...staffPayload,
              updatedAt: serverTimestamp(),
            });
          },
          isActive: () => isLatestForProduct(pid),
        });
        written += 1;
      }
      if (syncStorefront) {
        const reservedQty = pendingReserved.get(pid) || 0;
        const sfPayload = buildStorefrontCatalogDocPayload(shopId, product, reservedQty);
        ops.push({
          apply: (batch) => {
            batch.set(doc(db, 'shops', shopId, 'storefrontCatalog', pid), {
              ...sfPayload,
              updatedAt: serverTimestamp(),
            });
          },
          isActive: () => isLatestForProduct(pid),
        });
        written += 1;
      }
    }

    // Check existence before staging delete() because firestore.rules checks existing().ownerUid
    if (deletedCandidateIds.length > 0) {
      await Promise.all(
        deletedCandidateIds.map(async (pid) => {
          if (guard.isAborted() || !isLatestForProduct(pid)) {
            return;
          }
          if (syncStaff) {
            const staffRef = doc(db, 'shops', shopId, 'staffCatalog', pid);
            const snap = await guard.run('check_staff_projection_exists', getDoc(staffRef));
            if (!guard.isAborted() && isLatestForProduct(pid) && snap.exists()) {
              ops.push({
                apply: (batch) => batch.delete(staffRef),
                isActive: () => isLatestForProduct(pid),
              });
              deleted += 1;
            }
          }
          if (syncStorefront) {
            const sfRef = doc(db, 'shops', shopId, 'storefrontCatalog', pid);
            const snap = await guard.run('check_storefront_projection_exists', getDoc(sfRef));
            if (!guard.isAborted() && isLatestForProduct(pid) && snap.exists()) {
              ops.push({
                apply: (batch) => batch.delete(sfRef),
                isActive: () => isLatestForProduct(pid),
              });
              deleted += 1;
            }
          }
        })
      );
    }

    if (guard.isAborted()) {
      throw new CatalogProjectionTimeoutError('sync_catalog_pre_commit', guard.timeoutMs);
    }

    const committedOps = ops.length > 0 ? await commitBatchOps(shopId, ops, guard) : 0;

    recordPerfMetric(
      'firebase_tx',
      'write_through_catalog_projection',
      stopTimer(),
      { products: uniqueIds.length, syncStaff, syncStorefront },
      { docsWritten: committedOps }
    );

    return { written, deleted };
  } catch (err) {
    guard.abort();
    if (!options?.suppressRetryEnqueue && !isQuotaExhaustedError(err)) {
      const nonSupersededIds = uniqueIds.filter(isLatestForProduct);
      if (nonSupersededIds.length > 0) {
        enqueueCatalogProjectionRetry(shopId, nonSupersededIds);
      }
    }
    if (options?.throwOnError) {
      throw err;
    }
    console.warn('Write-through catalog projection sync deferred to retry queue:', err);
    return { written: 0, deleted: 0 };
  }
}

export function scheduleCatalogProjectionSync(shopId: string, productIds: string[]): void {
  const cleaned = productIds.filter(Boolean);
  if (!shopId || cleaned.length === 0) return;

  let set = pendingScheduledProductIds.get(shopId);
  if (!set) {
    set = new Set<string>();
    pendingScheduledProductIds.set(shopId, set);
  }
  for (const pid of cleaned) {
    set.add(pid);
  }

  const existingTimer = pendingScheduledTimers.get(shopId);
  if (existingTimer !== undefined) {
    clearTimeout(existingTimer);
  }

  const timer = setTimeout(() => {
    pendingScheduledTimers.delete(shopId);
    const queuedSet = pendingScheduledProductIds.get(shopId);
    pendingScheduledProductIds.delete(shopId);
    if (!queuedSet || queuedSet.size === 0) return;
    void syncCatalogProjectionsForProducts(shopId, Array.from(queuedSet));
  }, 15);

  pendingScheduledTimers.set(shopId, timer);
}

export async function flushScheduledCatalogProjectionSync(shopId: string): Promise<void> {
  const timer = pendingScheduledTimers.get(shopId);
  if (timer !== undefined) {
    clearTimeout(timer);
    pendingScheduledTimers.delete(shopId);
  }
  const queuedSet = pendingScheduledProductIds.get(shopId);
  pendingScheduledProductIds.delete(shopId);
  if (!queuedSet || queuedSet.size === 0) return;
  await syncCatalogProjectionsForProducts(shopId, Array.from(queuedSet), {
    throwOnError: false,
  });
}

export async function flushPendingCatalogProjectionRetries(shopId: string): Promise<number> {
  if (!shopId) return 0;
  const { ids: queued, seqById } = snapshotCatalogProjectionRetries(shopId);
  if (queued.length === 0) return 0;

  try {
    await syncCatalogProjectionsForProducts(shopId, queued, {
      suppressRetryEnqueue: true,
      throwOnError: true,
    });
    removeCatalogProjectionRetries(shopId, queued, seqById);
    return queued.length;
  } catch {
    return 0;
  }
}

export async function syncCatalogProjectionsForStaffChange(
  shopId: string,
  staffList?: StaffMember[],
  preloadedProducts?: Product[]
): Promise<{ updatedCount: number }> {
  if (!shopId) return { updatedCount: 0 };
  const allowedStaffUids = staffList
    ? computeAllowedStaffUidsFromList(staffList)
    : await resolveAllowedStaffUids(shopId);
  setCachedCatalogProjectionContext(shopId, { allowedStaffUids });

  if (preloadedProducts && preloadedProducts.length > 0) {
    const ops = preloadedProducts.map((product) => (batch: ReturnType<typeof writeBatch>) => {
      const payload = buildStaffCatalogDocPayload(shopId, product, allowedStaffUids);
      batch.set(doc(db, 'shops', shopId, 'staffCatalog', product.id), {
        ...payload,
        updatedAt: serverTimestamp(),
      });
    });
    await commitBatchOps(shopId, ops);
    return { updatedCount: preloadedProducts.length };
  }

  const result = await rebuildAllCatalogProjections(shopId, {
    syncStaff: true,
    syncStorefront: false,
    allowedStaffUids,
  });
  return { updatedCount: result.processedProducts };
}

export interface RebuildCatalogProgress {
  processedProducts: number;
  totalProducts: number | null;
  writtenOps: number;
  deletedOps: number;
}

async function fetchPaginatedCatalogChunk<T extends { id: string }>(
  shopId: string,
  colName: 'products' | 'staffCatalog' | 'storefrontCatalog',
  cursor: QueryDocumentSnapshot | null,
  useNameOrdering: boolean
): Promise<{
  items: T[];
  lastDoc: QueryDocumentSnapshot | null;
  hasMore: boolean;
}> {
  const colRef = collection(db, 'shops', shopId, colName);
  const constraints = useNameOrdering
    ? [
        where('ownerUid', '==', shopId),
        orderBy('name', 'asc'),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(PAGINATION_BATCH_SIZE),
      ]
    : [
        where('ownerUid', '==', shopId),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(PAGINATION_BATCH_SIZE),
      ];
  const snap = await getDocs(query(colRef, ...constraints));
  return {
    items: snap.docs.map((d) => ({ id: d.id, ...(d.data() as Omit<T, 'id'>) }) as T),
    lastDoc: snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null,
    hasMore: snap.docs.length === PAGINATION_BATCH_SIZE,
  };
}

export async function rebuildAllCatalogProjections(
  shopId: string,
  options?: {
    syncStaff?: boolean;
    syncStorefront?: boolean;
    allowedStaffUids?: string[];
    onProgress?: (progress: RebuildCatalogProgress) => void;
  }
): Promise<RebuildCatalogProgress> {
  if (!shopId) {
    return { processedProducts: 0, totalProducts: 0, writtenOps: 0, deletedOps: 0 };
  }

  const { ids: initialRetryIds, seqById: initialRetrySeqById } =
    snapshotCatalogProjectionRetries(shopId);

  const syncStaff = options?.syncStaff !== false;
  const syncStorefront =
    options?.syncStorefront !== undefined
      ? options.syncStorefront
      : getStorefrontCatalogEnabled(shopId);

  let totalProducts: number | null = null;
  try {
    if (typeof getCountFromServer === 'function') {
      const cntSnap = await getCountFromServer(
        query(collection(db, 'shops', shopId, 'products'), where('ownerUid', '==', shopId))
      );
      totalProducts = Number(cntSnap.data()?.count ?? 0);
    }
  } catch {
    totalProducts = null;
  }

  const [allowedStaffUids, pendingReserved] = await Promise.all([
    syncStaff
      ? options?.allowedStaffUids
        ? Promise.resolve(options.allowedStaffUids.slice(0, 50))
        : (async () => {
            projectionContextCache.delete(shopId);
            return resolveAllowedStaffUids(shopId);
          })()
      : Promise.resolve<string[]>([]),
    syncStorefront
      ? (async () => {
          const cur = projectionContextCache.get(shopId);
          if (cur) {
            delete cur.pendingReservedByProduct;
          }
          return resolvePendingReservations(shopId);
        })()
      : Promise.resolve(new Map<string, number>()),
  ]);

  const activeProductIds = new Set<string>();
  let processedProducts = 0;
  let writtenOps = 0;
  let deletedOps = 0;
  let productCursor: QueryDocumentSnapshot | null = null;
  let hasMoreProducts = true;
  const useNameOrder = typeof orderBy === 'function';

  while (hasMoreProducts) {
    const page: {
      items: Product[];
      lastDoc: QueryDocumentSnapshot | null;
      hasMore: boolean;
    } = await fetchPaginatedCatalogChunk<Product>(
      shopId,
      'products',
      productCursor,
      useNameOrder
    );
    const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

    for (const product of page.items) {
      activeProductIds.add(product.id);
      if (syncStaff) {
        const staffPayload = buildStaffCatalogDocPayload(shopId, product, allowedStaffUids);
        ops.push((batch) => {
          batch.set(doc(db, 'shops', shopId, 'staffCatalog', product.id), {
            ...staffPayload,
            updatedAt: serverTimestamp(),
          });
        });
        writtenOps += 1;
      }
      if (syncStorefront) {
        const reserved = pendingReserved.get(product.id) || 0;
        const sfPayload = buildStorefrontCatalogDocPayload(shopId, product, reserved);
        ops.push((batch) => {
          batch.set(doc(db, 'shops', shopId, 'storefrontCatalog', product.id), {
            ...sfPayload,
            updatedAt: serverTimestamp(),
          });
        });
        writtenOps += 1;
      }
    }

    if (ops.length > 0) {
      await commitBatchOps(shopId, ops);
    }

    processedProducts += page.items.length;
    options?.onProgress?.({
      processedProducts,
      totalProducts,
      writtenOps,
      deletedOps,
    });

    productCursor = page.lastDoc;
    hasMoreProducts = page.hasMore && page.lastDoc !== null;
    if (!hasMoreProducts || page.items.length === 0) break;
  }

  const pruneOrphans = async (colName: 'staffCatalog' | 'storefrontCatalog') => {
    let cursor: QueryDocumentSnapshot | null = null;
    let hasMore = true;
    while (hasMore) {
      const page: {
        items: Array<{ id: string; productId?: string }>;
        lastDoc: QueryDocumentSnapshot | null;
        hasMore: boolean;
      } = await fetchPaginatedCatalogChunk<{ id: string; productId?: string }>(
        shopId,
        colName,
        cursor,
        false
      );
      const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];
      for (const item of page.items) {
        const pid = item.productId || item.id;
        if (!activeProductIds.has(pid)) {
          ops.push((batch) => {
            batch.delete(doc(db, 'shops', shopId, colName, item.id));
          });
          deletedOps += 1;
        }
      }
      if (ops.length > 0) {
        await commitBatchOps(shopId, ops);
      }
      cursor = page.lastDoc;
      hasMore = page.hasMore && page.lastDoc !== null;
      if (!hasMore || page.items.length === 0) break;
    }
  };

  if (syncStaff) {
    await pruneOrphans('staffCatalog');
  }
  if (syncStorefront) {
    await pruneOrphans('storefrontCatalog');
  }

  removeCatalogProjectionRetries(shopId, initialRetryIds, initialRetrySeqById);
  options?.onProgress?.({
    processedProducts,
    totalProducts,
    writtenOps,
    deletedOps,
  });

  return {
    processedProducts,
    totalProducts,
    writtenOps,
    deletedOps,
  };
}
