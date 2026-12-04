import type {
  DiscordLowInventoryItem,
  DiscordLowInventoryNotificationPayload,
} from '../../shared/discordSchema';
import type { Product, Supplier } from '../types/shop';
import { roundStockQty } from '../utils/packaging';
import { enqueueDiscordTransaction } from './discordNotificationService';

const LOW_INVENTORY_STATE_STORAGE_PREFIX = 'cm_low_stock_state_v1_';
export const DEFAULT_LOW_INVENTORY_DEBOUNCE_MS = 1500;
const MAX_COALESCE_WAIT_MS = 4000;
export const MAX_LOW_INVENTORY_PAYLOAD_ITEMS = 60;

export type ProductLowStockStatus = 'ok' | 'low';

export interface ProductAlertStateRecord {
  status: ProductLowStockStatus;
  episodeSeq: number;
}

export interface ShopLowStockPersistedState {
  initialized: boolean;
  products: Record<string, ProductAlertStateRecord>;
}

interface PendingShopMonitor {
  shopId: string;
  products: Product[];
  suppliers: Supplier[];
  debounceMs: number;
  evalTimerId: ReturnType<typeof setTimeout> | null;
  flushTimerId: ReturnType<typeof setTimeout> | null;
  firstBufferedAtMs: number | null;
  pendingEpisodes: Map<string, number>; // productId -> episodeSeq
  hasUnprocessedSnapshot: boolean;
}

const shopMonitors = new Map<string, PendingShopMonitor>();
let lifecycleListenersBound = false;

function getStateStorageKey(shopId: string): string {
  return `${LOW_INVENTORY_STATE_STORAGE_PREFIX}${shopId}`;
}

function readPersistedLowStockState(shopId: string): ShopLowStockPersistedState {
  const empty: ShopLowStockPersistedState = { initialized: false, products: {} };
  if (typeof window === 'undefined' || !shopId) return empty;
  try {
    const raw = window.localStorage.getItem(getStateStorageKey(shopId));
    if (!raw) return empty;
    const parsed = JSON.parse(raw) as Partial<ShopLowStockPersistedState> | null;
    if (!parsed || typeof parsed !== 'object') return empty;
    const products: Record<string, ProductAlertStateRecord> = {};
    if (parsed.products && typeof parsed.products === 'object') {
      for (const [productId, rec] of Object.entries(parsed.products)) {
        if (!rec || typeof rec !== 'object') continue;
        const status = (rec as { status?: unknown }).status === 'low' ? 'low' : 'ok';
        const rawSeq = Number((rec as { episodeSeq?: unknown }).episodeSeq);
        const episodeSeq = Number.isFinite(rawSeq) && rawSeq >= 0 ? Math.floor(rawSeq) : 0;
        products[productId] = { status, episodeSeq };
      }
    }
    return {
      initialized: Boolean(parsed.initialized),
      products,
    };
  } catch {
    return empty;
  }
}

function writePersistedLowStockState(shopId: string, state: ShopLowStockPersistedState): void {
  if (typeof window === 'undefined' || !shopId) return;
  try {
    window.localStorage.setItem(getStateStorageKey(shopId), JSON.stringify(state));
  } catch {
    // Ignore storage quota or restricted context errors
  }
}

function formatQtyText(val: number): string {
  const safe = Number.isFinite(val) ? val : 0;
  return new Intl.NumberFormat('en-PK', { maximumFractionDigits: 2 }).format(safe);
}

/**
 * Only active products with an explicit positive minimum threshold participate
 * in threshold-crossing Discord notifications.
 */
export function isLowInventoryEligible(product: Product): boolean {
  return (
    product.isActive !== false &&
    typeof product.minStockLevel === 'number' &&
    Number.isFinite(product.minStockLevel) &&
    roundStockQty(product.minStockLevel) > 0
  );
}

export function isProductAtOrBelowMinStock(product: Product): boolean {
  if (!isLowInventoryEligible(product)) return false;
  if (typeof product.currentStock !== 'number' || !Number.isFinite(product.currentStock)) {
    return false;
  }
  return roundStockQty(product.currentStock) <= roundStockQty(product.minStockLevel);
}

/**
 * Calculates a suggested order quantity ONLY when reliable stock target data exists
 * (maxStockLevel is finite, strictly greater than minStockLevel, and strictly greater
 * than current stock). Never invents an arbitrary fallback multiplier.
 */
export function computeReliableSuggestedOrderQty(product: Product): number | undefined {
  if (
    typeof product.maxStockLevel !== 'number' ||
    !Number.isFinite(product.maxStockLevel) ||
    typeof product.minStockLevel !== 'number' ||
    !Number.isFinite(product.minStockLevel)
  ) {
    return undefined;
  }
  const maxTarget = roundStockQty(product.maxStockLevel);
  const minLevel = roundStockQty(product.minStockLevel);
  if (maxTarget <= 0 || maxTarget <= minLevel) {
    return undefined;
  }
  const current = Math.max(
    0,
    roundStockQty(Number.isFinite(product.currentStock) ? product.currentStock : 0)
  );
  const diff = roundStockQty(maxTarget - current);
  return diff > 0 ? diff : undefined;
}

export function buildSupplierReplenishmentMessage(input: {
  productName: string;
  brandName?: string;
  sku?: string;
  currentStock: number;
  minStockLevel: number;
  unit: string;
  suggestedOrderQty?: number;
  supplierName: string;
}): string {
  const supplierLabel =
    input.supplierName && input.supplierName !== 'Unassigned Supplier'
      ? input.supplierName.trim()
      : 'Supplier';
  const metaParts: string[] = [];
  if (input.brandName?.trim()) metaParts.push(input.brandName.trim());
  if (input.sku?.trim()) metaParts.push(`SKU: ${input.sku.trim()}`);
  const meta = metaParts.length > 0 ? ` (${metaParts.join(', ')})` : '';
  const unit = (input.unit || 'Unit').trim();
  const currStr = `${formatQtyText(input.currentStock)} ${unit}`;
  const minStr = `${formatQtyText(input.minStockLevel)} ${unit}`;

  if (typeof input.suggestedOrderQty === 'number' && input.suggestedOrderQty > 0) {
    const orderStr = `${formatQtyText(input.suggestedOrderQty)} ${unit}`;
    return `Hi ${supplierLabel}, please restock ${input.productName}${meta}. Order qty: ${orderStr} (Current: ${currStr}, Min: ${minStr}).`;
  }
  return `Hi ${supplierLabel}, please replenish ${input.productName}${meta}. Current stock: ${currStr} (Min: ${minStr}). Please confirm restock qty.`;
}

function getOptionalProductSku(product: Product): string | undefined {
  const raw = (product as Product & { sku?: unknown }).sku;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  return trimmed ? trimmed : undefined;
}

export function buildLowInventoryItem(
  product: Product,
  suppliersById: Map<string, Supplier>,
  suppliersByNameLower?: Map<string, Supplier>
): DiscordLowInventoryItem {
  const byId = product.supplierId ? suppliersById.get(product.supplierId) : undefined;
  const normalizedSupplierName = (product.supplierName || '').trim().toLowerCase();
  const byName =
    !byId && normalizedSupplierName && suppliersByNameLower
      ? suppliersByNameLower.get(normalizedSupplierName)
      : undefined;
  const supplier = byId || byName;

  const unit = (product.baseUnit || product.unit || 'Piece').trim() || 'Piece';
  const currentStock = roundStockQty(Number.isFinite(product.currentStock) ? product.currentStock : 0);
  const minStockLevel = roundStockQty(
    Number.isFinite(product.minStockLevel) ? product.minStockLevel : 0
  );
  const maxStockLevel =
    typeof product.maxStockLevel === 'number' &&
    Number.isFinite(product.maxStockLevel) &&
    roundStockQty(product.maxStockLevel) > 0
      ? roundStockQty(product.maxStockLevel)
      : undefined;
  const suggestedOrderQty = computeReliableSuggestedOrderQty(product);
  const supplierName =
    (supplier?.name || product.supplierName || '').trim() || 'Unassigned Supplier';
  const sku = getOptionalProductSku(product);
  const brandName = product.brandName?.trim() || undefined;
  const supplierPhone = supplier?.phone?.trim() || undefined;
  const supplierEmail = supplier?.email?.trim() || undefined;
  const supplierAddress = supplier?.address?.trim() || undefined;

  const replenishmentMessage = buildSupplierReplenishmentMessage({
    productName: product.name,
    brandName,
    sku,
    currentStock,
    minStockLevel,
    unit,
    suggestedOrderQty,
    supplierName,
  });

  return {
    productId: product.id,
    productName: product.name,
    ...(brandName ? { brandName } : {}),
    ...(sku ? { sku } : {}),
    currentStock,
    minStockLevel,
    ...(maxStockLevel !== undefined ? { maxStockLevel } : {}),
    unit,
    ...(suggestedOrderQty !== undefined ? { suggestedOrderQty } : {}),
    ...(supplier?.id || product.supplierId ? { supplierId: supplier?.id || product.supplierId } : {}),
    supplierName,
    ...(supplierPhone ? { supplierPhone } : {}),
    ...(supplierEmail ? { supplierEmail } : {}),
    ...(supplierAddress ? { supplierAddress } : {}),
    replenishmentMessage,
  };
}

/**
 * Computes a short, collision-resistant deterministic dedupeId from sorted
 * `(productId, episodeSeq)` pairs so concurrent tabs/devices or retries on the
 * exact same low-stock transition batch deduplicate safely on client and server.
 */
export function computeLowInventoryDedupeId(
  episodes: Array<{ productId: string; episodeSeq: number }>
): string {
  const canonical = [...episodes]
    .sort((a, b) => a.productId.localeCompare(b.productId))
    .map((e) => `${e.productId}@${e.episodeSeq}`)
    .join('|');

  let h1 = 0x811c9dc5;
  let h2 = 0x9e3779b1;
  for (let i = 0; i < canonical.length; i += 1) {
    const c = canonical.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 = Math.imul(h2 ^ (c + i + 1), 0x85ebca6b);
  }
  const hex1 = (h1 >>> 0).toString(16).padStart(8, '0');
  const hex2 = (h2 >>> 0).toString(16).padStart(8, '0');
  return `low_v1_${episodes.length}_${hex1}${hex2}`;
}

function compareLowInventoryUrgency(a: DiscordLowInventoryItem, b: DiscordLowInventoryItem): number {
  const aZero = a.currentStock <= 0 ? 0 : 1;
  const bZero = b.currentStock <= 0 ? 0 : 1;
  if (aZero !== bZero) return aZero - bZero;

  const aRatio = a.minStockLevel > 0 ? a.currentStock / a.minStockLevel : 1;
  const bRatio = b.minStockLevel > 0 ? b.currentStock / b.minStockLevel : 1;
  if (aRatio !== bRatio) return aRatio - bRatio;

  return a.productName.localeCompare(b.productName);
}

/**
 * Evaluates a shop's latest products snapshot against persisted episode state.
 * - Initial unseeded baseline sets `initialized = true` without triggering a flood
 *   for legacy pre-existing low-stock items.
 * - Subsequent transitions `ok -> low` (or newly created low-stock products during an
 *   active session) increment `episodeSeq` and return newly triggered episodes.
 * - Replenishing above `minStockLevel` resets status to `'ok'` so a future drop
 *   triggers a fresh episode notification.
 * - Staying `'low'` across sales/refreshes/syncs produces zero new episodes.
 */
export function evaluateLowInventoryStateTransitions(
  shopId: string,
  products: Product[],
  options?: { allowInitialAlert?: boolean }
): Array<{ productId: string; episodeSeq: number }> {
  if (!shopId) return [];

  const prev = readPersistedLowStockState(shopId);
  const nextProductsState: Record<string, ProductAlertStateRecord> = {};
  const newlyTriggered: Array<{ productId: string; episodeSeq: number }> = [];
  let stateChanged = !prev.initialized;

  const seenIds = new Set<string>();

  for (const product of products) {
    if (!product?.id) continue;
    seenIds.add(product.id);

    const prevRec = prev.products[product.id];
    const eligible = isLowInventoryEligible(product);
    const currentlyLow = eligible && isProductAtOrBelowMinStock(product);

    if (!prev.initialized && !options?.allowInitialAlert) {
      if (currentlyLow) {
        nextProductsState[product.id] = { status: 'low', episodeSeq: 1 };
        stateChanged = true;
      } else if (prevRec) {
        stateChanged = true;
      }
      continue;
    }

    if (!eligible) {
      if (prevRec) {
        if (prevRec.episodeSeq > 0) {
          nextProductsState[product.id] = {
            status: 'ok',
            episodeSeq: prevRec.episodeSeq,
          };
          if (prevRec.status !== 'ok') {
            stateChanged = true;
          }
        } else {
          // Prune legacy untripped healthy record
          stateChanged = true;
        }
      }
      continue;
    }

    if (!prevRec) {
      if (currentlyLow) {
        const nextSeq = 1;
        nextProductsState[product.id] = { status: 'low', episodeSeq: nextSeq };
        newlyTriggered.push({ productId: product.id, episodeSeq: nextSeq });
        stateChanged = true;
      }
      // Healthy untripped products stay omitted from localStorage (equivalent to ok/episodeSeq 0)
      continue;
    }

    if (prevRec.status === 'ok' && currentlyLow) {
      const nextSeq = prevRec.episodeSeq + 1;
      nextProductsState[product.id] = { status: 'low', episodeSeq: nextSeq };
      newlyTriggered.push({ productId: product.id, episodeSeq: nextSeq });
      stateChanged = true;
    } else if (prevRec.status === 'low' && !currentlyLow) {
      nextProductsState[product.id] = { status: 'ok', episodeSeq: prevRec.episodeSeq };
      stateChanged = true;
    } else if (prevRec.status === 'ok' && prevRec.episodeSeq === 0) {
      // Prune legacy untripped healthy entry on sight
      stateChanged = true;
    } else {
      nextProductsState[product.id] = prevRec;
    }
  }

  if (!stateChanged) {
    for (const prevId of Object.keys(prev.products)) {
      if (!seenIds.has(prevId)) {
        stateChanged = true;
        break;
      }
    }
  }

  if (stateChanged) {
    writePersistedLowStockState(shopId, {
      initialized: true,
      products: nextProductsState,
    });
  }

  return newlyTriggered;
}

function getOrCreateShopMonitor(shopId: string, debounceMs: number): PendingShopMonitor {
  let monitor = shopMonitors.get(shopId);
  if (!monitor) {
    monitor = {
      shopId,
      products: [],
      suppliers: [],
      debounceMs,
      evalTimerId: null,
      flushTimerId: null,
      firstBufferedAtMs: null,
      pendingEpisodes: new Map(),
      hasUnprocessedSnapshot: false,
    };
    shopMonitors.set(shopId, monitor);
  } else {
    monitor.debounceMs = debounceMs;
  }
  return monitor;
}

function runEvaluationPassForMonitor(monitor: PendingShopMonitor): void {
  if (!monitor.hasUnprocessedSnapshot) return;
  monitor.hasUnprocessedSnapshot = false;

  const triggered = evaluateLowInventoryStateTransitions(monitor.shopId, monitor.products);
  const currentById = new Map(monitor.products.map((p) => [p.id, p]));

  // Drop any previously buffered product that was replenished, deactivated, or deleted before flush
  for (const productId of monitor.pendingEpisodes.keys()) {
    const currentProduct = currentById.get(productId);
    if (!currentProduct || !isProductAtOrBelowMinStock(currentProduct)) {
      monitor.pendingEpisodes.delete(productId);
    }
  }

  for (const ep of triggered) {
    monitor.pendingEpisodes.set(ep.productId, ep.episodeSeq);
  }

  if (monitor.pendingEpisodes.size === 0) {
    if (monitor.flushTimerId !== null) {
      clearTimeout(monitor.flushTimerId);
      monitor.flushTimerId = null;
    }
    monitor.firstBufferedAtMs = null;
    return;
  }

  if (monitor.firstBufferedAtMs === null) {
    monitor.firstBufferedAtMs = Date.now();
  }
  scheduleFlushTimer(monitor);
}

function scheduleFlushTimer(monitor: PendingShopMonitor): void {
  if (monitor.flushTimerId !== null) {
    clearTimeout(monitor.flushTimerId);
    monitor.flushTimerId = null;
  }

  const elapsedSinceFirst =
    monitor.firstBufferedAtMs !== null ? Date.now() - monitor.firstBufferedAtMs : 0;
  const remainingMaxWait = Math.max(0, MAX_COALESCE_WAIT_MS - elapsedSinceFirst);
  const delayMs =
    monitor.debounceMs <= 0 ? 0 : Math.min(monitor.debounceMs, Math.max(50, remainingMaxWait));

  monitor.flushTimerId = setTimeout(() => {
    monitor.flushTimerId = null;
    flushPendingLowInventoryNotifications(monitor.shopId);
  }, delayMs);
}

export function buildCombinedLowInventoryPayload(
  products: Product[],
  suppliers: Supplier[],
  episodes: Array<{ productId: string; episodeSeq: number }>,
  triggeredAtIso = new Date().toISOString()
): DiscordLowInventoryNotificationPayload | null {
  if (episodes.length === 0) return null;

  const productById = new Map(products.map((p) => [p.id, p]));
  const suppliersById = new Map(suppliers.map((s) => [s.id, s]));
  const suppliersByNameLower = new Map<string, Supplier>();
  for (const s of suppliers) {
    const key = (s.name || '').trim().toLowerCase();
    if (key && !suppliersByNameLower.has(key)) {
      suppliersByNameLower.set(key, s);
    }
  }

  const validEpisodes: Array<{ productId: string; episodeSeq: number }> = [];
  const items: DiscordLowInventoryItem[] = [];

  for (const ep of episodes) {
    const product = productById.get(ep.productId);
    if (!product || !isProductAtOrBelowMinStock(product)) continue;
    validEpisodes.push(ep);
    items.push(buildLowInventoryItem(product, suppliersById, suppliersByNameLower));
  }

  if (items.length === 0) return null;

  items.sort(compareLowInventoryUrgency);
  const boundedItems = items.slice(0, MAX_LOW_INVENTORY_PAYLOAD_ITEMS);

  return {
    type: 'low_inventory',
    dedupeId: computeLowInventoryDedupeId(validEpisodes),
    triggeredAt: triggeredAtIso,
    totalAffectedCount: items.length,
    items: boundedItems,
  };
}

/**
 * Synchronously converts any buffered threshold-crossing episodes for a shop into a
 * single combined Discord notification job in the persistent background queue.
 * Safe to invoke on page unload, shop switch, or after debounce window expires.
 */
export function flushPendingLowInventoryNotifications(shopId?: string): void {
  const targets = shopId
    ? ([shopMonitors.get(shopId)].filter(Boolean) as PendingShopMonitor[])
    : Array.from(shopMonitors.values());

  for (const monitor of targets) {
    if (monitor.evalTimerId !== null) {
      clearTimeout(monitor.evalTimerId);
      monitor.evalTimerId = null;
    }
    if (monitor.hasUnprocessedSnapshot) {
      runEvaluationPassForMonitor(monitor);
    }
    if (monitor.flushTimerId !== null) {
      clearTimeout(monitor.flushTimerId);
      monitor.flushTimerId = null;
    }
    monitor.firstBufferedAtMs = null;

    if (monitor.pendingEpisodes.size === 0) continue;

    const episodes = Array.from(monitor.pendingEpisodes.entries()).map(
      ([productId, episodeSeq]) => ({ productId, episodeSeq })
    );
    monitor.pendingEpisodes.clear();

    const payload = buildCombinedLowInventoryPayload(
      monitor.products,
      monitor.suppliers,
      episodes
    );
    if (payload) {
      enqueueDiscordTransaction(monitor.shopId, payload);
    }
  }
}

function bindLifecycleFlushListeners(): void {
  if (lifecycleListenersBound || typeof window === 'undefined') return;
  lifecycleListenersBound = true;
  window.addEventListener('pagehide', () => {
    flushPendingLowInventoryNotifications();
  });
  window.addEventListener('beforeunload', () => {
    flushPendingLowInventoryNotifications();
  });
}

/**
 * Non-blocking background scheduler invoked by ShopDataContext when owner live
 * `products` or `suppliers` change. Schedules transition evaluation asynchronously
 * off the UI/save frame and coalesces rapid stock movements into ONE Discord alert.
 */
export function scheduleLowInventoryEvaluation(
  shopId: string,
  products: Product[],
  suppliers: Supplier[],
  options?: { debounceMs?: number }
): void {
  if (!shopId) return;
  bindLifecycleFlushListeners();

  const debounceMs = options?.debounceMs ?? DEFAULT_LOW_INVENTORY_DEBOUNCE_MS;
  const monitor = getOrCreateShopMonitor(shopId, debounceMs);
  monitor.products = products;
  monitor.suppliers = suppliers;
  monitor.hasUnprocessedSnapshot = true;

  if (monitor.evalTimerId !== null) {
    clearTimeout(monitor.evalTimerId);
  }
  monitor.evalTimerId = setTimeout(() => {
    monitor.evalTimerId = null;
    runEvaluationPassForMonitor(monitor);
  }, 0);
}

/**
 * Seeds or resets persisted baseline state explicitly when needed (primarily for tests).
 */
export function seedLowInventoryBaseline(shopId: string, products: Product[]): void {
  evaluateLowInventoryStateTransitions(shopId, products);
}

export function __resetLowInventoryMonitorForTest(): void {
  for (const monitor of shopMonitors.values()) {
    if (monitor.evalTimerId !== null) clearTimeout(monitor.evalTimerId);
    if (monitor.flushTimerId !== null) clearTimeout(monitor.flushTimerId);
  }
  shopMonitors.clear();
}
