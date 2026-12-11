import {
  collection,
  count,
  getAggregateFromServer,
  getCountFromServer,
  getDocs,
  limit,
  orderBy,
  query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  startAfter,
  sum,
  Timestamp,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { isNetworkOrOfflineError } from './offlineSyncService';
import type {
  AuditLog,
  BackupRecord,
  StaffSale,
  StockAdjustment,
  WebsiteOrderHeader,
  WebsiteOrderItem,
  WebsiteOrderStatus,
} from '../types/shop';

export const AUDIT_LOGS_LIVE_LIMIT = 100;
export const BACKUPS_LIVE_LIMIT = 50;
export const STOCK_ADJUSTMENTS_LIVE_LIMIT = 100;
export const STAFF_SALES_LIVE_LIMIT = 100;
export const HISTORICAL_PAGE_SIZE = 50;

export const ACTIVE_WEBSITE_ORDER_STATUSES: WebsiteOrderStatus[] = [
  'Pending Confirmation',
  'Confirmed',
  'Out for Delivery',
];

export const HISTORICAL_WEBSITE_ORDER_STATUSES: WebsiteOrderStatus[] = [
  'Delivered',
  'Cancelled/Rejected',
];

export interface PaginatedResult<T> {
  items: T[];
  lastDoc: QueryDocumentSnapshot | null;
  hasMore: boolean;
}

export interface PageQueryOptions {
  pageSize?: number;
  afterDoc?: QueryDocumentSnapshot | null;
  afterValue?: unknown;
}

export function mergeByIdKeepingPrimary<T extends { id: string }>(
  primary: T[],
  secondary: T[]
): T[] {
  if (secondary.length === 0) return primary;
  const byId = new Map<string, T>();
  for (const item of primary) {
    if (item?.id) byId.set(item.id, item);
  }
  for (const item of secondary) {
    if (item?.id && !byId.has(item.id)) {
      byId.set(item.id, item);
    }
  }
  return Array.from(byId.values());
}

export function getKarachiDayTimestampRange(dateIso: string): {
  start: Timestamp;
  end: Timestamp;
} | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(dateIso)) return null;
  // Asia/Karachi is permanently UTC+05:00 with no DST
  const startDate = new Date(`${dateIso}T00:00:00.000+05:00`);
  const endDate = new Date(`${dateIso}T23:59:59.999+05:00`);
  if (Number.isNaN(startDate.getTime()) || Number.isNaN(endDate.getTime())) {
    return null;
  }
  return {
    start: Timestamp.fromDate(startDate),
    end: Timestamp.fromDate(endDate),
  };
}

export async function fetchAuditLogsPage(
  shopId: string,
  options?: PageQueryOptions
): Promise<PaginatedResult<AuditLog>> {
  const pageSize = Math.max(1, options?.pageSize ?? HISTORICAL_PAGE_SIZE);
  const path = `shops/${shopId}/auditLogs`;
  try {
    const constraints: QueryConstraint[] = [
      where('ownerUid', '==', shopId),
      orderBy('createdAt', 'desc'),
    ];
    if (options?.afterDoc) {
      constraints.push(startAfter(options.afterDoc));
    } else if (options?.afterValue !== undefined && options?.afterValue !== null) {
      constraints.push(startAfter(options.afterValue));
    }
    constraints.push(limit(pageSize));

    const snap = await getDocs(query(collection(db, 'shops', shopId, 'auditLogs'), ...constraints));
    const items = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<AuditLog, 'id'>),
    }));
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchAuditLogsByDate(
  shopId: string,
  dateIso: string,
  maxDocs = 200
): Promise<AuditLog[]> {
  const range = getKarachiDayTimestampRange(dateIso);
  if (!range) return [];
  const path = `shops/${shopId}/auditLogs`;
  try {
    const q = query(
      collection(db, 'shops', shopId, 'auditLogs'),
      where('ownerUid', '==', shopId),
      where('createdAt', '>=', range.start),
      where('createdAt', '<=', range.end),
      orderBy('createdAt', 'desc'),
      limit(Math.max(1, maxDocs))
    );
    const snap = await getDocs(q);
    return snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<AuditLog, 'id'>),
    }));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchAuditLogsCount(shopId: string): Promise<number | null> {
  if (!shopId) return null;
  try {
    const q = query(
      collection(db, 'shops', shopId, 'auditLogs'),
      where('ownerUid', '==', shopId)
    );
    const snap = await getCountFromServer(q);
    return Number(snap.data().count) || 0;
  } catch {
    return null;
  }
}

export async function fetchBackupsPage(
  shopId: string,
  options?: PageQueryOptions
): Promise<PaginatedResult<BackupRecord>> {
  const pageSize = Math.max(1, options?.pageSize ?? HISTORICAL_PAGE_SIZE);
  const path = `shops/${shopId}/backups`;
  try {
    const constraints: QueryConstraint[] = [
      where('ownerUid', '==', shopId),
      orderBy('createdAt', 'desc'),
    ];
    if (options?.afterDoc) {
      constraints.push(startAfter(options.afterDoc));
    } else if (options?.afterValue !== undefined && options?.afterValue !== null) {
      constraints.push(startAfter(options.afterValue));
    }
    constraints.push(limit(pageSize));

    const snap = await getDocs(query(collection(db, 'shops', shopId, 'backups'), ...constraints));
    const items = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<BackupRecord, 'id'>),
    }));
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchBackupsCount(shopId: string): Promise<number | null> {
  if (!shopId) return null;
  try {
    const q = query(
      collection(db, 'shops', shopId, 'backups'),
      where('ownerUid', '==', shopId)
    );
    const snap = await getCountFromServer(q);
    return Number(snap.data().count) || 0;
  } catch {
    return null;
  }
}

export async function fetchStockAdjustmentsPage(
  shopId: string,
  options?: PageQueryOptions
): Promise<PaginatedResult<StockAdjustment>> {
  const pageSize = Math.max(1, options?.pageSize ?? HISTORICAL_PAGE_SIZE);
  const path = `shops/${shopId}/stockAdjustments`;
  try {
    const constraints: QueryConstraint[] = [
      where('ownerUid', '==', shopId),
      orderBy('createdAt', 'desc'),
    ];
    if (options?.afterDoc) {
      constraints.push(startAfter(options.afterDoc));
    } else if (options?.afterValue !== undefined && options?.afterValue !== null) {
      constraints.push(startAfter(options.afterValue));
    }
    constraints.push(limit(pageSize));

    const snap = await getDocs(
      query(collection(db, 'shops', shopId, 'stockAdjustments'), ...constraints)
    );
    const items = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<StockAdjustment, 'id'>),
    }));
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchStockAdjustmentsCount(shopId: string): Promise<number | null> {
  if (!shopId) return null;
  try {
    const q = query(
      collection(db, 'shops', shopId, 'stockAdjustments'),
      where('ownerUid', '==', shopId)
    );
    const snap = await getCountFromServer(q);
    return Number(snap.data().count) || 0;
  } catch {
    return null;
  }
}

const stockAdjustmentsFullCache = new Map<string, StockAdjustment[]>();
const stockAdjustmentsFullInFlight = new Map<string, Promise<StockAdjustment[]>>();
const stockAdjustmentsCacheEpoch = new Map<string, number>();

export function invalidateStockAdjustmentsCache(shopId?: string): void {
  if (shopId) {
    stockAdjustmentsCacheEpoch.set(shopId, (stockAdjustmentsCacheEpoch.get(shopId) || 0) + 1);
    stockAdjustmentsFullCache.delete(shopId);
    stockAdjustmentsFullInFlight.delete(shopId);
  } else {
    for (const key of stockAdjustmentsCacheEpoch.keys()) {
      stockAdjustmentsCacheEpoch.set(key, (stockAdjustmentsCacheEpoch.get(key) || 0) + 1);
    }
    for (const key of stockAdjustmentsFullCache.keys()) {
      stockAdjustmentsCacheEpoch.set(key, (stockAdjustmentsCacheEpoch.get(key) || 0) + 1);
    }
    for (const key of stockAdjustmentsFullInFlight.keys()) {
      stockAdjustmentsCacheEpoch.set(key, (stockAdjustmentsCacheEpoch.get(key) || 0) + 1);
    }
    stockAdjustmentsFullCache.clear();
    stockAdjustmentsFullInFlight.clear();
  }
}

export async function fetchAllStockAdjustmentsForExport(
  shopId: string,
  options?: { forceRefresh?: boolean }
): Promise<StockAdjustment[]> {
  if (!options?.forceRefresh) {
    const cached = stockAdjustmentsFullCache.get(shopId);
    if (cached) {
      return cached;
    }
    const existing = stockAdjustmentsFullInFlight.get(shopId);
    if (existing) {
      return existing;
    }
  }

  const path = `shops/${shopId}/stockAdjustments`;
  const PAGE_SIZE = 500;
  const startEpoch = stockAdjustmentsCacheEpoch.get(shopId) || 0;
  const flightEntry: { promise?: Promise<StockAdjustment[]> } = {};

  const task = (async (): Promise<StockAdjustment[]> => {
    try {
      const colRef = collection(db, 'shops', shopId, 'stockAdjustments');
      const items: StockAdjustment[] = [];
      const seenIds = new Set<string>();
      let cursor: QueryDocumentSnapshot | null = null;

      while (true) {
        const constraints: QueryConstraint[] = [
          where('ownerUid', '==', shopId),
          orderBy('createdAt', 'desc'),
        ];
        if (cursor) {
          constraints.push(startAfter(cursor));
        }
        constraints.push(limit(PAGE_SIZE));

        const snap = await getDocs(query(colRef, ...constraints));
        for (const d of snap.docs) {
          if (seenIds.has(d.id)) continue;
          seenIds.add(d.id);
          items.push({
            id: d.id,
            ...(d.data() as Omit<StockAdjustment, 'id'>),
          });
        }
        if (snap.docs.length < PAGE_SIZE) {
          break;
        }
        cursor = snap.docs[snap.docs.length - 1];
      }

      if ((stockAdjustmentsCacheEpoch.get(shopId) || 0) === startEpoch) {
        stockAdjustmentsFullCache.set(shopId, items);
      }
      return items;
    } catch (err) {
      if (isNetworkOrOfflineError(err)) throw err;
      handleFirestoreError(err, OperationType.LIST, path);
    } finally {
      if (stockAdjustmentsFullInFlight.get(shopId) === flightEntry.promise) {
        stockAdjustmentsFullInFlight.delete(shopId);
      }
    }
  })();

  flightEntry.promise = task;
  stockAdjustmentsFullInFlight.set(shopId, task);
  return task;
}

export type RawWebsiteOrderHeader = WebsiteOrderHeader & { items?: WebsiteOrderItem[] };

export async function fetchHistoricalWebsiteOrdersPage(
  shopId: string,
  options?: PageQueryOptions & {
    statuses?: Array<'Delivered' | 'Cancelled/Rejected'>;
  }
): Promise<PaginatedResult<RawWebsiteOrderHeader>> {
  const pageSize = Math.max(1, options?.pageSize ?? HISTORICAL_PAGE_SIZE);
  const statuses =
    options?.statuses && options.statuses.length > 0
      ? options.statuses
      : (['Delivered', 'Cancelled/Rejected'] as Array<'Delivered' | 'Cancelled/Rejected'>);
  const path = `shops/${shopId}/websiteOrders`;
  try {
    const statusConstraint =
      statuses.length === 1
        ? where('status', '==', statuses[0])
        : where('status', 'in', statuses);
    const constraints: QueryConstraint[] = [
      where('ownerUid', '==', shopId),
      statusConstraint,
      orderBy('createdAt', 'desc'),
    ];
    if (options?.afterDoc) {
      constraints.push(startAfter(options.afterDoc));
    } else if (options?.afterValue !== undefined && options?.afterValue !== null) {
      constraints.push(startAfter(options.afterValue));
    }
    constraints.push(limit(pageSize));

    const snap = await getDocs(
      query(collection(db, 'shops', shopId, 'websiteOrders'), ...constraints)
    );
    const items = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<WebsiteOrderHeader, 'id'> & { items?: WebsiteOrderItem[] }),
    }));
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export interface HistoricalWebsiteOrderCounts {
  deliveredCount: number | null;
  deliveredAmount: number | null;
  cancelledCount: number | null;
}

export async function fetchHistoricalWebsiteOrderCounts(
  shopId: string
): Promise<HistoricalWebsiteOrderCounts> {
  if (!shopId) {
    return { deliveredCount: null, deliveredAmount: null, cancelledCount: null };
  }
  try {
    const colRef = collection(db, 'shops', shopId, 'websiteOrders');
    const [deliveredAggSnap, cancelledCountSnap] = await Promise.all([
      getAggregateFromServer(
        query(colRef, where('ownerUid', '==', shopId), where('status', '==', 'Delivered')),
        {
          totalCount: count(),
          totalAmount: sum('totalAmount'),
        }
      ),
      getCountFromServer(
        query(colRef, where('ownerUid', '==', shopId), where('status', '==', 'Cancelled/Rejected'))
      ),
    ]);
    const deliveredData = deliveredAggSnap.data();
    return {
      deliveredCount: Number(deliveredData.totalCount) || 0,
      deliveredAmount: Number(deliveredData.totalAmount) || 0,
      cancelledCount: Number(cancelledCountSnap.data().count) || 0,
    };
  } catch {
    return { deliveredCount: null, deliveredAmount: null, cancelledCount: null };
  }
}

export async function fetchStaffSalesPage(
  shopId: string,
  staffAuthUid: string,
  options?: PageQueryOptions
): Promise<PaginatedResult<StaffSale>> {
  const pageSize = Math.max(1, options?.pageSize ?? HISTORICAL_PAGE_SIZE);
  const path = `shops/${shopId}/staffSales`;
  try {
    const constraints: QueryConstraint[] = [
      where('staffAuthUid', '==', staffAuthUid),
      orderBy('saleDate', 'desc'),
    ];
    if (options?.afterDoc) {
      constraints.push(startAfter(options.afterDoc));
    } else if (options?.afterValue !== undefined && options?.afterValue !== null) {
      constraints.push(startAfter(options.afterValue));
    }
    constraints.push(limit(pageSize));

    const snap = await getDocs(query(collection(db, 'shops', shopId, 'staffSales'), ...constraints));
    const items = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<StaffSale, 'id'>),
    }));
    const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
    return {
      items,
      lastDoc,
      hasMore: snap.docs.length >= pageSize,
    };
  } catch (err) {
    if (isNetworkOrOfflineError(err)) throw err;
    handleFirestoreError(err, OperationType.LIST, path);
  }
}

export async function fetchStaffCompletedSalesSummary(
  shopId: string,
  staffAuthUid: string
): Promise<{ totalCount: number | null; totalAmount: number | null }> {
  if (!shopId || !staffAuthUid) {
    return { totalCount: null, totalAmount: null };
  }
  try {
    const q = query(
      collection(db, 'shops', shopId, 'staffSales'),
      where('staffAuthUid', '==', staffAuthUid),
      where('status', '==', 'completed')
    );
    const snap = await getAggregateFromServer(q, {
      totalCount: count(),
      totalAmount: sum('totalAmount'),
    });
    const data = snap.data();
    return {
      totalCount: Number(data.totalCount) || 0,
      totalAmount: Number(data.totalAmount) || 0,
    };
  } catch {
    return { totalCount: null, totalAmount: null };
  }
}
