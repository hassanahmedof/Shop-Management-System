import {
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  onSnapshot,
  orderBy,
  query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type Timestamp,
  where,
} from 'firebase/firestore';
import type { ReactNode } from 'react';
import {
  createContext,
  startTransition,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  isNetworkOrOfflineError,
  loadCachedOwnerCatalog,
  loadCachedStaffCatalog,
  loadCachedStaffSales,
  saveCachedOwnerCatalog,
  saveCachedStaffCatalog,
  saveCachedStaffSales,
} from '../services/offlineSyncService';
import { ensureProductsActiveStatus } from '../services/shopBase';
import {
  recordBackupSnapshot,
  resetShopInitializationCache,
} from '../services/shopInitService';
import {
  ensureDefaultBrands,
  ensureDefaultCategories,
} from '../services/catalogBackfillService';
import {
  ensureUsernameStaffLookupIndexes,
  reconcileStaffSaleToOwnerLedger,
} from '../services/staffService';
import { scheduleCatalogIntelligenceBuild } from '../services/catalogIntelligenceService';
import {
  reconcileSearchableProducts,
  reconcileSearchableStaffCatalog,
  type SearchableProductsReconcileState,
  type SearchableStaffReconcileState,
} from '../services/productSearchService';
import {
  type CooccurrenceSaleInput,
  isSaleHandledIncrementally,
  syncCooccurrenceWithBackend,
} from '../services/upsellCooccurrenceService';
import {
  flushPendingLowInventoryNotifications,
  scheduleLowInventoryEvaluation,
} from '../services/lowInventoryNotificationService';
import { syncFeedbackWithBackend } from '../services/upsellFeedbackService';
import {
  ACTIVE_WEBSITE_ORDER_STATUSES,
  AUDIT_LOGS_LIVE_LIMIT,
  BACKUPS_LIVE_LIMIT,
  fetchAllStockAdjustmentsForExport,
  invalidateStockAdjustmentsCache,
  STAFF_SALES_LIVE_LIMIT,
  STOCK_ADJUSTMENTS_LIVE_LIMIT,
} from '../services/historyPaginationService';
import {
  clearCompletenessCache,
  clearExpenseCategoryBreakdownCache,
  type DateRangeQueryableCollection,
  DEFAULT_CURSOR_PAGE_SIZE,
  ENABLE_GROUP2_WINDOWING,
  fetchCustomerCreditsInRangeByStatus,
  fetchDateRangeCollection,
  fetchPaginatedCollectionPage,
  fetchPurchaseItemsByPurchaseId,
  fetchSaleItemsBySaleId,
  fetchSalesReturnsBySaleId,
  fetchShopLifetimeKPIs,
  fetchSupplierCreditsInRangeByStatus,
  fetchUndatedLedgerDocs,
  getHotWindowCutoffIso,
  HISTORICAL_LEDGER_DATE_FIELDS,
  type HistoricalLedgerCollection,
  invalidateRangeCache,
  mergeLedgerCollections,
  RANGE_CACHE_MAX_DOCS,
  reconcileLoadedRangesAfterMerge,
  type ShopCompletenessStatus,
  type ShopLifetimeKPIs,
  verifyCollectionDateCompleteness,
} from '../services/ledgerQueryService';
import type {
  AdminMember,
  AuditLog,
  BackupRecord,
  Brand,
  Category,
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  ExpenseCategory,
  InventoryBatch,
  OwnerWithdrawal,
  Product,
  ProductPackagingUnit,
  ProductTemplate,
  Purchase,
  PurchaseItem,
  PurchaseReturn,
  Sale,
  SaleItem,
  SaleReturn,
  ShopSettings,
  StaffCatalogItem,
  StaffMember,
  StaffPackagingOption,
  StaffSale,
  StockAdjustment,
  StockMovement,
  StorefrontCatalogItem,
  Supplier,
  SupplierCredit,
  WebsiteOrder,
  WebsiteOrderHeader,
  WebsiteOrderItem,
} from '../types/shop';
import { syncStorefrontMeta } from '../services/websiteOrderService';
import {
  computeAllowedStaffUidsFromList,
  computePendingReservationsFromOrders,
  flushPendingCatalogProjectionRetries,
  probeStorefrontCatalogEnabled,
  setCachedCatalogProjectionContext,
  syncCatalogProjectionsForStaffChange,
} from '../services/catalogProjectionService';
import { addDaysToIso, getKarachiDateIso } from '../utils/formatters';
import {
  sortCategoriesForDisplay,
} from '../utils/packaging';
import { useAuth } from './AuthContext';

export type ExtendedDateRangeCollection =
  | HistoricalLedgerCollection
  | 'purchaseReturns'
  | 'ownerWithdrawals'
  | 'supplierCredits'
  | 'customerPayments'
  | 'salesReturns'
  | 'customerCredits'
  | 'stockAdjustments';

interface ShopDataContextValue {
  settings: ShopSettings | null;
  categories: Category[];
  brands: Brand[];
  suppliers: Supplier[];
  customers: Customer[];
  customerPayments: CustomerPayment[];
  products: Product[];
  productTemplates: ProductTemplate[];
  sales: Sale[];
  saleItems: SaleItem[];
  salesReturns: SaleReturn[];
  customerCredits: CustomerCredit[];
  purchases: Purchase[];
  purchaseItems: PurchaseItem[];
  purchaseReturns: PurchaseReturn[];
  supplierCredits: SupplierCredit[];
  ownerWithdrawals: OwnerWithdrawal[];
  expenseCategories: ExpenseCategory[];
  expenses: Expense[];
  stockMovements: StockMovement[];
  stockAdjustments: StockAdjustment[];
  inventoryBatches: InventoryBatch[];
  auditLogs: AuditLog[];
  backups: BackupRecord[];
  staffMembers: StaffMember[];
  adminMembers: AdminMember[];
  staffCatalog: StaffCatalogItem[];
  staffSales: StaffSale[];
  storefrontCatalog: StorefrontCatalogItem[];
  websiteOrders: WebsiteOrder[];
  loadWebsiteOrderItems: (orderId: string, force?: boolean) => Promise<WebsiteOrderItem[]>;
  loading: boolean;
  hotWindowCutoffIso: string;
  lifetimeKPIs: ShopLifetimeKPIs | null;
  lifetimeKPIsLoading: boolean;
  refreshLifetimeKPIs: () => Promise<void>;
  refreshLifetimeKPIsIfStale?: () => Promise<void>;
  ensureDateRangeLoaded: (
    fromDate: string,
    toDate: string,
    collections?: ExtendedDateRangeCollection[]
  ) => Promise<void>;
  ensureAllStockAdjustmentsLoaded: () => Promise<void>;
  rangeLoading: boolean;
  completenessStatus: ShopCompletenessStatus | null;
  loadOlderSales: () => Promise<void>;
  hasOlderSales: boolean;
  loadingOlderSales: boolean;
  loadOlderCustomerPayments: () => Promise<void>;
  hasOlderCustomerPayments: boolean;
  loadingOlderCustomerPayments: boolean;
  loadOlderSalesReturns: () => Promise<void>;
  hasOlderSalesReturns: boolean;
  loadingOlderSalesReturns: boolean;
  loadOlderCustomerCredits: () => Promise<void>;
  hasOlderCustomerCredits: boolean;
  loadingOlderCustomerCredits: boolean;
  loadOlderPurchases: () => Promise<void>;
  hasOlderPurchases: boolean;
  loadingOlderPurchases: boolean;
  loadOlderPurchaseReturns: () => Promise<void>;
  hasOlderPurchaseReturns: boolean;
  loadingOlderPurchaseReturns: boolean;
  loadOlderSupplierCredits: () => Promise<void>;
  hasOlderSupplierCredits: boolean;
  loadingOlderSupplierCredits: boolean;
  loadOlderOwnerWithdrawals: () => Promise<void>;
  hasOlderOwnerWithdrawals: boolean;
  loadingOlderOwnerWithdrawals: boolean;
  loadOlderExpenses: () => Promise<void>;
  hasOlderExpenses: boolean;
  loadingOlderExpenses: boolean;
  loadOlderStockMovements: () => Promise<void>;
  hasOlderStockMovements: boolean;
  loadingOlderStockMovements: boolean;
  syncHistoricalSaleRecord: (saleId: string) => Promise<void>;
  syncHistoricalPurchaseRecord: (purchaseId: string) => Promise<void>;
  syncHistoricalExpenseRecord: (expenseId: string, deleted?: boolean) => Promise<void>;
  auditLogsHasMore?: boolean;
  auditLogsLastDoc?: QueryDocumentSnapshot | null;
  auditLogsLoading?: boolean;
  auditLogsLoaded?: boolean;
  auditLogsError?: string | null;
  ensureAuditLogsLoaded?: (force?: boolean) => Promise<AuditLog[]>;
  backupsHasMore?: boolean;
  backupsLastDoc?: QueryDocumentSnapshot | null;
  backupsLoading?: boolean;
  backupsLoaded?: boolean;
  backupsError?: string | null;
  ensureBackupsLoaded?: (force?: boolean) => Promise<BackupRecord[]>;
  expenseCategoriesLoading?: boolean;
  expenseCategoriesLoaded?: boolean;
  expenseCategoriesError?: string | null;
  ensureExpenseCategoriesLoaded?: (force?: boolean) => Promise<ExpenseCategory[]>;
  productTemplatesLoading?: boolean;
  productTemplatesLoaded?: boolean;
  productTemplatesError?: string | null;
  ensureProductTemplatesLoaded?: (force?: boolean) => Promise<ProductTemplate[]>;
  stockAdjustmentsHasMore?: boolean;
  stockAdjustmentsLastDoc?: QueryDocumentSnapshot | null;
  staffSalesHasMore?: boolean;
  staffSalesLastDoc?: QueryDocumentSnapshot | null;
}

const ShopDataContext = createContext<ShopDataContextValue | null>(null);

function timestampToMillis(ts?: Timestamp): number {
  if (!ts) return 0;
  if (typeof ts.toMillis === 'function') return ts.toMillis();
  if (typeof ts.seconds === 'number') return ts.seconds * 1000;
  return 0;
}

function isFirestorePermissionOrAuthError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code || '').toLowerCase() : '';
  const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
  return (
    code === 'permission-denied' ||
    code === 'unauthenticated' ||
    msg.includes('permission-denied') ||
    msg.includes('missing or insufficient permissions') ||
    msg.includes('unauthenticated')
  );
}

type IdleCapableWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (id: number) => void;
};

function scheduleIdleTask(callback: () => void, timeoutMs = 3000): () => void {
  if (typeof window === 'undefined') {
    return () => {};
  }
  let cancelled = false;
  const run = () => {
    if (cancelled) return;
    callback();
  };
  const win = window as IdleCapableWindow;
  if (typeof win.requestIdleCallback === 'function') {
    const idleId = win.requestIdleCallback(run, { timeout: timeoutMs });
    return () => {
      cancelled = true;
      if (typeof win.cancelIdleCallback === 'function') {
        win.cancelIdleCallback(idleId);
      }
    };
  }
  const timerId = window.setTimeout(run, timeoutMs);
  return () => {
    cancelled = true;
    window.clearTimeout(timerId);
  };
}

export function ShopDataProvider({ children }: { children: ReactNode }) {
  const { user, sessionRole, shopId, staffProfile, initializingShop, shopReady } = useAuth();
  const [settings, setSettings] = useState<ShopSettings | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [productTemplates, setProductTemplates] = useState<ProductTemplate[]>([]);
  const [liveSales, setLiveSales] = useState<Sale[]>([]);
  const [openCreditSales, setOpenCreditSales] = useState<Sale[]>([]);
  const [historicalSales, setHistoricalSales] = useState<Sale[]>([]);
  const [liveCustomerPayments, setLiveCustomerPayments] = useState<CustomerPayment[]>([]);
  const [historicalCustomerPayments, setHistoricalCustomerPayments] = useState<CustomerPayment[]>([]);
  const [liveSaleItems, setLiveSaleItems] = useState<SaleItem[]>([]);
  const [historicalSaleItems, setHistoricalSaleItems] = useState<SaleItem[]>([]);
  const [liveSalesReturns, setLiveSalesReturns] = useState<SaleReturn[]>([]);
  const [historicalSalesReturns, setHistoricalSalesReturns] = useState<SaleReturn[]>([]);
  const [liveCustomerCredits, setLiveCustomerCredits] = useState<CustomerCredit[]>([]);
  const [historicalCustomerCredits, setHistoricalCustomerCredits] = useState<CustomerCredit[]>([]);
  const [livePurchases, setLivePurchases] = useState<Purchase[]>([]);
  const [unpaidPurchases, setUnpaidPurchases] = useState<Purchase[]>([]);
  const [historicalPurchases, setHistoricalPurchases] = useState<Purchase[]>([]);
  const [livePurchaseItems, setLivePurchaseItems] = useState<PurchaseItem[]>([]);
  const [historicalPurchaseItems, setHistoricalPurchaseItems] = useState<PurchaseItem[]>([]);
  const [livePurchaseReturns, setLivePurchaseReturns] = useState<PurchaseReturn[]>([]);
  const [historicalPurchaseReturns, setHistoricalPurchaseReturns] = useState<PurchaseReturn[]>([]);
  const [liveSupplierCredits, setLiveSupplierCredits] = useState<SupplierCredit[]>([]);
  const [historicalSupplierCredits, setHistoricalSupplierCredits] = useState<SupplierCredit[]>([]);
  const [liveOwnerWithdrawals, setLiveOwnerWithdrawals] = useState<OwnerWithdrawal[]>([]);
  const [historicalOwnerWithdrawals, setHistoricalOwnerWithdrawals] = useState<OwnerWithdrawal[]>([]);
  const [expenseCategories, setExpenseCategories] = useState<ExpenseCategory[]>([]);
  const [liveExpenses, setLiveExpenses] = useState<Expense[]>([]);
  const [historicalExpenses, setHistoricalExpenses] = useState<Expense[]>([]);
  const [liveStockMovements, setLiveStockMovements] = useState<StockMovement[]>([]);
  const [historicalStockMovements, setHistoricalStockMovements] = useState<StockMovement[]>([]);
  const [liveStockAdjustments, setLiveStockAdjustments] = useState<StockAdjustment[]>([]);
  const [historicalStockAdjustments, setHistoricalStockAdjustments] = useState<StockAdjustment[]>([]);
  const historicalCustomerPaymentsRef = useRef<CustomerPayment[]>(historicalCustomerPayments);
  historicalCustomerPaymentsRef.current = historicalCustomerPayments;
  const historicalCustomerCreditsRef = useRef<CustomerCredit[]>(historicalCustomerCredits);
  historicalCustomerCreditsRef.current = historicalCustomerCredits;
  const historicalPurchaseReturnsRef = useRef<PurchaseReturn[]>(historicalPurchaseReturns);
  historicalPurchaseReturnsRef.current = historicalPurchaseReturns;
  const historicalSupplierCreditsRef = useRef<SupplierCredit[]>(historicalSupplierCredits);
  historicalSupplierCreditsRef.current = historicalSupplierCredits;
  const historicalOwnerWithdrawalsRef = useRef<OwnerWithdrawal[]>(historicalOwnerWithdrawals);
  historicalOwnerWithdrawalsRef.current = historicalOwnerWithdrawals;
  const historicalStockMovementsRef = useRef<StockMovement[]>(historicalStockMovements);
  historicalStockMovementsRef.current = historicalStockMovements;
  const [inventoryBatches, setInventoryBatches] = useState<InventoryBatch[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [backups, setBackups] = useState<BackupRecord[]>([]);
  const [staffMembers, setStaffMembers] = useState<StaffMember[]>([]);
  const [adminMembers, setAdminMembers] = useState<AdminMember[]>([]);
  const [staffCatalog, setStaffCatalog] = useState<StaffCatalogItem[]>([]);
  const [staffSales, setStaffSales] = useState<StaffSale[]>([]);
  const [storefrontCatalog, setStorefrontCatalog] = useState<StorefrontCatalogItem[]>([]);
  const [rawWebsiteOrders, setRawWebsiteOrders] = useState<
    Array<WebsiteOrderHeader & { items?: WebsiteOrderItem[] }>
  >([]);
  const [websiteOrderItemsMap, setWebsiteOrderItemsMap] = useState<
    Record<string, WebsiteOrderItem[]>
  >({});
  const [auditLogsHasMore, setAuditLogsHasMore] = useState(false);
  const [auditLogsLastDoc, setAuditLogsLastDoc] = useState<QueryDocumentSnapshot | null>(null);
  const [auditLogsLoading, setAuditLogsLoading] = useState(false);
  const [auditLogsLoaded, setAuditLogsLoaded] = useState(false);
  const [auditLogsError, setAuditLogsError] = useState<string | null>(null);
  const [backupsHasMore, setBackupsHasMore] = useState(false);
  const [backupsLastDoc, setBackupsLastDoc] = useState<QueryDocumentSnapshot | null>(null);
  const [backupsLoading, setBackupsLoading] = useState(false);
  const [backupsLoaded, setBackupsLoaded] = useState(false);
  const [backupsError, setBackupsError] = useState<string | null>(null);
  const [expenseCategoriesLoading, setExpenseCategoriesLoading] = useState(false);
  const [expenseCategoriesLoaded, setExpenseCategoriesLoaded] = useState(false);
  const [expenseCategoriesError, setExpenseCategoriesError] = useState<string | null>(null);
  const [productTemplatesLoading, setProductTemplatesLoading] = useState(false);
  const [productTemplatesLoaded, setProductTemplatesLoaded] = useState(false);
  const [productTemplatesError, setProductTemplatesError] = useState<string | null>(null);
  const [stockAdjustmentsHasMore, setStockAdjustmentsHasMore] = useState(false);
  const [stockAdjustmentsLastDoc, setStockAdjustmentsLastDoc] =
    useState<QueryDocumentSnapshot | null>(null);
  const [staffSalesHasMore, setStaffSalesHasMore] = useState(false);
  const [staffSalesLastDoc, setStaffSalesLastDoc] = useState<QueryDocumentSnapshot | null>(null);
  const [lifetimeKPIs, setLifetimeKPIs] = useState<ShopLifetimeKPIs | null>(null);
  const [lifetimeKPIsLoading, setLifetimeKPIsLoading] = useState(false);
  const [rangeLoadingCount, setRangeLoadingCount] = useState(0);
  const [completenessStatus, setCompletenessStatus] = useState<ShopCompletenessStatus | null>(null);
  const [hasOlderSales, setHasOlderSales] = useState(false);
  const [loadingOlderSales, setLoadingOlderSales] = useState(false);
  const [hasOlderCustomerPayments, setHasOlderCustomerPayments] = useState(false);
  const [loadingOlderCustomerPayments, setLoadingOlderCustomerPayments] = useState(false);
  const [hasOlderSalesReturns, setHasOlderSalesReturns] = useState(false);
  const [loadingOlderSalesReturns, setLoadingOlderSalesReturns] = useState(false);
  const [hasOlderCustomerCredits, setHasOlderCustomerCredits] = useState(false);
  const [loadingOlderCustomerCredits, setLoadingOlderCustomerCredits] = useState(false);
  const [hasOlderPurchases, setHasOlderPurchases] = useState(false);
  const [loadingOlderPurchases, setLoadingOlderPurchases] = useState(false);
  const [hasOlderPurchaseReturns, setHasOlderPurchaseReturns] = useState(false);
  const [loadingOlderPurchaseReturns, setLoadingOlderPurchaseReturns] = useState(false);
  const [hasOlderSupplierCredits, setHasOlderSupplierCredits] = useState(false);
  const [loadingOlderSupplierCredits, setLoadingOlderSupplierCredits] = useState(false);
  const [hasOlderOwnerWithdrawals, setHasOlderOwnerWithdrawals] = useState(false);
  const [loadingOlderOwnerWithdrawals, setLoadingOlderOwnerWithdrawals] = useState(false);
  const [hasOlderExpenses, setHasOlderExpenses] = useState(false);
  const [loadingOlderExpenses, setLoadingOlderExpenses] = useState(false);
  const [hasOlderStockMovements, setHasOlderStockMovements] = useState(false);
  const [loadingOlderStockMovements, setLoadingOlderStockMovements] = useState(false);
  const [loading, setLoading] = useState(true);
  const [liveListenersSettled, setLiveListenersSettled] = useState(false);

  const hotWindowCutoffIso = useMemo(() => getHotWindowCutoffIso(), []);

  const rawWebsiteOrdersRef = useRef(rawWebsiteOrders);
  rawWebsiteOrdersRef.current = rawWebsiteOrders;
  const websiteOrderItemsMapRef = useRef<Record<string, WebsiteOrderItem[]>>({});
  websiteOrderItemsMapRef.current = websiteOrderItemsMap;
  const websiteOrderItemInflightRef = useRef<{
    scopeKey: string;
    inflight: Map<string, Promise<WebsiteOrderItem[]>>;
  }>({
    scopeKey: '',
    inflight: new Map(),
  });

function haveSameRawPackaging(
  a?: Array<ProductPackagingUnit | StaffPackagingOption>,
  b?: Array<ProductPackagingUnit | StaffPackagingOption>
): boolean {
  const listA = Array.isArray(a) ? a : [];
  const listB = Array.isArray(b) ? b : [];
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

function isProductSameForIntelligence(a: Product | undefined, b: Product): boolean {
  if (!a) return false;
  return (
    a.name === b.name &&
    (a.brandId || '') === (b.brandId || '') &&
    (a.brandName || '') === (b.brandName || '') &&
    (a.categoryId || '') === (b.categoryId || '') &&
    (a.categoryName || '') === (b.categoryName || '') &&
    (a.originType || '') === (b.originType || '') &&
    (a.bottleSize || '') === (b.bottleSize || '') &&
    (a.storageLocation || '') === (b.storageLocation || '') &&
    (a.baseUnit || a.unit) === (b.baseUnit || b.unit) &&
    Boolean(a.isReturnable) === Boolean(b.isReturnable) &&
    (a.returnableUnitName || '') === (b.returnableUnitName || '') &&
    Number(a.salePrice) === Number(b.salePrice) &&
    Boolean(a.isActive) === Boolean(b.isActive) &&
    haveSameRawPackaging(a.packagingUnits, b.packagingUnits)
  );
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function areRecordsStructurallyEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!areRecordsStructurallyEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const objA = a as Record<string, unknown>;
  const objB = b as Record<string, unknown>;
  if (
    typeof objA.seconds === 'number' &&
    typeof objA.nanoseconds === 'number' &&
    typeof objB.seconds === 'number' &&
    typeof objB.nanoseconds === 'number'
  ) {
    return objA.seconds === objB.seconds && objA.nanoseconds === objB.nanoseconds;
  }
  const keysA = Object.keys(objA);
  const keysB = Object.keys(objB);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, k)) return false;
    if (!areRecordsStructurallyEqual(objA[k], objB[k])) return false;
  }
  return true;
}

function collectChangedRecordDates<T extends { id: string }>(
  prevList: T[],
  nextList: T[],
  dateField: string
): { changed: boolean; dates: string[]; hasUnknownDate: boolean } {
  const prevMap = new Map<string, T>();
  for (const item of prevList) {
    prevMap.set(item.id, item);
  }
  const nextIds = new Set<string>();
  const dates: string[] = [];
  let hasUnknownDate = false;
  let changed = false;

  const pushRecordDate = (item: T) => {
    const raw = (item as Record<string, unknown>)[dateField];
    if (typeof raw === 'string' && ISO_DATE_RE.test(raw)) {
      dates.push(raw);
    } else {
      hasUnknownDate = true;
    }
  };

  for (const nextItem of nextList) {
    nextIds.add(nextItem.id);
    const prevItem = prevMap.get(nextItem.id);
    if (!prevItem) {
      changed = true;
      pushRecordDate(nextItem);
    } else if (!areRecordsStructurallyEqual(prevItem, nextItem)) {
      changed = true;
      pushRecordDate(nextItem);
      pushRecordDate(prevItem);
    }
  }
  for (const prevItem of prevList) {
    if (!nextIds.has(prevItem.id)) {
      changed = true;
      pushRecordDate(prevItem);
    }
  }
  return { changed, dates, hasUnknownDate };
}

function isSliceQueryableCollection(
  col: ExtendedDateRangeCollection
): col is DateRangeQueryableCollection {
  return col !== 'stockAdjustments' && col !== 'supplierCredits' && col !== 'customerCredits';
}

function isStaffCatalogSameForIntelligence(
  a: StaffCatalogItem | undefined,
  b: StaffCatalogItem
): boolean {
  if (!a) return false;
  return (
    a.productId === b.productId &&
    a.name === b.name &&
    (a.brandName || '') === (b.brandName || '') &&
    (a.categoryName || '') === (b.categoryName || '') &&
    (a.originType || '') === (b.originType || '') &&
    (a.bottleSize || '') === (b.bottleSize || '') &&
    (a.storageLocation || '') === (b.storageLocation || '') &&
    (a.baseUnit || a.unit) === (b.baseUnit || b.unit) &&
    Boolean(a.isReturnable) === Boolean(b.isReturnable) &&
    (a.returnableUnitName || '') === (b.returnableUnitName || '') &&
    Number(a.salePrice) === Number(b.salePrice) &&
    Boolean(a.isActive) === Boolean(b.isActive) &&
    haveSameRawPackaging(a.packagingUnits, b.packagingUnits)
  );
}

  const autoBackupAttemptedRef = useRef<string>('');
  const defaultCatsCheckedRef = useRef<string>('');
  const storefrontMetaSigRef = useRef<string>('');
  const prevSettledAllowedStaffSigRef = useRef<{ shopId: string; sig: string }>({
    shopId: '',
    sig: '',
  });
  const catalogRetryFlushedShopRef = useRef<string>('');
  const catalogIntelPrevRef = useRef<{
    shopId: string;
    categories: Category[] | null;
    productTemplates: ProductTemplate[] | null;
    productsById: Map<string, Product>;
  }>({
    shopId: '',
    categories: null,
    productTemplates: null,
    productsById: new Map(),
  });
  const staffCatalogIntelPrevRef = useRef<{
    shopId: string;
    itemsById: Map<string, StaffCatalogItem>;
  }>({
    shopId: '',
    itemsById: new Map(),
  });
  const intelOwnerReconcileRef = useRef<{
    shopId: string;
    state: SearchableProductsReconcileState;
  } | null>(null);
  const intelStaffReconcileRef = useRef<{
    shopId: string;
    state: SearchableStaffReconcileState;
  } | null>(null);
  const pendingIntelBuildRef = useRef<{
    shopId: string;
    role: string;
    items: SearchableProductsReconcileState['items'] | SearchableStaffReconcileState['items'];
  } | null>(null);
  const lookupBackfillSigRef = useRef<string>('');
  const reconcilingIdsRef = useRef<Set<string>>(new Set());
  const cooccurrenceBackfillSigRef = useRef<string>('');
  const prevCompletedSaleMapRef = useRef<{
    shopId: string;
    staffSalesLen: number;
    map: Map<string, string>;
  }>({
    shopId: '',
    staffSalesLen: 0,
    map: new Map(),
  });
  const olderCursorsRef = useRef<{
    sales: QueryDocumentSnapshot | null;
    customerPayments: QueryDocumentSnapshot | null;
    salesReturns: QueryDocumentSnapshot | null;
    customerCredits: QueryDocumentSnapshot | null;
    purchases: QueryDocumentSnapshot | null;
    purchaseReturns: QueryDocumentSnapshot | null;
    supplierCredits: QueryDocumentSnapshot | null;
    ownerWithdrawals: QueryDocumentSnapshot | null;
    expenses: QueryDocumentSnapshot | null;
    stockMovements: QueryDocumentSnapshot | null;
  }>({
    sales: null,
    customerPayments: null,
    salesReturns: null,
    customerCredits: null,
    purchases: null,
    purchaseReturns: null,
    supplierCredits: null,
    ownerWithdrawals: null,
    expenses: null,
    stockMovements: null,
  });
  const loadingOlderFlagsRef = useRef<{
    sales: boolean;
    customerPayments: boolean;
    salesReturns: boolean;
    customerCredits: boolean;
    purchases: boolean;
    purchaseReturns: boolean;
    supplierCredits: boolean;
    ownerWithdrawals: boolean;
    expenses: boolean;
    stockMovements: boolean;
  }>({
    sales: false,
    customerPayments: false,
    salesReturns: false,
    customerCredits: false,
    purchases: false,
    purchaseReturns: false,
    supplierCredits: false,
    ownerWithdrawals: false,
    expenses: false,
    stockMovements: false,
  });
  const loadedRangesRef = useRef<
    Array<{ shopId: string; col: ExtendedDateRangeCollection; start: string; end: string }>
  >([]);
  const inFlightRangesRef = useRef<Map<string, Promise<void>>>(new Map());
  const allStockAdjustmentsLoadedShopRef = useRef<string>('');
  const liveStockAdjustmentsSettledRef = useRef(false);
  const stockAdjustmentsSnapshotRef = useRef<{
    items: StockAdjustment[];
    hasMore: boolean;
  }>({ items: [], hasMore: false });
  const historicalSalesRef = useRef<Sale[]>([]);
  historicalSalesRef.current = historicalSales;
  const historicalSaleItemsRef = useRef<SaleItem[]>([]);
  historicalSaleItemsRef.current = historicalSaleItems;
  const historicalSalesReturnsRef = useRef<SaleReturn[]>([]);
  historicalSalesReturnsRef.current = historicalSalesReturns;
  const historicalPurchasesRef = useRef<Purchase[]>([]);
  historicalPurchasesRef.current = historicalPurchases;
  const historicalPurchaseItemsRef = useRef<PurchaseItem[]>([]);
  historicalPurchaseItemsRef.current = historicalPurchaseItems;
  const historicalExpensesRef = useRef<Expense[]>([]);
  historicalExpensesRef.current = historicalExpenses;
  const allStockAdjustmentsInFlightRef = useRef<{
    shopId: string;
    generation: number;
    promise: Promise<void>;
  } | null>(null);
  const expenseCategoriesLoadedScopeRef = useRef<string>('');
  const expenseCategoriesRequestSeqRef = useRef<number>(0);
  const expenseCategoriesInFlightRef = useRef<{
    shopId: string;
    generation: number;
    force: boolean;
    seq: number;
    promise: Promise<ExpenseCategory[]>;
  } | null>(null);
  const expenseCategoriesRef = useRef<ExpenseCategory[]>(expenseCategories);
  expenseCategoriesRef.current = expenseCategories;
  const productTemplatesLoadedScopeRef = useRef<string>('');
  const productTemplatesRequestSeqRef = useRef<number>(0);
  const productTemplatesInFlightRef = useRef<{
    shopId: string;
    generation: number;
    force: boolean;
    seq: number;
    promise: Promise<ProductTemplate[]>;
  } | null>(null);
  const productTemplatesRef = useRef<ProductTemplate[]>(productTemplates);
  productTemplatesRef.current = productTemplates;
  const auditLogsLoadedScopeRef = useRef<string>('');
  const auditLogsRequestSeqRef = useRef<number>(0);
  const auditLogsInFlightRef = useRef<{
    shopId: string;
    generation: number;
    force: boolean;
    seq: number;
    promise: Promise<AuditLog[]>;
  } | null>(null);
  const auditLogsRef = useRef<AuditLog[]>(auditLogs);
  auditLogsRef.current = auditLogs;
  const backupsLoadedScopeRef = useRef<string>('');
  const backupsRequestSeqRef = useRef<number>(0);
  const backupsInFlightRef = useRef<{
    shopId: string;
    generation: number;
    force: boolean;
    seq: number;
    promise: Promise<BackupRecord[]>;
  } | null>(null);
  const backupsRef = useRef<BackupRecord[]>(backups);
  backupsRef.current = backups;
  const activeOwnerScopeRef = useRef<{
    shopId: string;
    sessionRole: string | null;
    generation: number;
  }>({
    shopId: shopId || '',
    sessionRole,
    generation: 0,
  });
  activeOwnerScopeRef.current.shopId = shopId || '';
  activeOwnerScopeRef.current.sessionRole = sessionRole;
  const settledShopBootstrapRef = useRef<string>('');
  const prevLiveLedgerRef = useRef<{
    shopId: string;
    liveSales: Sale[];
    liveCustomerPayments: CustomerPayment[];
    liveSaleItems: SaleItem[];
    liveSalesReturns: SaleReturn[];
    liveCustomerCredits: CustomerCredit[];
    livePurchases: Purchase[];
    liveExpenses: Expense[];
    liveStockMovements: StockMovement[];
    livePurchaseReturns: PurchaseReturn[];
    liveOwnerWithdrawals: OwnerWithdrawal[];
    liveSupplierCredits: SupplierCredit[];
    liveStockAdjustments: StockAdjustment[];
  } | null>(null);
  const kpiRefreshTimerRef = useRef<number | null>(null);
  const lifetimeKpisDirtyRef = useRef(false);
  const lastKpiRefreshAtRef = useRef<number>(0);
  const kpiMutationVersionRef = useRef<number>(0);
  const kpiRefreshInFlightRef = useRef<Promise<void> | null>(null);
  const ownerCacheSaveTimerRef = useRef<number | null>(null);
  const ownerCacheIdleRef = useRef<number | null>(null);
  const cachedOwnerCatalogRef = useRef<{
    shopId: string;
    hasCategories: boolean;
    hasBrands: boolean;
    hasProducts: boolean;
    hasTemplates: boolean;
  } | null>(null);

  const resetGroup2LedgerState = useCallback(() => {
    setOpenCreditSales([]);
    setHistoricalSales([]);
    setHistoricalCustomerPayments([]);
    setHistoricalSaleItems([]);
    setHistoricalSalesReturns([]);
    setHistoricalCustomerCredits([]);
    setUnpaidPurchases([]);
    setHistoricalPurchases([]);
    setHistoricalPurchaseItems([]);
    setHistoricalPurchaseReturns([]);
    setHistoricalSupplierCredits([]);
    setHistoricalOwnerWithdrawals([]);
    setHistoricalExpenses([]);
    setHistoricalStockMovements([]);
    setHistoricalStockAdjustments([]);
    setLifetimeKPIs(null);
    setLifetimeKPIsLoading(false);
    setRangeLoadingCount(0);
    setCompletenessStatus(null);
    setHasOlderSales(false);
    setHasOlderCustomerPayments(false);
    setHasOlderSalesReturns(false);
    setHasOlderCustomerCredits(false);
    setHasOlderPurchases(false);
    setHasOlderPurchaseReturns(false);
    setHasOlderSupplierCredits(false);
    setHasOlderOwnerWithdrawals(false);
    setHasOlderExpenses(false);
    setHasOlderStockMovements(false);
    setLoadingOlderSales(false);
    setLoadingOlderCustomerPayments(false);
    setLoadingOlderSalesReturns(false);
    setLoadingOlderCustomerCredits(false);
    setLoadingOlderPurchases(false);
    setLoadingOlderPurchaseReturns(false);
    setLoadingOlderSupplierCredits(false);
    setLoadingOlderOwnerWithdrawals(false);
    setLoadingOlderExpenses(false);
    setLoadingOlderStockMovements(false);
    olderCursorsRef.current = {
      sales: null,
      customerPayments: null,
      salesReturns: null,
      customerCredits: null,
      purchases: null,
      purchaseReturns: null,
      supplierCredits: null,
      ownerWithdrawals: null,
      expenses: null,
      stockMovements: null,
    };
    loadingOlderFlagsRef.current = {
      sales: false,
      customerPayments: false,
      salesReturns: false,
      customerCredits: false,
      purchases: false,
      purchaseReturns: false,
      supplierCredits: false,
      ownerWithdrawals: false,
      expenses: false,
      stockMovements: false,
    };
    loadedRangesRef.current = [];
    inFlightRangesRef.current.clear();
    allStockAdjustmentsLoadedShopRef.current = '';
    liveStockAdjustmentsSettledRef.current = false;
    allStockAdjustmentsInFlightRef.current = null;
    setExpenseCategories([]);
    setExpenseCategoriesLoading(false);
    setExpenseCategoriesLoaded(false);
    setExpenseCategoriesError(null);
    expenseCategoriesLoadedScopeRef.current = '';
    expenseCategoriesInFlightRef.current = null;
    expenseCategoriesRequestSeqRef.current += 1;
    setProductTemplates([]);
    setProductTemplatesLoading(false);
    setProductTemplatesLoaded(false);
    setProductTemplatesError(null);
    productTemplatesLoadedScopeRef.current = '';
    productTemplatesInFlightRef.current = null;
    productTemplatesRequestSeqRef.current += 1;
    setAuditLogs([]);
    setAuditLogsHasMore(false);
    setAuditLogsLastDoc(null);
    setAuditLogsLoading(false);
    setAuditLogsLoaded(false);
    setAuditLogsError(null);
    auditLogsLoadedScopeRef.current = '';
    auditLogsInFlightRef.current = null;
    auditLogsRequestSeqRef.current += 1;
    setBackups([]);
    setBackupsHasMore(false);
    setBackupsLastDoc(null);
    setBackupsLoading(false);
    setBackupsLoaded(false);
    setBackupsError(null);
    backupsLoadedScopeRef.current = '';
    backupsInFlightRef.current = null;
    backupsRequestSeqRef.current += 1;
    activeOwnerScopeRef.current.generation += 1;
    invalidateStockAdjustmentsCache();
    settledShopBootstrapRef.current = '';
    prevLiveLedgerRef.current = null;
    lifetimeKpisDirtyRef.current = false;
    lastKpiRefreshAtRef.current = 0;
    kpiMutationVersionRef.current += 1;
    kpiRefreshInFlightRef.current = null;
    if (kpiRefreshTimerRef.current !== null) {
      window.clearTimeout(kpiRefreshTimerRef.current);
      kpiRefreshTimerRef.current = null;
    }
  }, []);

  useEffect(() => {
    if (!user || !shopId || !sessionRole || initializingShop || !shopReady) {
      if (!user) {
        clearCompletenessCache();
        clearExpenseCategoryBreakdownCache();
        invalidateRangeCache();
      }
      setLoading(true);
      setLiveListenersSettled(false);
      resetGroup2LedgerState();
      setCustomers([]);
      setLiveCustomerPayments([]);
      setLiveSalesReturns([]);
      setLiveCustomerCredits([]);
      setLivePurchaseReturns([]);
      setLiveSupplierCredits([]);
      setLiveOwnerWithdrawals([]);
      setLiveStockAdjustments([]);
      setAuditLogsHasMore(false);
      setAuditLogsLastDoc(null);
      setBackupsHasMore(false);
      setBackupsLastDoc(null);
      setStockAdjustmentsHasMore(false);
      setStockAdjustmentsLastDoc(null);
      setStaffSalesHasMore(false);
      setStaffSalesLastDoc(null);
      return;
    }

    // Strict RBAC Data Isolation: Sales Staff NEVER subscribe to business financial/product/supplier collections
    if (sessionRole === 'sales_staff') {
      resetGroup2LedgerState();
      setSettings(null);
      setCategories([]);
      setBrands([]);
      setSuppliers([]);
      setCustomers([]);
      setLiveCustomerPayments([]);
      setProducts([]);
      setProductTemplates([]);
      setLiveSales([]);
      setLiveSaleItems([]);
      setLiveSalesReturns([]);
      setLiveCustomerCredits([]);
      setLivePurchases([]);
      setLivePurchaseItems([]);
      setLivePurchaseReturns([]);
      setLiveSupplierCredits([]);
      setLiveOwnerWithdrawals([]);
      setExpenseCategories([]);
      setLiveExpenses([]);
      setLiveStockMovements([]);
      setLiveStockAdjustments([]);
      setInventoryBatches([]);
      setAuditLogs([]);
      setBackups([]);
      setStaffMembers([]);
      setAdminMembers([]);
      setStorefrontCatalog([]);
      setAuditLogsHasMore(false);
      setAuditLogsLastDoc(null);
      setBackupsHasMore(false);
      setBackupsLastDoc(null);
      setStockAdjustmentsHasMore(false);
      setStockAdjustmentsLastDoc(null);
      setStaffSalesHasMore(false);
      setStaffSalesLastDoc(null);

      const canReadCatalog =
        Boolean(staffProfile?.isActive) &&
        Boolean(staffProfile?.permissions?.canViewStock || staffProfile?.permissions?.canAddSales);
      const canReadOwnSales =
        Boolean(staffProfile?.isActive) &&
        Boolean(staffProfile?.permissions?.canViewOwnSales || staffProfile?.permissions?.canAddSales);
      const canViewWebsiteOrders =
        Boolean(staffProfile?.isActive) && Boolean(staffProfile?.permissions?.canAddSales);

      if (!canViewWebsiteOrders) {
        setRawWebsiteOrders([]);
        setWebsiteOrderItemsMap({});
      }

      const cachedCatalog = canReadCatalog ? loadCachedStaffCatalog(shopId, user.uid) : [];
      const cachedSales = canReadOwnSales ? loadCachedStaffSales(shopId, user.uid) : [];

      if (canReadCatalog && cachedCatalog.length > 0) {
        setStaffCatalog(cachedCatalog);
      } else if (!canReadCatalog) {
        setStaffCatalog([]);
      }

      if (canReadOwnSales && cachedSales.length > 0) {
        setStaffSales(cachedSales);
      } else if (!canReadOwnSales) {
        setStaffSales([]);
      }

      const expected =
        (canReadCatalog ? 1 : 0) + (canReadOwnSales ? 1 : 0) + (canViewWebsiteOrders ? 1 : 0);
      if (
        expected === 0 ||
        (typeof navigator !== 'undefined' && !navigator.onLine) ||
        cachedCatalog.length > 0 ||
        cachedSales.length > 0
      ) {
        setLoading(false);
        if (expected === 0) {
          setLiveListenersSettled(true);
          return;
        }
      }

      let settled = 0;
      const markStaffSettled = () => {
        settled += 1;
        if (settled >= expected) {
          setLoading(false);
          setLiveListenersSettled(true);
        }
      };

      const unsubs: Array<() => void> = [];

      if (canReadCatalog) {
        const catPath = `shops/${shopId}/staffCatalog`;
        const catQ = query(
          collection(db, 'shops', shopId, 'staffCatalog'),
          where('allowedStaffUids', 'array-contains', user.uid),
          where('isActive', '==', true),
          orderBy('name', 'asc')
        );
        let first = true;
        unsubs.push(
          onSnapshot(
            catQ,
            (snap) => {
              const list = snap.docs.map((d) => ({
                ...(d.data() as Omit<StaffCatalogItem, 'id'>),
                id: d.id,
              }));
              const isEmptyOfflineCache =
                snap.empty &&
                snap.metadata.fromCache &&
                typeof navigator !== 'undefined' &&
                !navigator.onLine &&
                cachedCatalog.length > 0;
              if (!isEmptyOfflineCache) {
                setStaffCatalog(list);
                saveCachedStaffCatalog(shopId, user.uid, list);
              }
              if (first) {
                first = false;
                markStaffSettled();
              }
            },
            (error) => {
              if (isNetworkOrOfflineError(error)) {
                setLoading(false);
                return;
              }
              handleFirestoreError(error, OperationType.LIST, catPath);
            }
          )
        );
      }

      if (canReadOwnSales) {
        const salesPath = `shops/${shopId}/staffSales`;
        const salesQ = query(
          collection(db, 'shops', shopId, 'staffSales'),
          where('staffAuthUid', '==', user.uid),
          orderBy('saleDate', 'desc'),
          limit(STAFF_SALES_LIVE_LIMIT)
        );
        let first = true;
        unsubs.push(
          onSnapshot(
            salesQ,
            (snap) => {
              const list = snap.docs.map((d) => ({
                ...(d.data() as Omit<StaffSale, 'id'>),
                id: d.id,
              }));
              const isEmptyOfflineCache =
                snap.empty &&
                snap.metadata.fromCache &&
                typeof navigator !== 'undefined' &&
                !navigator.onLine &&
                cachedSales.length > 0;
              if (!isEmptyOfflineCache) {
                setStaffSales(list);
                setStaffSalesHasMore(snap.docs.length >= STAFF_SALES_LIVE_LIMIT);
                setStaffSalesLastDoc(
                  snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null
                );
                saveCachedStaffSales(shopId, user.uid, list);
              }
              if (first) {
                first = false;
                markStaffSettled();
              }
            },
            (error) => {
              if (isNetworkOrOfflineError(error)) {
                setLoading(false);
                return;
              }
              handleFirestoreError(error, OperationType.LIST, salesPath);
            }
          )
        );
      }

      if (canViewWebsiteOrders) {
        const ordersPath = `shops/${shopId}/websiteOrders`;
        const ordersQ = query(
          collection(db, 'shops', shopId, 'websiteOrders'),
          where('ownerUid', '==', shopId),
          where('status', 'in', ACTIVE_WEBSITE_ORDER_STATUSES),
          orderBy('createdAt', 'desc')
        );
        let first = true;
        unsubs.push(
          onSnapshot(
            ordersQ,
            (snap) => {
              setRawWebsiteOrders(
                snap.docs.map((d) => ({
                  ...(d.data() as Omit<WebsiteOrderHeader, 'id'> & { items?: WebsiteOrderItem[] }),
                  id: d.id,
                }))
              );
              if (first) {
                first = false;
                markStaffSettled();
              }
            },
            (error) => {
              if (isNetworkOrOfflineError(error)) {
                setLoading(false);
                return;
              }
              handleFirestoreError(error, OperationType.LIST, ordersPath);
            }
          )
        );
      }

      return () => {
        unsubs.forEach((u) => u());
      };
    }

    if (sessionRole !== 'owner') {
      setLoading(false);
      setLiveListenersSettled(true);
      return;
    }

    // Owner Workspace Subscriptions + Offline-First Permanent Catalog Warm-Start
    const uid = shopId;
    setLiveListenersSettled(false);
    resetGroup2LedgerState();
    setStaffCatalog([]);
    setStorefrontCatalog([]);

    const cachedCatalog = loadCachedOwnerCatalog(uid);
    cachedOwnerCatalogRef.current = cachedCatalog
      ? {
          shopId: uid,
          hasCategories: cachedCatalog.hasCategories,
          hasBrands: cachedCatalog.hasBrands,
          hasProducts: cachedCatalog.hasProducts,
          hasTemplates: cachedCatalog.hasTemplates,
        }
      : null;

    if (cachedCatalog) {
      if (cachedCatalog.categories.length > 0) {
        setCategories(sortCategoriesForDisplay(cachedCatalog.categories));
      }
      if (cachedCatalog.brands.length > 0) {
        setBrands(cachedCatalog.brands);
      }
      if (cachedCatalog.products.length > 0) {
        setProducts(cachedCatalog.products);
      }
      if (cachedCatalog.productTemplates.length > 0) {
        setProductTemplates(cachedCatalog.productTemplates);
      }
      // Instant UI readiness when permanent catalog cache exists (live listeners keep syncing)
      if (
        cachedCatalog.hasCategories ||
        cachedCatalog.hasBrands ||
        cachedCatalog.hasProducts
      ) {
        setLoading(false);
      }
    }

    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setLoading(false);
    }

    let settledCount = 0;
    const totalListeners = ENABLE_GROUP2_WINDOWING ? 26 : 24;
    const markSettled = () => {
      settledCount += 1;
      if (settledCount >= totalListeners) {
        setLoading(false);
        setLiveListenersSettled(true);
      }
    };

    const listenList = <T extends { id: string }>(
      colName: string,
      setter: (items: T[]) => void,
      options?: {
        protectEmptyOfflineCache?: boolean;
        transitionOnUpdates?: boolean;
        extraConstraints?: QueryConstraint[];
        pageLimit?: number;
        onPageMeta?: (hasMore: boolean, lastDoc: QueryDocumentSnapshot | null) => void;
      }
    ) => {
      const path = `shops/${uid}/${colName}`;
      const q = query(
        collection(db, 'shops', uid, colName),
        where('ownerUid', '==', uid),
        ...(options?.extraConstraints || [])
      );
      let first = true;
      return onSnapshot(
        q,
        (snap) => {
          const isEmptyOfflineCache =
            options?.protectEmptyOfflineCache &&
            snap.empty &&
            snap.metadata.fromCache &&
            typeof navigator !== 'undefined' &&
            !navigator.onLine;
          const wasFirst = first;
          if (!isEmptyOfflineCache) {
            const nextList = snap.docs.map(
              (d) => ({ ...(d.data() as Omit<T, 'id'>), id: d.id }) as T
            );
            const hasMore = Boolean(options?.pageLimit && snap.docs.length >= options.pageLimit);
            const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
            if (!wasFirst && options?.transitionOnUpdates) {
              startTransition(() => {
                setter(nextList);
                options?.onPageMeta?.(hasMore, lastDoc);
              });
            } else {
              setter(nextList);
              options?.onPageMeta?.(hasMore, lastDoc);
            }
          }
          if (first) {
            first = false;
            markSettled();
          }
        },
        (error) => {
          if (isNetworkOrOfflineError(error)) {
            setLoading(false);
            return;
          }
          if (isFirestorePermissionOrAuthError(error)) {
            resetShopInitializationCache(user?.uid, uid);
          }
          handleFirestoreError(error, OperationType.LIST, path);
        }
      );
    };

    const settingsPath = `shops/${uid}/settings/general`;
    let firstSettings = true;
    const unsubSettings = onSnapshot(
      doc(db, 'shops', uid, 'settings', 'general'),
      (snap) => {
        if (snap.exists()) {
          setSettings({ id: snap.id, ...(snap.data() as Omit<ShopSettings, 'id'>) });
        } else if (!snap.metadata.fromCache) {
          resetShopInitializationCache(undefined, uid);
        }
        if (firstSettings) {
          firstSettings = false;
          markSettled();
        }
      },
      (error) => {
        if (isNetworkOrOfflineError(error)) {
          setLoading(false);
          return;
        }
        if (isFirestorePermissionOrAuthError(error)) {
          resetShopInitializationCache(user?.uid, uid);
        }
        handleFirestoreError(error, OperationType.GET, settingsPath);
      }
    );

    const unsubs = [
      unsubSettings,
      listenList<Category>(
        'categories',
        (cats) => setCategories(sortCategoriesForDisplay(cats)),
        { protectEmptyOfflineCache: Boolean(cachedOwnerCatalogRef.current?.hasCategories) }
      ),
      listenList<Brand>('brands', setBrands, {
        protectEmptyOfflineCache: Boolean(cachedOwnerCatalogRef.current?.hasBrands),
      }),
      listenList<Supplier>('suppliers', setSuppliers),
      listenList<Customer>('customers', setCustomers),
      listenList<Product>('products', setProducts, {
        protectEmptyOfflineCache: Boolean(cachedOwnerCatalogRef.current?.hasProducts),
      }),
      listenList<Sale>('sales', setLiveSales, {
        transitionOnUpdates: true,
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('saleDate', '>=', hotWindowCutoffIso),
                orderBy('saleDate', 'desc'),
              ],
            }
          : {}),
      }),
      ...(ENABLE_GROUP2_WINDOWING
        ? [
            listenList<Sale>('sales', setOpenCreditSales, {
              extraConstraints: [
                where('balanceDue', '>', 0),
                orderBy('balanceDue', 'desc'),
              ],
            }),
          ]
        : []),
      listenList<SaleItem>('saleItems', setLiveSaleItems, {
        transitionOnUpdates: true,
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('saleDate', '>=', hotWindowCutoffIso),
                orderBy('saleDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<Purchase>('purchases', setLivePurchases, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('purchaseDate', '>=', hotWindowCutoffIso),
                orderBy('purchaseDate', 'desc'),
              ],
            }
          : {}),
      }),
      ...(ENABLE_GROUP2_WINDOWING
        ? [
            listenList<Purchase>('purchases', setUnpaidPurchases, {
              extraConstraints: [
                where('balanceDue', '>', 0),
                orderBy('balanceDue', 'desc'),
              ],
            }),
          ]
        : []),
      listenList<PurchaseItem>('purchaseItems', setLivePurchaseItems, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('purchaseDate', '>=', hotWindowCutoffIso),
                orderBy('purchaseDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<PurchaseReturn>('purchaseReturns', setLivePurchaseReturns, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('returnDate', '>=', hotWindowCutoffIso),
                orderBy('returnDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<SupplierCredit>('supplierCredits', setLiveSupplierCredits, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('status', 'in', ['available', 'partial']),
                orderBy('creditDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<OwnerWithdrawal>('ownerWithdrawals', setLiveOwnerWithdrawals, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('withdrawalDate', '>=', hotWindowCutoffIso),
                orderBy('withdrawalDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<CustomerPayment>('customerPayments', setLiveCustomerPayments, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('paymentDate', '>=', hotWindowCutoffIso),
                orderBy('paymentDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<SaleReturn>('salesReturns', setLiveSalesReturns, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('returnDate', '>=', hotWindowCutoffIso),
                orderBy('returnDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<CustomerCredit>('customerCredits', setLiveCustomerCredits, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('status', 'in', ['available', 'partial']),
                orderBy('creditDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<Expense>('expenses', setLiveExpenses, {
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('expenseDate', '>=', hotWindowCutoffIso),
                orderBy('expenseDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<StockMovement>('stockMovements', setLiveStockMovements, {
        transitionOnUpdates: true,
        ...(ENABLE_GROUP2_WINDOWING
          ? {
              extraConstraints: [
                where('movementDate', '>=', hotWindowCutoffIso),
                orderBy('movementDate', 'desc'),
              ],
            }
          : {}),
      }),
      listenList<StockAdjustment>('stockAdjustments', setLiveStockAdjustments, {
        transitionOnUpdates: true,
        extraConstraints: [orderBy('createdAt', 'desc'), limit(STOCK_ADJUSTMENTS_LIVE_LIMIT)],
        pageLimit: STOCK_ADJUSTMENTS_LIVE_LIMIT,
        onPageMeta: (hasMore, lastDoc) => {
          liveStockAdjustmentsSettledRef.current = true;
          setStockAdjustmentsHasMore(hasMore);
          setStockAdjustmentsLastDoc(lastDoc);
        },
      }),
      listenList<InventoryBatch>('inventoryBatches', setInventoryBatches, {
        transitionOnUpdates: true,
        extraConstraints: [where('status', '==', 'active')],
      }),
      listenList<StaffMember>('staff', setStaffMembers),
      listenList<AdminMember>('adminMembers', setAdminMembers),
      listenList<StaffSale>('staffSales', setStaffSales, {
        extraConstraints: [where('syncedToLedger', '==', false)],
      }),
      listenList<WebsiteOrderHeader & { items?: WebsiteOrderItem[] }>(
        'websiteOrders',
        setRawWebsiteOrders,
        {
          extraConstraints: [
            where('status', 'in', ACTIVE_WEBSITE_ORDER_STATUSES),
            orderBy('createdAt', 'desc'),
          ],
        }
      ),
    ];

    return () => {
      unsubs.forEach((u) => u());
    };
  }, [
    user,
    sessionRole,
    shopId,
    initializingShop,
    shopReady,
    hotWindowCutoffIso,
    resetGroup2LedgerState,
    staffProfile?.isActive,
    staffProfile?.permissions?.canViewStock,
    staffProfile?.permissions?.canAddSales,
    staffProfile?.permissions?.canViewOwnSales,
  ]);

  const canLoadWebsiteOrderItems =
    Boolean(user && shopId && sessionRole && shopReady && !initializingShop) &&
    (sessionRole === 'owner' ||
      (sessionRole === 'sales_staff' &&
        Boolean(staffProfile?.isActive) &&
        Boolean(staffProfile?.permissions?.canAddSales)));
  const websiteOrdersScopeKey = canLoadWebsiteOrderItems ? `${shopId}:${sessionRole}` : '';

  // Keep in-memory website order items cache scoped and pruned when headers disappear
  useEffect(() => {
    const registry = websiteOrderItemInflightRef.current;
    if (registry.scopeKey !== websiteOrdersScopeKey) {
      registry.inflight.clear();
      registry.scopeKey = websiteOrdersScopeKey;
      websiteOrderItemsMapRef.current = {};
      setWebsiteOrderItemsMap({});
    }

    if (!websiteOrdersScopeKey) {
      return;
    }

    const allOrderIds = new Set(rawWebsiteOrders.map((o) => o.id));
    setWebsiteOrderItemsMap((prev) => {
      let pruned = false;
      for (const k of Object.keys(prev)) {
        if (!allOrderIds.has(k)) {
          pruned = true;
          break;
        }
      }
      if (!pruned) return prev;
      const next = { ...prev };
      for (const k of Object.keys(next)) {
        if (!allOrderIds.has(k)) {
          delete next[k];
        }
      }
      websiteOrderItemsMapRef.current = next;
      return next;
    });
  }, [websiteOrdersScopeKey, rawWebsiteOrders]);

  // Clear any in-flight tracking on provider unmount
  useEffect(() => {
    const registry = websiteOrderItemInflightRef.current;
    return () => {
      registry.inflight.clear();
    };
  }, []);

  const loadWebsiteOrderItems = useCallback(
    async (orderId: string, force = false): Promise<WebsiteOrderItem[]> => {
      if (!orderId || !shopId || !websiteOrdersScopeKey) return [];
      if (!force && Object.prototype.hasOwnProperty.call(websiteOrderItemsMapRef.current, orderId)) {
        return websiteOrderItemsMapRef.current[orderId];
      }

      const registry = websiteOrderItemInflightRef.current;
      if (registry.scopeKey !== websiteOrdersScopeKey) {
        registry.inflight.clear();
        registry.scopeKey = websiteOrdersScopeKey;
      }

      const existingPromise = !force ? registry.inflight.get(orderId) : undefined;
      if (existingPromise) {
        return existingPromise;
      }

      const requestScopeKey = websiteOrdersScopeKey;
      const header = rawWebsiteOrdersRef.current.find((o) => o.id === orderId);
      const legacyItems = Array.isArray(header?.items) ? [...header.items] : [];
      const itemsPath = `shops/${shopId}/websiteOrders/${orderId}/items`;
      const itemsQ = query(
        collection(db, 'shops', shopId, 'websiteOrders', orderId, 'items'),
        where('ownerUid', '==', shopId)
      );

      const fetchPromise = getDocs(itemsQ)
        .then((snap) => {
          const items = !snap.empty
            ? snap.docs.map((d) => ({
                id: d.id,
                ...(d.data() as Omit<WebsiteOrderItem, 'id'>),
              }))
            : legacyItems;
          if (websiteOrderItemInflightRef.current.scopeKey === requestScopeKey) {
            websiteOrderItemsMapRef.current = {
              ...websiteOrderItemsMapRef.current,
              [orderId]: items,
            };
            setWebsiteOrderItemsMap((prev) => ({
              ...prev,
              [orderId]: items,
            }));
          }
          return items;
        })
        .catch((error) => {
          if (isNetworkOrOfflineError(error)) {
            return legacyItems;
          }
          handleFirestoreError(error, OperationType.LIST, itemsPath);
        })
        .finally(() => {
          if (websiteOrderItemInflightRef.current.scopeKey === requestScopeKey) {
            websiteOrderItemInflightRef.current.inflight.delete(orderId);
          }
        });

      registry.inflight.set(orderId, fetchPromise);
      return fetchPromise;
    },
    [shopId, websiteOrdersScopeKey]
  );

  const sales = useMemo(() => {
    if (!ENABLE_GROUP2_WINDOWING) return liveSales;
    const openUnpaid = openCreditSales.filter((s) => s.status !== 'cancelled');
    return mergeLedgerCollections(
      mergeLedgerCollections(liveSales, openUnpaid),
      historicalSales
    );
  }, [liveSales, openCreditSales, historicalSales]);

  const customerPayments = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveCustomerPayments, historicalCustomerPayments)
        : liveCustomerPayments,
    [liveCustomerPayments, historicalCustomerPayments]
  );

  const saleItems = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveSaleItems, historicalSaleItems)
        : liveSaleItems,
    [liveSaleItems, historicalSaleItems]
  );

  const salesReturns = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveSalesReturns, historicalSalesReturns)
        : liveSalesReturns,
    [liveSalesReturns, historicalSalesReturns]
  );

  const customerCredits = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveCustomerCredits, historicalCustomerCredits)
        : liveCustomerCredits,
    [liveCustomerCredits, historicalCustomerCredits]
  );

  const purchases = useMemo(() => {
    if (!ENABLE_GROUP2_WINDOWING) return livePurchases;
    // Note: cancelPurchase preserves balanceDue > 0 on cancelled POs, so exclude cancelled from unpaidPurchases
    const openUnpaid = unpaidPurchases.filter((p) => p.status !== 'cancelled');
    return mergeLedgerCollections(
      mergeLedgerCollections(livePurchases, openUnpaid),
      historicalPurchases
    );
  }, [livePurchases, unpaidPurchases, historicalPurchases]);

  const purchaseItems = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(livePurchaseItems, historicalPurchaseItems)
        : livePurchaseItems,
    [livePurchaseItems, historicalPurchaseItems]
  );

  const purchaseReturns = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(livePurchaseReturns, historicalPurchaseReturns)
        : livePurchaseReturns,
    [livePurchaseReturns, historicalPurchaseReturns]
  );

  const supplierCredits = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveSupplierCredits, historicalSupplierCredits)
        : liveSupplierCredits,
    [liveSupplierCredits, historicalSupplierCredits]
  );

  const ownerWithdrawals = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveOwnerWithdrawals, historicalOwnerWithdrawals)
        : liveOwnerWithdrawals,
    [liveOwnerWithdrawals, historicalOwnerWithdrawals]
  );

  const expenses = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveExpenses, historicalExpenses)
        : liveExpenses,
    [liveExpenses, historicalExpenses]
  );

  const stockMovements = useMemo(
    () =>
      ENABLE_GROUP2_WINDOWING
        ? mergeLedgerCollections(liveStockMovements, historicalStockMovements)
        : liveStockMovements,
    [liveStockMovements, historicalStockMovements]
  );

  const stockAdjustments = useMemo(
    () => mergeLedgerCollections(liveStockAdjustments, historicalStockAdjustments),
    [liveStockAdjustments, historicalStockAdjustments]
  );
  stockAdjustmentsSnapshotRef.current = {
    items: stockAdjustments,
    hasMore: stockAdjustmentsHasMore,
  };

  const refreshLifetimeKPIs = useCallback(async () => {
    if (!ENABLE_GROUP2_WINDOWING || sessionRole !== 'owner' || !shopId) return;
    if (kpiRefreshInFlightRef.current) {
      return kpiRefreshInFlightRef.current;
    }
    if (kpiRefreshTimerRef.current !== null) {
      window.clearTimeout(kpiRefreshTimerRef.current);
      kpiRefreshTimerRef.current = null;
    }
    const targetShopId = shopId;
    const requestGen = activeOwnerScopeRef.current.generation;
    const isCurrentScope = () =>
      activeOwnerScopeRef.current.shopId === targetShopId &&
      activeOwnerScopeRef.current.sessionRole === 'owner' &&
      activeOwnerScopeRef.current.generation === requestGen;

    const startVersion = kpiMutationVersionRef.current;
    lastKpiRefreshAtRef.current = Date.now();
    setLifetimeKPIsLoading(true);
    let task: Promise<void> | null = null;
    task = (async () => {
      try {
        const adjState = stockAdjustmentsSnapshotRef.current;
        const hasCompleteAdjustments =
          liveStockAdjustmentsSettledRef.current &&
          (!adjState.hasMore || allStockAdjustmentsLoadedShopRef.current === targetShopId);
        const kpis = await fetchShopLifetimeKPIs(
          targetShopId,
          undefined,
          hasCompleteAdjustments ? { stockAdjustments: adjState.items } : undefined
        );
        if (!isCurrentScope()) return;
        setLifetimeKPIs(kpis);
        if (kpiMutationVersionRef.current === startVersion) {
          lifetimeKpisDirtyRef.current = false;
        }
      } catch (err) {
        if (!isCurrentScope()) return;
        if (isFirestorePermissionOrAuthError(err)) {
          resetShopInitializationCache(user?.uid, targetShopId);
        }
        console.warn('Failed to refresh lifetime KPIs:', err);
      } finally {
        if (kpiRefreshInFlightRef.current === task) {
          kpiRefreshInFlightRef.current = null;
        }
        if (isCurrentScope()) {
          setLifetimeKPIsLoading(false);
        }
      }
    })();
    kpiRefreshInFlightRef.current = task;
    return task;
  }, [sessionRole, shopId, user?.uid]);

  const refreshLifetimeKPIsIfStale = useCallback(async () => {
    if (!ENABLE_GROUP2_WINDOWING || sessionRole !== 'owner' || !shopId) return;
    if (!lifetimeKpisDirtyRef.current) return;
    if (kpiRefreshInFlightRef.current) {
      return kpiRefreshInFlightRef.current;
    }
    const KPI_STALE_COOLDOWN_MS = 15_000;
    const elapsed = Date.now() - lastKpiRefreshAtRef.current;
    if (lastKpiRefreshAtRef.current > 0 && elapsed < KPI_STALE_COOLDOWN_MS) {
      if (kpiRefreshTimerRef.current === null) {
        const waitMs = Math.max(300, KPI_STALE_COOLDOWN_MS - elapsed);
        kpiRefreshTimerRef.current = window.setTimeout(() => {
          kpiRefreshTimerRef.current = null;
          if (lifetimeKpisDirtyRef.current) {
            void refreshLifetimeKPIs();
          }
        }, waitMs);
      }
      return;
    }
    await refreshLifetimeKPIs();
  }, [sessionRole, shopId, refreshLifetimeKPIs]);

  const ensureAllStockAdjustmentsLoaded = useCallback(async (): Promise<void> => {
    if (sessionRole !== 'owner' || !shopId || !stockAdjustmentsHasMore) return;
    const targetShopId = shopId;
    const requestGen = activeOwnerScopeRef.current.generation;
    const isCurrentScope = () =>
      activeOwnerScopeRef.current.shopId === targetShopId &&
      activeOwnerScopeRef.current.sessionRole === 'owner' &&
      activeOwnerScopeRef.current.generation === requestGen;

    if (allStockAdjustmentsLoadedShopRef.current === targetShopId) return;
    const activeFlight = allStockAdjustmentsInFlightRef.current;
    if (
      activeFlight &&
      activeFlight.shopId === targetShopId &&
      activeFlight.generation === requestGen
    ) {
      await activeFlight.promise;
      return;
    }

    const flightEntry: {
      shopId: string;
      generation: number;
      promise: Promise<void>;
    } = {
      shopId: targetShopId,
      generation: requestGen,
      promise: Promise.resolve(),
    };

    const task = (async () => {
      try {
        const allAdjustments = await fetchAllStockAdjustmentsForExport(targetShopId);
        if (!isCurrentScope()) return;
        setHistoricalStockAdjustments(allAdjustments);
        allStockAdjustmentsLoadedShopRef.current = targetShopId;
      } catch (err) {
        if (!isCurrentScope()) return;
        if (isNetworkOrOfflineError(err)) {
          console.warn('Full stockAdjustments load skipped while offline/unavailable:', err);
          return;
        }
        if (isFirestorePermissionOrAuthError(err)) {
          resetShopInitializationCache(user?.uid, targetShopId);
        }
        throw err;
      } finally {
        if (allStockAdjustmentsInFlightRef.current === flightEntry) {
          allStockAdjustmentsInFlightRef.current = null;
        }
      }
    })();

    flightEntry.promise = task;
    allStockAdjustmentsInFlightRef.current = flightEntry;
    await task;
  }, [sessionRole, shopId, stockAdjustmentsHasMore, user?.uid]);

  const ensureExpenseCategoriesLoaded = useCallback(
    async (force = false): Promise<ExpenseCategory[]> => {
      if (!user || sessionRole !== 'owner' || !shopId || initializingShop || !shopReady) {
        return [];
      }
      const targetShopId = shopId;
      const requestGen = activeOwnerScopeRef.current.generation;
      const isCurrentScope = () =>
        activeOwnerScopeRef.current.shopId === targetShopId &&
        activeOwnerScopeRef.current.sessionRole === 'owner' &&
        activeOwnerScopeRef.current.generation === requestGen;

      if (!force && expenseCategoriesLoadedScopeRef.current === targetShopId) {
        return expenseCategoriesRef.current;
      }

      const activeFlight = expenseCategoriesInFlightRef.current;
      if (
        activeFlight &&
        activeFlight.shopId === targetShopId &&
        activeFlight.generation === requestGen &&
        (!force || activeFlight.force)
      ) {
        return activeFlight.promise;
      }

      const path = `shops/${targetShopId}/expenseCategories`;
      const mySeq = ++expenseCategoriesRequestSeqRef.current;
      setExpenseCategoriesLoading(true);
      setExpenseCategoriesError(null);

      const flightEntry: {
        shopId: string;
        generation: number;
        force: boolean;
        seq: number;
        promise: Promise<ExpenseCategory[]>;
      } = {
        shopId: targetShopId,
        generation: requestGen,
        force,
        seq: mySeq,
        promise: Promise.resolve([]),
      };

      const task = (async (): Promise<ExpenseCategory[]> => {
        try {
          const q = query(
            collection(db, 'shops', targetShopId, 'expenseCategories'),
            where('ownerUid', '==', targetShopId)
          );
          const snap = await getDocs(q);
          if (!isCurrentScope() || expenseCategoriesRequestSeqRef.current !== mySeq) {
            return expenseCategoriesRef.current;
          }
          const list = snap.docs.map(
            (d) => ({ ...(d.data() as Omit<ExpenseCategory, 'id'>), id: d.id }) as ExpenseCategory
          );
          setExpenseCategories(list);
          setExpenseCategoriesLoaded(true);
          setExpenseCategoriesError(null);
          expenseCategoriesLoadedScopeRef.current = targetShopId;
          return list;
        } catch (err) {
          if (!isCurrentScope() || expenseCategoriesRequestSeqRef.current !== mySeq) {
            return expenseCategoriesRef.current;
          }
          if (isNetworkOrOfflineError(err)) {
            console.warn('Lazy expenseCategories load skipped while offline/unavailable:', err);
            setExpenseCategoriesError(
              'Connection issue while loading expense categories. Please retry.'
            );
            return expenseCategoriesRef.current;
          }
          if (isFirestorePermissionOrAuthError(err)) {
            resetShopInitializationCache(user?.uid, targetShopId);
          }
          try {
            handleFirestoreError(err, OperationType.LIST, path);
          } catch (safeErr) {
            setExpenseCategoriesError(
              safeErr instanceof Error ? safeErr.message : 'Unable to load expense categories.'
            );
          }
          return expenseCategoriesRef.current;
        } finally {
          if (expenseCategoriesInFlightRef.current === flightEntry) {
            expenseCategoriesInFlightRef.current = null;
          }
          if (isCurrentScope() && expenseCategoriesRequestSeqRef.current === mySeq) {
            setExpenseCategoriesLoading(false);
          }
        }
      })();

      flightEntry.promise = task;
      expenseCategoriesInFlightRef.current = flightEntry;
      return task;
    },
    [user, sessionRole, shopId, initializingShop, shopReady]
  );

  const ensureProductTemplatesLoaded = useCallback(
    async (force = false): Promise<ProductTemplate[]> => {
      if (!user || sessionRole !== 'owner' || !shopId || initializingShop || !shopReady) {
        return [];
      }
      const targetShopId = shopId;
      const requestGen = activeOwnerScopeRef.current.generation;
      const isCurrentScope = () =>
        activeOwnerScopeRef.current.shopId === targetShopId &&
        activeOwnerScopeRef.current.sessionRole === 'owner' &&
        activeOwnerScopeRef.current.generation === requestGen;

      if (!force && productTemplatesLoadedScopeRef.current === targetShopId) {
        return productTemplatesRef.current;
      }

      const activeFlight = productTemplatesInFlightRef.current;
      if (
        activeFlight &&
        activeFlight.shopId === targetShopId &&
        activeFlight.generation === requestGen &&
        (!force || activeFlight.force)
      ) {
        return activeFlight.promise;
      }

      const path = `shops/${targetShopId}/productTemplates`;
      const mySeq = ++productTemplatesRequestSeqRef.current;
      setProductTemplatesLoading(true);
      setProductTemplatesError(null);

      const flightEntry: {
        shopId: string;
        generation: number;
        force: boolean;
        seq: number;
        promise: Promise<ProductTemplate[]>;
      } = {
        shopId: targetShopId,
        generation: requestGen,
        force,
        seq: mySeq,
        promise: Promise.resolve([]),
      };

      const task = (async (): Promise<ProductTemplate[]> => {
        try {
          const q = query(
            collection(db, 'shops', targetShopId, 'productTemplates'),
            where('ownerUid', '==', targetShopId)
          );
          const snap = await getDocs(q);
          if (!isCurrentScope() || productTemplatesRequestSeqRef.current !== mySeq) {
            return productTemplatesRef.current;
          }
          const list = snap.docs.map(
            (d) => ({ ...(d.data() as Omit<ProductTemplate, 'id'>), id: d.id }) as ProductTemplate
          );
          setProductTemplates(list);
          setProductTemplatesLoaded(true);
          setProductTemplatesError(null);
          productTemplatesLoadedScopeRef.current = targetShopId;
          return list;
        } catch (err) {
          if (!isCurrentScope() || productTemplatesRequestSeqRef.current !== mySeq) {
            return productTemplatesRef.current;
          }
          if (isNetworkOrOfflineError(err)) {
            console.warn('Lazy productTemplates load skipped while offline/unavailable:', err);
            setProductTemplatesError(
              'Connection issue while loading catalog templates. Please retry.'
            );
            return productTemplatesRef.current;
          }
          if (isFirestorePermissionOrAuthError(err)) {
            resetShopInitializationCache(user?.uid, targetShopId);
          }
          try {
            handleFirestoreError(err, OperationType.LIST, path);
          } catch (safeErr) {
            setProductTemplatesError(
              safeErr instanceof Error ? safeErr.message : 'Unable to load catalog templates.'
            );
          }
          return productTemplatesRef.current;
        } finally {
          if (productTemplatesInFlightRef.current === flightEntry) {
            productTemplatesInFlightRef.current = null;
          }
          if (isCurrentScope() && productTemplatesRequestSeqRef.current === mySeq) {
            setProductTemplatesLoading(false);
          }
        }
      })();

      flightEntry.promise = task;
      productTemplatesInFlightRef.current = flightEntry;
      return task;
    },
    [user, sessionRole, shopId, initializingShop, shopReady]
  );

  const ensureAuditLogsLoaded = useCallback(
    async (force = false): Promise<AuditLog[]> => {
      if (!user || sessionRole !== 'owner' || !shopId || initializingShop || !shopReady) {
        return [];
      }
      const targetShopId = shopId;
      const requestGen = activeOwnerScopeRef.current.generation;
      const isCurrentScope = () =>
        activeOwnerScopeRef.current.shopId === targetShopId &&
        activeOwnerScopeRef.current.sessionRole === 'owner' &&
        activeOwnerScopeRef.current.generation === requestGen;

      if (!force && auditLogsLoadedScopeRef.current === targetShopId) {
        return auditLogsRef.current;
      }

      const activeFlight = auditLogsInFlightRef.current;
      if (
        activeFlight &&
        activeFlight.shopId === targetShopId &&
        activeFlight.generation === requestGen &&
        (!force || activeFlight.force)
      ) {
        return activeFlight.promise;
      }

      const path = `shops/${targetShopId}/auditLogs`;
      const mySeq = ++auditLogsRequestSeqRef.current;
      setAuditLogsLoading(true);
      setAuditLogsError(null);

      const flightEntry: {
        shopId: string;
        generation: number;
        force: boolean;
        seq: number;
        promise: Promise<AuditLog[]>;
      } = {
        shopId: targetShopId,
        generation: requestGen,
        force,
        seq: mySeq,
        promise: Promise.resolve([]),
      };

      const task = (async (): Promise<AuditLog[]> => {
        try {
          const q = query(
            collection(db, 'shops', targetShopId, 'auditLogs'),
            where('ownerUid', '==', targetShopId),
            orderBy('createdAt', 'desc'),
            limit(AUDIT_LOGS_LIVE_LIMIT)
          );
          const snap = await getDocs(q);
          if (!isCurrentScope() || auditLogsRequestSeqRef.current !== mySeq) {
            return auditLogsRef.current;
          }
          const list = snap.docs.map(
            (d) => ({ ...(d.data() as Omit<AuditLog, 'id'>), id: d.id }) as AuditLog
          );
          const hasMore = snap.docs.length >= AUDIT_LOGS_LIVE_LIMIT;
          const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
          setAuditLogs(list);
          setAuditLogsHasMore(hasMore);
          setAuditLogsLastDoc(lastDoc);
          setAuditLogsLoaded(true);
          setAuditLogsError(null);
          auditLogsLoadedScopeRef.current = targetShopId;
          return list;
        } catch (err) {
          if (!isCurrentScope() || auditLogsRequestSeqRef.current !== mySeq) {
            return auditLogsRef.current;
          }
          if (isNetworkOrOfflineError(err)) {
            console.warn('Lazy auditLogs load skipped while offline/unavailable:', err);
            setAuditLogsError('Connection issue while loading activity logs. Please retry.');
            return auditLogsRef.current;
          }
          if (isFirestorePermissionOrAuthError(err)) {
            resetShopInitializationCache(user?.uid, targetShopId);
          }
          try {
            handleFirestoreError(err, OperationType.LIST, path);
          } catch (safeErr) {
            setAuditLogsError(
              safeErr instanceof Error ? safeErr.message : 'Unable to load activity logs.'
            );
          }
          return auditLogsRef.current;
        } finally {
          if (auditLogsInFlightRef.current === flightEntry) {
            auditLogsInFlightRef.current = null;
          }
          if (isCurrentScope() && auditLogsRequestSeqRef.current === mySeq) {
            setAuditLogsLoading(false);
          }
        }
      })();

      flightEntry.promise = task;
      auditLogsInFlightRef.current = flightEntry;
      return task;
    },
    [user, sessionRole, shopId, initializingShop, shopReady]
  );

  const ensureBackupsLoaded = useCallback(
    async (force = false): Promise<BackupRecord[]> => {
      if (!user || sessionRole !== 'owner' || !shopId || initializingShop || !shopReady) {
        return [];
      }
      const targetShopId = shopId;
      const requestGen = activeOwnerScopeRef.current.generation;
      const isCurrentScope = () =>
        activeOwnerScopeRef.current.shopId === targetShopId &&
        activeOwnerScopeRef.current.sessionRole === 'owner' &&
        activeOwnerScopeRef.current.generation === requestGen;

      if (!force && backupsLoadedScopeRef.current === targetShopId) {
        return backupsRef.current;
      }

      const activeFlight = backupsInFlightRef.current;
      if (
        activeFlight &&
        activeFlight.shopId === targetShopId &&
        activeFlight.generation === requestGen &&
        (!force || activeFlight.force)
      ) {
        return activeFlight.promise;
      }

      const path = `shops/${targetShopId}/backups`;
      const mySeq = ++backupsRequestSeqRef.current;
      setBackupsLoading(true);
      setBackupsError(null);

      const flightEntry: {
        shopId: string;
        generation: number;
        force: boolean;
        seq: number;
        promise: Promise<BackupRecord[]>;
      } = {
        shopId: targetShopId,
        generation: requestGen,
        force,
        seq: mySeq,
        promise: Promise.resolve([]),
      };

      const task = (async (): Promise<BackupRecord[]> => {
        try {
          const q = query(
            collection(db, 'shops', targetShopId, 'backups'),
            where('ownerUid', '==', targetShopId),
            orderBy('createdAt', 'desc'),
            limit(BACKUPS_LIVE_LIMIT)
          );
          const snap = await getDocs(q);
          if (!isCurrentScope() || backupsRequestSeqRef.current !== mySeq) {
            return backupsRef.current;
          }
          const list = snap.docs.map(
            (d) => ({ ...(d.data() as Omit<BackupRecord, 'id'>), id: d.id }) as BackupRecord
          );
          const hasMore = snap.docs.length >= BACKUPS_LIVE_LIMIT;
          const lastDoc = snap.docs.length > 0 ? snap.docs[snap.docs.length - 1] : null;
          setBackups(list);
          setBackupsHasMore(hasMore);
          setBackupsLastDoc(lastDoc);
          setBackupsLoaded(true);
          setBackupsError(null);
          backupsLoadedScopeRef.current = targetShopId;
          return list;
        } catch (err) {
          if (!isCurrentScope() || backupsRequestSeqRef.current !== mySeq) {
            return backupsRef.current;
          }
          if (isNetworkOrOfflineError(err)) {
            console.warn('Lazy backups load skipped while offline/unavailable:', err);
            setBackupsError('Connection issue while loading backup snapshots. Please retry.');
            return backupsRef.current;
          }
          if (isFirestorePermissionOrAuthError(err)) {
            resetShopInitializationCache(user?.uid, targetShopId);
          }
          try {
            handleFirestoreError(err, OperationType.LIST, path);
          } catch (safeErr) {
            setBackupsError(
              safeErr instanceof Error ? safeErr.message : 'Unable to load backup snapshots.'
            );
          }
          return backupsRef.current;
        } finally {
          if (backupsInFlightRef.current === flightEntry) {
            backupsInFlightRef.current = null;
          }
          if (isCurrentScope() && backupsRequestSeqRef.current === mySeq) {
            setBackupsLoading(false);
          }
        }
      })();

      flightEntry.promise = task;
      backupsInFlightRef.current = flightEntry;
      return task;
    },
    [user, sessionRole, shopId, initializingShop, shopReady]
  );

  const ensureDateRangeLoaded = useCallback(
    async (
      fromDate: string,
      toDate: string,
      collections: ExtendedDateRangeCollection[] = ['sales', 'saleItems', 'purchases', 'expenses']
    ): Promise<void> => {
      if (!ENABLE_GROUP2_WINDOWING || sessionRole !== 'owner' || !shopId) return;
      if (!fromDate || !toDate) return;

      const targetShopId = shopId;
      const requestGen = activeOwnerScopeRef.current.generation;
      const isCurrentScope = () =>
        activeOwnerScopeRef.current.shopId === targetShopId &&
        activeOwnerScopeRef.current.sessionRole === 'owner' &&
        activeOwnerScopeRef.current.generation === requestGen;

      const uniqueCols = Array.from(new Set(collections));
      const pendingTasks: Promise<void>[] = [];

      if (uniqueCols.includes('stockAdjustments') && stockAdjustmentsHasMore) {
        pendingTasks.push(ensureAllStockAdjustmentsLoaded());
      }

      const start = fromDate <= toDate ? fromDate : toDate;
      const end = fromDate <= toDate ? toDate : fromDate;
      if (start < hotWindowCutoffIso) {
        const dayBeforeCutoff = addDaysToIso(hotWindowCutoffIso, -1);
        const fetchEnd = end < hotWindowCutoffIso ? end : dayBeforeCutoff;
        if (fetchEnd >= start) {
          for (const col of uniqueCols) {
            if (col === 'stockAdjustments') continue;
            const covered = loadedRangesRef.current.some(
              (r) =>
                r.shopId === targetShopId &&
                r.col === col &&
                r.start <= start &&
                r.end >= fetchEnd
            );
            if (covered) continue;

            const flightKey = `${targetShopId}:${requestGen}:${col}:${start}:${fetchEnd}`;
            let task = inFlightRangesRef.current.get(flightKey);
            if (!task) {
              task = (async () => {
                const commitRangeRows = <T extends { id: string }>(
                  rows: T[],
                  prevRef: { current: T[] },
                  setter: React.Dispatch<React.SetStateAction<T[]>>
                ) => {
                  const merged = mergeLedgerCollections(rows, prevRef.current);
                  const { nextRanges, truncatedIncoming, evictedPrevious } =
                    reconcileLoadedRangesAfterMerge(
                      loadedRangesRef.current,
                      targetShopId,
                      col,
                      start,
                      fetchEnd,
                      rows.length,
                      merged.length,
                      RANGE_CACHE_MAX_DOCS
                    );
                  loadedRangesRef.current = nextRanges;
                  if (truncatedIncoming) {
                    console.warn(
                      `[ShopData] Range ${col} (${start}..${fetchEnd}) returned ${rows.length} docs exceeding cache limit (${RANGE_CACHE_MAX_DOCS}); range not marked complete.`
                    );
                  } else if (evictedPrevious) {
                    console.warn(
                      `[ShopData] Merging ${col} (${start}..${fetchEnd}) exceeded cache limit (${RANGE_CACHE_MAX_DOCS}); cleared older cached range markers.`
                    );
                  }
                  if (rows.length > 0) {
                    prevRef.current =
                      merged.length > RANGE_CACHE_MAX_DOCS
                        ? merged.slice(0, RANGE_CACHE_MAX_DOCS)
                        : merged;
                    setter((prev) =>
                      mergeLedgerCollections(rows, prev).slice(0, RANGE_CACHE_MAX_DOCS)
                    );
                  }
                };

                if (col === 'supplierCredits') {
                  const rows = await fetchSupplierCreditsInRangeByStatus(
                    targetShopId,
                    'exhausted',
                    start,
                    fetchEnd
                  );
                  if (!isCurrentScope()) return;
                  commitRangeRows(rows, historicalSupplierCreditsRef, setHistoricalSupplierCredits);
                  return;
                }
                if (col === 'customerCredits') {
                  const rows = await fetchCustomerCreditsInRangeByStatus(
                    targetShopId,
                    'exhausted',
                    start,
                    fetchEnd
                  );
                  if (!isCurrentScope()) return;
                  commitRangeRows(rows, historicalCustomerCreditsRef, setHistoricalCustomerCredits);
                  return;
                }

                const dateField =
                  col === 'purchaseReturns' || col === 'salesReturns'
                    ? 'returnDate'
                    : col === 'ownerWithdrawals'
                      ? 'withdrawalDate'
                      : col === 'customerPayments'
                        ? 'paymentDate'
                        : HISTORICAL_LEDGER_DATE_FIELDS[col];
                const rows = await fetchDateRangeCollection<{ id: string }>(
                  targetShopId,
                  col,
                  dateField,
                  start,
                  fetchEnd
                );
                if (!isCurrentScope()) return;
                if (col === 'sales') {
                  commitRangeRows(rows as Sale[], historicalSalesRef, setHistoricalSales);
                } else if (col === 'customerPayments') {
                  commitRangeRows(
                    rows as CustomerPayment[],
                    historicalCustomerPaymentsRef,
                    setHistoricalCustomerPayments
                  );
                } else if (col === 'salesReturns') {
                  commitRangeRows(
                    rows as SaleReturn[],
                    historicalSalesReturnsRef,
                    setHistoricalSalesReturns
                  );
                } else if (col === 'saleItems') {
                  commitRangeRows(rows as SaleItem[], historicalSaleItemsRef, setHistoricalSaleItems);
                } else if (col === 'purchases') {
                  commitRangeRows(rows as Purchase[], historicalPurchasesRef, setHistoricalPurchases);
                } else if (col === 'purchaseItems') {
                  commitRangeRows(
                    rows as PurchaseItem[],
                    historicalPurchaseItemsRef,
                    setHistoricalPurchaseItems
                  );
                } else if (col === 'purchaseReturns') {
                  commitRangeRows(
                    rows as PurchaseReturn[],
                    historicalPurchaseReturnsRef,
                    setHistoricalPurchaseReturns
                  );
                } else if (col === 'ownerWithdrawals') {
                  commitRangeRows(
                    rows as OwnerWithdrawal[],
                    historicalOwnerWithdrawalsRef,
                    setHistoricalOwnerWithdrawals
                  );
                } else if (col === 'expenses') {
                  commitRangeRows(rows as Expense[], historicalExpensesRef, setHistoricalExpenses);
                } else if (col === 'stockMovements') {
                  commitRangeRows(
                    rows as StockMovement[],
                    historicalStockMovementsRef,
                    setHistoricalStockMovements
                  );
                }
              })().finally(() => {
                inFlightRangesRef.current.delete(flightKey);
              });
              inFlightRangesRef.current.set(flightKey, task);
            }
            pendingTasks.push(task);
          }
        }
      }

      if (pendingTasks.length === 0) return;
      setRangeLoadingCount((c) => c + 1);
      try {
        await Promise.all(pendingTasks);
      } catch (err) {
        if (isNetworkOrOfflineError(err)) {
          console.warn('Historical range load skipped while offline/unavailable:', err);
          return;
        }
        if (isFirestorePermissionOrAuthError(err)) {
          resetShopInitializationCache(user?.uid, targetShopId);
        }
        throw err;
      } finally {
        setRangeLoadingCount((c) => Math.max(0, c - 1));
      }
    },
    [sessionRole, shopId, user?.uid, hotWindowCutoffIso, stockAdjustmentsHasMore, ensureAllStockAdjustmentsLoaded]
  );

  const loadOlderSales = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.sales
    ) {
      return;
    }
    loadingOlderFlagsRef.current.sales = true;
    setLoadingOlderSales(true);
    try {
      const res = await fetchPaginatedCollectionPage<Sale>(shopId, 'sales', 'saleDate', {
        pageSize: DEFAULT_CURSOR_PAGE_SIZE,
        afterDoc: olderCursorsRef.current.sales,
        direction: 'desc',
        extraConstraints: [where('saleDate', '<', hotWindowCutoffIso)],
      });
      olderCursorsRef.current.sales = res.lastDoc;
      setHasOlderSales(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalSales((prev) => mergeLedgerCollections(prev, res.items));
        const validDates = res.items
          .map((s) => s.saleDate)
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort();
        if (validDates.length > 0) {
          try {
            const pageItems = await fetchDateRangeCollection<SaleItem>(
              shopId,
              'saleItems',
              'saleDate',
              validDates[0],
              validDates[validDates.length - 1]
            );
            if (pageItems.length > 0) {
              setHistoricalSaleItems((prev) => mergeLedgerCollections(prev, pageItems));
            }
          } catch {
            // Line items will still load on demand on click/edit
          }
        }
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older sales skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.sales = false;
      setLoadingOlderSales(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderPurchases = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.purchases
    ) {
      return;
    }
    loadingOlderFlagsRef.current.purchases = true;
    setLoadingOlderPurchases(true);
    try {
      const res = await fetchPaginatedCollectionPage<Purchase>(
        shopId,
        'purchases',
        'purchaseDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.purchases,
          direction: 'desc',
          extraConstraints: [where('purchaseDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.purchases = res.lastDoc;
      setHasOlderPurchases(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalPurchases((prev) => mergeLedgerCollections(prev, res.items));
        const validDates = res.items
          .map((p) => p.purchaseDate)
          .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
          .sort();
        if (validDates.length > 0) {
          try {
            const pageItems = await fetchDateRangeCollection<PurchaseItem>(
              shopId,
              'purchaseItems',
              'purchaseDate',
              validDates[0],
              validDates[validDates.length - 1]
            );
            if (pageItems.length > 0) {
              setHistoricalPurchaseItems((prev) => mergeLedgerCollections(prev, pageItems));
            }
          } catch {
            // Line items will still load on demand
          }
        }
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older purchases skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.purchases = false;
      setLoadingOlderPurchases(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderExpenses = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.expenses
    ) {
      return;
    }
    loadingOlderFlagsRef.current.expenses = true;
    setLoadingOlderExpenses(true);
    try {
      const res = await fetchPaginatedCollectionPage<Expense>(
        shopId,
        'expenses',
        'expenseDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.expenses,
          direction: 'desc',
          extraConstraints: [where('expenseDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.expenses = res.lastDoc;
      setHasOlderExpenses(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalExpenses((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older expenses skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.expenses = false;
      setLoadingOlderExpenses(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderStockMovements = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.stockMovements
    ) {
      return;
    }
    loadingOlderFlagsRef.current.stockMovements = true;
    setLoadingOlderStockMovements(true);
    try {
      const res = await fetchPaginatedCollectionPage<StockMovement>(
        shopId,
        'stockMovements',
        'movementDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.stockMovements,
          direction: 'desc',
          extraConstraints: [where('movementDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.stockMovements = res.lastDoc;
      setHasOlderStockMovements(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalStockMovements((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older stock movements skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.stockMovements = false;
      setLoadingOlderStockMovements(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderOwnerWithdrawals = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.ownerWithdrawals
    ) {
      return;
    }
    loadingOlderFlagsRef.current.ownerWithdrawals = true;
    setLoadingOlderOwnerWithdrawals(true);
    try {
      const res = await fetchPaginatedCollectionPage<OwnerWithdrawal>(
        shopId,
        'ownerWithdrawals',
        'withdrawalDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.ownerWithdrawals,
          direction: 'desc',
          extraConstraints: [where('withdrawalDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.ownerWithdrawals = res.lastDoc;
      setHasOlderOwnerWithdrawals(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalOwnerWithdrawals((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older owner withdrawals skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.ownerWithdrawals = false;
      setLoadingOlderOwnerWithdrawals(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderPurchaseReturns = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.purchaseReturns
    ) {
      return;
    }
    loadingOlderFlagsRef.current.purchaseReturns = true;
    setLoadingOlderPurchaseReturns(true);
    try {
      const res = await fetchPaginatedCollectionPage<PurchaseReturn>(
        shopId,
        'purchaseReturns',
        'returnDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.purchaseReturns,
          direction: 'desc',
          extraConstraints: [where('returnDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.purchaseReturns = res.lastDoc;
      setHasOlderPurchaseReturns(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalPurchaseReturns((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older purchase returns skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.purchaseReturns = false;
      setLoadingOlderPurchaseReturns(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderCustomerPayments = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.customerPayments
    ) {
      return;
    }
    loadingOlderFlagsRef.current.customerPayments = true;
    setLoadingOlderCustomerPayments(true);
    try {
      const res = await fetchPaginatedCollectionPage<CustomerPayment>(
        shopId,
        'customerPayments',
        'paymentDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.customerPayments,
          direction: 'desc',
          extraConstraints: [where('paymentDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.customerPayments = res.lastDoc;
      setHasOlderCustomerPayments(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalCustomerPayments((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older customer payments skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.customerPayments = false;
      setLoadingOlderCustomerPayments(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderSupplierCredits = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.supplierCredits
    ) {
      return;
    }
    loadingOlderFlagsRef.current.supplierCredits = true;
    setLoadingOlderSupplierCredits(true);
    try {
      const res = await fetchPaginatedCollectionPage<SupplierCredit>(
        shopId,
        'supplierCredits',
        'creditDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.supplierCredits,
          direction: 'desc',
          extraConstraints: [where('status', '==', 'exhausted')],
        }
      );
      olderCursorsRef.current.supplierCredits = res.lastDoc;
      setHasOlderSupplierCredits(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalSupplierCredits((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load exhausted supplier credits skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.supplierCredits = false;
      setLoadingOlderSupplierCredits(false);
    }
  }, [sessionRole, shopId]);

  const loadOlderSalesReturns = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.salesReturns
    ) {
      return;
    }
    loadingOlderFlagsRef.current.salesReturns = true;
    setLoadingOlderSalesReturns(true);
    try {
      const res = await fetchPaginatedCollectionPage<SaleReturn>(
        shopId,
        'salesReturns',
        'returnDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.salesReturns,
          direction: 'desc',
          extraConstraints: [where('returnDate', '<', hotWindowCutoffIso)],
        }
      );
      olderCursorsRef.current.salesReturns = res.lastDoc;
      setHasOlderSalesReturns(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalSalesReturns((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load older sales returns skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.salesReturns = false;
      setLoadingOlderSalesReturns(false);
    }
  }, [sessionRole, shopId, hotWindowCutoffIso]);

  const loadOlderCustomerCredits = useCallback(async () => {
    if (
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      loadingOlderFlagsRef.current.customerCredits
    ) {
      return;
    }
    loadingOlderFlagsRef.current.customerCredits = true;
    setLoadingOlderCustomerCredits(true);
    try {
      const res = await fetchPaginatedCollectionPage<CustomerCredit>(
        shopId,
        'customerCredits',
        'creditDate',
        {
          pageSize: DEFAULT_CURSOR_PAGE_SIZE,
          afterDoc: olderCursorsRef.current.customerCredits,
          direction: 'desc',
          extraConstraints: [where('status', '==', 'exhausted')],
        }
      );
      olderCursorsRef.current.customerCredits = res.lastDoc;
      setHasOlderCustomerCredits(res.hasMore);
      if (res.items.length > 0) {
        setHistoricalCustomerCredits((prev) => mergeLedgerCollections(prev, res.items));
      }
    } catch (err) {
      if (isNetworkOrOfflineError(err)) {
        console.warn('Load exhausted customer credits skipped while offline/unavailable:', err);
        return;
      }
      throw err;
    } finally {
      loadingOlderFlagsRef.current.customerCredits = false;
      setLoadingOlderCustomerCredits(false);
    }
  }, [sessionRole, shopId]);

  const invalidateScopedRanges = useCallback(
    (
      targetShopId: string,
      col: ExtendedDateRangeCollection,
      dates: Array<string | undefined | null>
    ) => {
      const validDates = Array.from(
        new Set(dates.filter((d): d is string => typeof d === 'string' && ISO_DATE_RE.test(d)))
      );
      if (validDates.length === 0) {
        if (isSliceQueryableCollection(col)) {
          invalidateRangeCache(targetShopId, col);
        }
        loadedRangesRef.current = loadedRangesRef.current.filter(
          (r) => !(r.shopId === targetShopId && r.col === col)
        );
        return;
      }

      for (const d of validDates) {
        if (isSliceQueryableCollection(col)) {
          invalidateRangeCache(targetShopId, col, { fromDate: d, toDate: d });
        }
        loadedRangesRef.current = loadedRangesRef.current.filter(
          (r) => !(r.shopId === targetShopId && r.col === col && r.start <= d && r.end >= d)
        );
      }
    },
    []
  );

  const syncHistoricalSaleRecord = useCallback(
    async (saleId: string) => {
      if (!shopId || sessionRole !== 'owner' || !saleId) return;
      try {
        const prevSale = historicalSalesRef.current.find((s) => s.id === saleId);
        const prevItems = historicalSaleItemsRef.current.filter((i) => i.saleId === saleId);
        const prevReturns = historicalSalesReturnsRef.current.filter((r) => r.saleId === saleId);
        const [saleSnap, nextItems, nextReturns] = await Promise.all([
          getDoc(doc(db, 'shops', shopId, 'sales', saleId)),
          fetchSaleItemsBySaleId(shopId, saleId),
          fetchSalesReturnsBySaleId(shopId, saleId),
        ]);
        let freshSaleDate: string | undefined;
        if (saleSnap.exists()) {
          const freshSale = {
            id: saleSnap.id,
            ...(saleSnap.data() as Omit<Sale, 'id'>),
          };
          freshSaleDate = freshSale.saleDate;
          setHistoricalSales((prev) => {
            if (freshSale.saleDate >= hotWindowCutoffIso) {
              return prev.filter((s) => s.id !== saleId);
            }
            const exists = prev.some((s) => s.id === saleId);
            return exists
              ? prev.map((s) => (s.id === saleId ? freshSale : s))
              : [freshSale, ...prev];
          });
        }
        setHistoricalSaleItems((prev) => {
          const withoutSale = prev.filter((i) => i.saleId !== saleId);
          const olderItems = nextItems.filter((i) => i.saleDate < hotWindowCutoffIso);
          return olderItems.length > 0
            ? mergeLedgerCollections(olderItems, withoutSale)
            : withoutSale;
        });
        setHistoricalSalesReturns((prev) => {
          const withoutSale = prev.filter((r) => r.saleId !== saleId);
          const olderReturns = nextReturns.filter((r) => r.returnDate < hotWindowCutoffIso);
          return olderReturns.length > 0
            ? mergeLedgerCollections(olderReturns, withoutSale)
            : withoutSale;
        });
        invalidateScopedRanges(shopId, 'sales', [prevSale?.saleDate, freshSaleDate]);
        invalidateScopedRanges(shopId, 'saleItems', [
          ...prevItems.map((i) => i.saleDate),
          ...nextItems.map((i) => i.saleDate),
          prevSale?.saleDate,
          freshSaleDate,
        ]);
        invalidateScopedRanges(shopId, 'salesReturns', [
          ...prevReturns.map((r) => r.returnDate),
          ...nextReturns.map((r) => r.returnDate),
        ]);
        kpiMutationVersionRef.current += 1;
        void refreshLifetimeKPIs();
      } catch (err) {
        console.warn('Failed to sync historical sale record:', err);
      }
    },
    [shopId, sessionRole, hotWindowCutoffIso, refreshLifetimeKPIs, invalidateScopedRanges]
  );

  const syncHistoricalPurchaseRecord = useCallback(
    async (purchaseId: string) => {
      if (!shopId || sessionRole !== 'owner' || !purchaseId) return;
      try {
        const prevPo = historicalPurchasesRef.current.find((p) => p.id === purchaseId);
        const prevItems = historicalPurchaseItemsRef.current.filter((i) => i.purchaseId === purchaseId);
        const [poSnap, nextItems] = await Promise.all([
          getDoc(doc(db, 'shops', shopId, 'purchases', purchaseId)),
          fetchPurchaseItemsByPurchaseId(shopId, purchaseId),
        ]);
        let freshPoDate: string | undefined;
        if (poSnap.exists()) {
          const freshPo = {
            id: poSnap.id,
            ...(poSnap.data() as Omit<Purchase, 'id'>),
          };
          freshPoDate = freshPo.purchaseDate;
          setHistoricalPurchases((prev) => {
            if (freshPo.purchaseDate >= hotWindowCutoffIso) {
              return prev.filter((p) => p.id !== purchaseId);
            }
            const exists = prev.some((p) => p.id === purchaseId);
            return exists
              ? prev.map((p) => (p.id === purchaseId ? freshPo : p))
              : [freshPo, ...prev];
          });
        }
        setHistoricalPurchaseItems((prev) => {
          const withoutPo = prev.filter((i) => i.purchaseId !== purchaseId);
          const olderItems = nextItems.filter((i) => i.purchaseDate < hotWindowCutoffIso);
          return olderItems.length > 0
            ? mergeLedgerCollections(olderItems, withoutPo)
            : withoutPo;
        });
        invalidateScopedRanges(shopId, 'purchases', [prevPo?.purchaseDate, freshPoDate]);
        invalidateScopedRanges(shopId, 'purchaseItems', [
          ...prevItems.map((i) => i.purchaseDate),
          ...nextItems.map((i) => i.purchaseDate),
          prevPo?.purchaseDate,
          freshPoDate,
        ]);
        kpiMutationVersionRef.current += 1;
        void refreshLifetimeKPIs();
      } catch (err) {
        console.warn('Failed to sync historical purchase record:', err);
      }
    },
    [shopId, sessionRole, hotWindowCutoffIso, refreshLifetimeKPIs, invalidateScopedRanges]
  );

  const syncHistoricalExpenseRecord = useCallback(
    async (expenseId: string, deleted = false) => {
      if (!shopId || sessionRole !== 'owner' || !expenseId) return;
      try {
        const prevExp = historicalExpensesRef.current.find((e) => e.id === expenseId);
        let freshExpDate: string | undefined;
        if (deleted) {
          setHistoricalExpenses((prev) => prev.filter((e) => e.id !== expenseId));
        } else {
          const expSnap = await getDoc(doc(db, 'shops', shopId, 'expenses', expenseId));
          if (expSnap.exists()) {
            const freshExp = {
              id: expSnap.id,
              ...(expSnap.data() as Omit<Expense, 'id'>),
            };
            freshExpDate = freshExp.expenseDate;
            setHistoricalExpenses((prev) => {
              if (freshExp.expenseDate >= hotWindowCutoffIso) {
                return prev.filter((e) => e.id !== expenseId);
              }
              const exists = prev.some((e) => e.id === expenseId);
              return exists
                ? prev.map((e) => (e.id === expenseId ? freshExp : e))
                : [freshExp, ...prev];
            });
          } else {
            setHistoricalExpenses((prev) => prev.filter((e) => e.id !== expenseId));
          }
        }
        invalidateScopedRanges(shopId, 'expenses', [prevExp?.expenseDate, freshExpDate]);
        kpiMutationVersionRef.current += 1;
        void refreshLifetimeKPIs();
      } catch (err) {
        console.warn('Failed to sync historical expense record:', err);
      }
    },
    [shopId, sessionRole, hotWindowCutoffIso, refreshLifetimeKPIs, invalidateScopedRanges]
  );

  // Bootstrap Group 2 KPIs, completeness check, older-page availability & live mutation invalidation
  useEffect(() => {
    if (!ENABLE_GROUP2_WINDOWING || sessionRole !== 'owner' || !shopId || !liveListenersSettled) {
      return;
    }

    if (settledShopBootstrapRef.current !== shopId) {
      settledShopBootstrapRef.current = shopId;
      const bootstrapGen = activeOwnerScopeRef.current.generation;
      const isBootstrapScope = () =>
        activeOwnerScopeRef.current.shopId === shopId &&
        activeOwnerScopeRef.current.sessionRole === 'owner' &&
        activeOwnerScopeRef.current.generation === bootstrapGen;
      prevLiveLedgerRef.current = {
        shopId,
        liveSales,
        liveCustomerPayments,
        liveSaleItems,
        liveSalesReturns,
        liveCustomerCredits,
        livePurchases,
        liveExpenses,
        liveStockMovements,
        livePurchaseReturns,
        liveOwnerWithdrawals,
        liveSupplierCredits,
        liveStockAdjustments,
      };

      void refreshLifetimeKPIs();

      void verifyCollectionDateCompleteness(shopId)
        .then(async (status) => {
          if (!isBootstrapScope()) return;
          setCompletenessStatus(status);
          if (status.allComplete) return;
          const tasks: Promise<void>[] = [];
          if (status.collections.sales.missingCount > 0) {
            tasks.push(
              fetchUndatedLedgerDocs<Sale>(shopId, 'sales').then((rows) => {
                if (isBootstrapScope() && rows.length > 0) {
                  setHistoricalSales((prev) => mergeLedgerCollections(prev, rows));
                }
              })
            );
          }
          if (status.collections.saleItems.missingCount > 0) {
            tasks.push(
              fetchUndatedLedgerDocs<SaleItem>(shopId, 'saleItems').then((rows) => {
                if (isBootstrapScope() && rows.length > 0) {
                  setHistoricalSaleItems((prev) => mergeLedgerCollections(prev, rows));
                }
              })
            );
          }
          if (status.collections.purchases.missingCount > 0) {
            tasks.push(
              fetchUndatedLedgerDocs<Purchase>(shopId, 'purchases').then((rows) => {
                if (isBootstrapScope() && rows.length > 0) {
                  setHistoricalPurchases((prev) => mergeLedgerCollections(prev, rows));
                }
              })
            );
          }
          if (status.collections.purchaseItems.missingCount > 0) {
            tasks.push(
              fetchUndatedLedgerDocs<PurchaseItem>(shopId, 'purchaseItems').then((rows) => {
                if (isBootstrapScope() && rows.length > 0) {
                  setHistoricalPurchaseItems((prev) => mergeLedgerCollections(prev, rows));
                }
              })
            );
          }
          if (status.collections.expenses.missingCount > 0) {
            tasks.push(
              fetchUndatedLedgerDocs<Expense>(shopId, 'expenses').then((rows) => {
                if (isBootstrapScope() && rows.length > 0) {
                  setHistoricalExpenses((prev) => mergeLedgerCollections(prev, rows));
                }
              })
            );
          }
          if (status.collections.stockMovements.missingCount > 0) {
            tasks.push(
              fetchUndatedLedgerDocs<StockMovement>(shopId, 'stockMovements').then((rows) => {
                if (isBootstrapScope() && rows.length > 0) {
                  setHistoricalStockMovements((prev) => mergeLedgerCollections(prev, rows));
                }
              })
            );
          }
          await Promise.all(tasks);
        })
        .catch((err) => {
          console.warn('Collection date completeness check skipped:', err);
        });

      const probeOlderExists = async (
        colName:
          | 'sales'
          | 'customerPayments'
          | 'salesReturns'
          | 'purchases'
          | 'expenses'
          | 'stockMovements'
          | 'ownerWithdrawals'
          | 'purchaseReturns',
        dateField: string
      ): Promise<boolean> => {
        try {
          const snap = await getDocs(
            query(
              collection(db, 'shops', shopId, colName),
              where('ownerUid', '==', shopId),
              where(dateField, '<', hotWindowCutoffIso),
              orderBy(dateField, 'desc'),
              limit(1)
            )
          );
          return !snap.empty;
        } catch {
          return false;
        }
      };

      const probeExhaustedCreditsExists = async (
        colName: 'supplierCredits' | 'customerCredits'
      ): Promise<boolean> => {
        try {
          const snap = await getDocs(
            query(
              collection(db, 'shops', shopId, colName),
              where('ownerUid', '==', shopId),
              where('status', '==', 'exhausted'),
              orderBy('creditDate', 'desc'),
              limit(1)
            )
          );
          return !snap.empty;
        } catch {
          return false;
        }
      };

      void Promise.all([
        probeOlderExists('sales', 'saleDate').then((v) => isBootstrapScope() && setHasOlderSales(v)),
        probeOlderExists('customerPayments', 'paymentDate').then(
          (v) => isBootstrapScope() && setHasOlderCustomerPayments(v)
        ),
        probeOlderExists('salesReturns', 'returnDate').then(
          (v) => isBootstrapScope() && setHasOlderSalesReturns(v)
        ),
        probeExhaustedCreditsExists('customerCredits').then(
          (v) => isBootstrapScope() && setHasOlderCustomerCredits(v)
        ),
        probeOlderExists('purchases', 'purchaseDate').then(
          (v) => isBootstrapScope() && setHasOlderPurchases(v)
        ),
        probeOlderExists('purchaseReturns', 'returnDate').then(
          (v) => isBootstrapScope() && setHasOlderPurchaseReturns(v)
        ),
        probeExhaustedCreditsExists('supplierCredits').then(
          (v) => isBootstrapScope() && setHasOlderSupplierCredits(v)
        ),
        probeOlderExists('ownerWithdrawals', 'withdrawalDate').then(
          (v) => isBootstrapScope() && setHasOlderOwnerWithdrawals(v)
        ),
        probeOlderExists('expenses', 'expenseDate').then(
          (v) => isBootstrapScope() && setHasOlderExpenses(v)
        ),
        probeOlderExists('stockMovements', 'movementDate').then(
          (v) => isBootstrapScope() && setHasOlderStockMovements(v)
        ),
      ]);
      return;
    }

    const prev = prevLiveLedgerRef.current;
    if (!prev || prev.shopId !== shopId) {
      prevLiveLedgerRef.current = {
        shopId,
        liveSales,
        liveCustomerPayments,
        liveSaleItems,
        liveSalesReturns,
        liveCustomerCredits,
        livePurchases,
        liveExpenses,
        liveStockMovements,
        livePurchaseReturns,
        liveOwnerWithdrawals,
        liveSupplierCredits,
        liveStockAdjustments,
      };
      return;
    }

    const liveLedgerEntries: Array<{
      col: ExtendedDateRangeCollection;
      dateField: string;
      prevArr: Array<{ id: string }>;
      nextArr: Array<{ id: string }>;
    }> = [
      { col: 'sales', dateField: 'saleDate', prevArr: prev.liveSales, nextArr: liveSales },
      {
        col: 'customerPayments',
        dateField: 'paymentDate',
        prevArr: prev.liveCustomerPayments,
        nextArr: liveCustomerPayments,
      },
      { col: 'saleItems', dateField: 'saleDate', prevArr: prev.liveSaleItems, nextArr: liveSaleItems },
      {
        col: 'salesReturns',
        dateField: 'returnDate',
        prevArr: prev.liveSalesReturns,
        nextArr: liveSalesReturns,
      },
      {
        col: 'customerCredits',
        dateField: 'creditDate',
        prevArr: prev.liveCustomerCredits,
        nextArr: liveCustomerCredits,
      },
      { col: 'purchases', dateField: 'purchaseDate', prevArr: prev.livePurchases, nextArr: livePurchases },
      { col: 'expenses', dateField: 'expenseDate', prevArr: prev.liveExpenses, nextArr: liveExpenses },
      {
        col: 'stockMovements',
        dateField: 'movementDate',
        prevArr: prev.liveStockMovements,
        nextArr: liveStockMovements,
      },
      {
        col: 'purchaseReturns',
        dateField: 'returnDate',
        prevArr: prev.livePurchaseReturns,
        nextArr: livePurchaseReturns,
      },
      {
        col: 'ownerWithdrawals',
        dateField: 'withdrawalDate',
        prevArr: prev.liveOwnerWithdrawals,
        nextArr: liveOwnerWithdrawals,
      },
      {
        col: 'supplierCredits',
        dateField: 'creditDate',
        prevArr: prev.liveSupplierCredits,
        nextArr: liveSupplierCredits,
      },
      {
        col: 'stockAdjustments',
        dateField: 'adjustmentDate',
        prevArr: prev.liveStockAdjustments,
        nextArr: liveStockAdjustments,
      },
    ];

    const changedCols: ExtendedDateRangeCollection[] = [];
    for (const entry of liveLedgerEntries) {
      if (entry.prevArr === entry.nextArr) continue;
      const diff = collectChangedRecordDates(entry.prevArr, entry.nextArr, entry.dateField);
      if (!diff.changed) continue;
      changedCols.push(entry.col);

      if (entry.col === 'stockAdjustments') {
        allStockAdjustmentsLoadedShopRef.current = '';
        invalidateStockAdjustmentsCache(shopId);
        continue;
      }

      if (diff.hasUnknownDate) {
        if (isSliceQueryableCollection(entry.col)) {
          invalidateRangeCache(shopId, entry.col);
        }
        loadedRangesRef.current = loadedRangesRef.current.filter(
          (r) => !(r.shopId === shopId && r.col === entry.col)
        );
        continue;
      }

      const hasHotWindowChange = diff.dates.some((d) => d >= hotWindowCutoffIso);
      const historicalDates = Array.from(
        new Set(diff.dates.filter((d) => d < hotWindowCutoffIso))
      );

      if (hasHotWindowChange) {
        if (isSliceQueryableCollection(entry.col)) {
          invalidateRangeCache(shopId, entry.col, { fromDate: hotWindowCutoffIso });
        }
        loadedRangesRef.current = loadedRangesRef.current.filter(
          (r) => !(r.shopId === shopId && r.col === entry.col && r.end >= hotWindowCutoffIso)
        );
      }

      if (historicalDates.length > 0) {
        invalidateScopedRanges(shopId, entry.col, historicalDates);
      }
    }

    prevLiveLedgerRef.current = {
      shopId,
      liveSales,
      liveCustomerPayments,
      liveSaleItems,
      liveSalesReturns,
      liveCustomerCredits,
      livePurchases,
      liveExpenses,
      liveStockMovements,
      livePurchaseReturns,
      liveOwnerWithdrawals,
      liveSupplierCredits,
      liveStockAdjustments,
    };

    if (changedCols.length === 0) return;

    const kpiAffected = changedCols.some(
      (c) => c !== 'stockMovements' && c !== 'supplierCredits' && c !== 'customerCredits'
    );
    if (kpiAffected) {
      kpiMutationVersionRef.current += 1;
      lifetimeKpisDirtyRef.current = true;
    }
  }, [
    sessionRole,
    shopId,
    liveListenersSettled,
    hotWindowCutoffIso,
    liveSales,
    liveCustomerPayments,
    liveSaleItems,
    liveSalesReturns,
    liveCustomerCredits,
    livePurchases,
    liveExpenses,
    liveStockMovements,
    livePurchaseReturns,
    liveOwnerWithdrawals,
    liveSupplierCredits,
    liveStockAdjustments,
    invalidateScopedRanges,
  ]);

  useEffect(() => {
    if (
      typeof window === 'undefined' ||
      !ENABLE_GROUP2_WINDOWING ||
      sessionRole !== 'owner' ||
      !shopId ||
      !liveListenersSettled ||
      lifetimeKPIs !== null ||
      lifetimeKPIsLoading
    ) {
      return;
    }
    const handleOnline = () => {
      void refreshLifetimeKPIs();
    };
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('online', handleOnline);
    };
  }, [
    sessionRole,
    shopId,
    liveListenersSettled,
    lifetimeKPIs,
    lifetimeKPIsLoading,
    refreshLifetimeKPIs,
  ]);

  const websiteOrders = useMemo<WebsiteOrder[]>(
    () =>
      rawWebsiteOrders.map((header) => {
        const hasSubItemsLoaded = Object.prototype.hasOwnProperty.call(
          websiteOrderItemsMap,
          header.id
        );
        const subItems = websiteOrderItemsMap[header.id];
        const legacyItems = Array.isArray(header.items) ? header.items : [];
        const items = subItems && subItems.length > 0 ? subItems : legacyItems;
        return {
          ...header,
          items,
          itemsLoaded: hasSubItemsLoaded || legacyItems.length > 0,
        };
      }),
    [rawWebsiteOrders, websiteOrderItemsMap]
  );

  // Persist permanent Owner catalog locally off critical checkout frame (2000ms debounce + requestIdleCallback)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    if (ownerCacheSaveTimerRef.current !== null) {
      window.clearTimeout(ownerCacheSaveTimerRef.current);
      ownerCacheSaveTimerRef.current = null;
    }
    const winWithIdle = window as unknown as {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    if (ownerCacheIdleRef.current !== null && typeof winWithIdle.cancelIdleCallback === 'function') {
      winWithIdle.cancelIdleCallback(ownerCacheIdleRef.current);
      ownerCacheIdleRef.current = null;
    }
    ownerCacheSaveTimerRef.current = window.setTimeout(() => {
      ownerCacheSaveTimerRef.current = null;
      const persist = () => {
        ownerCacheIdleRef.current = null;
        saveCachedOwnerCatalog(shopId, {
          categories,
          brands,
          products,
          ...(productTemplatesLoadedScopeRef.current === shopId ? { productTemplates } : {}),
        });
      };
      if (typeof winWithIdle.requestIdleCallback === 'function') {
        ownerCacheIdleRef.current = winWithIdle.requestIdleCallback(persist, { timeout: 1500 });
      } else {
        persist();
      }
    }, 2000);
    return () => {
      if (ownerCacheSaveTimerRef.current !== null) {
        window.clearTimeout(ownerCacheSaveTimerRef.current);
        ownerCacheSaveTimerRef.current = null;
      }
      if (
        ownerCacheIdleRef.current !== null &&
        typeof winWithIdle.cancelIdleCallback === 'function'
      ) {
        winWithIdle.cancelIdleCallback(ownerCacheIdleRef.current);
        ownerCacheIdleRef.current = null;
      }
    };
  }, [sessionRole, shopId, liveListenersSettled, categories, brands, products, productTemplates]);

  // Owner: consolidate legacy/overlapping categories, backfill preloaded brand library, and legacy product isActive
  // (productTemplates are lazy-loaded on demand; seeding stays in shopInitService / manual catalog audit sync)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    if (defaultCatsCheckedRef.current === shopId) return;
    const targetShopId = shopId;
    const requestGen = activeOwnerScopeRef.current.generation;
    const targetCategories = categories;
    const targetBrands = brands;
    const targetProducts = products;
    return scheduleIdleTask(() => {
      if (
        activeOwnerScopeRef.current.shopId !== targetShopId ||
        activeOwnerScopeRef.current.sessionRole !== 'owner' ||
        activeOwnerScopeRef.current.generation !== requestGen
      ) {
        return;
      }
      if (defaultCatsCheckedRef.current === targetShopId) return;
      defaultCatsCheckedRef.current = targetShopId;
      void ensureDefaultCategories(targetShopId, targetCategories, targetProducts)
        .then((syncedCats) => ensureDefaultBrands(targetShopId, targetBrands, syncedCats))
        .then(() => ensureProductsActiveStatus(targetShopId, targetProducts))
        .catch((err) => {
          console.warn('Category/brand/product backfill skipped:', err);
        });
    }, 3000);
  }, [sessionRole, shopId, liveListenersSettled, categories, brands, products]);

  // Owner: maintain write-through projection context cache (no live listeners on staffCatalog/storefrontCatalog)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    const allowedStaffUids = computeAllowedStaffUidsFromList(staffMembers);
    const hasUnloadedPendingOrders = websiteOrders.some(
      (o) => o.status === 'Pending Confirmation' && !o.itemsLoaded
    );
    setCachedCatalogProjectionContext(shopId, {
      allowedStaffUids,
      ...(hasUnloadedPendingOrders
        ? {}
        : { pendingReservedByProduct: computePendingReservationsFromOrders(websiteOrders) }),
    });

    const sig = [...allowedStaffUids].sort().join(',');
    const prev = prevSettledAllowedStaffSigRef.current;
    if (prev.shopId !== shopId) {
      prevSettledAllowedStaffSigRef.current = { shopId, sig };
      return;
    }
    if (prev.sig !== sig) {
      prevSettledAllowedStaffSigRef.current = { shopId, sig };
      if (products.length > 0) {
        void syncCatalogProjectionsForStaffChange(shopId, staffMembers, products).catch((err) => {
          console.error('Staff catalog write-through sync error:', err);
        });
      }
    }
  }, [sessionRole, shopId, liveListenersSettled, staffMembers, websiteOrders, products]);

  // Owner: probe storefront opt-in flag & flush any deferred catalog projection retries once per shop load
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    if (catalogRetryFlushedShopRef.current === shopId) return;
    catalogRetryFlushedShopRef.current = shopId;

    void probeStorefrontCatalogEnabled(shopId, products.length > 0)
      .then(() => flushPendingCatalogProjectionRetries(shopId))
      .catch((err) => {
        console.warn('Catalog projection retry flush skipped:', err);
      });
  }, [sessionRole, shopId, liveListenersSettled, products.length]);

  // Owner: keep public storefront/meta synchronized with shop settings
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled || !settings) return;
    const sig = `${shopId}:${settings.shopName || ''}:${settings.phone || ''}:${settings.address || ''}:${settings.currency || 'PKR'}`;
    if (storefrontMetaSigRef.current === sig) return;
    storefrontMetaSigRef.current = sig;

    void syncStorefrontMeta(shopId, settings).catch((err) => {
      console.error('Storefront meta sync error:', err);
    });
  }, [sessionRole, shopId, liveListenersSettled, settings]);

  // Owner: backfill username-only staffLookup documents (u_<username>) for any pre-existing staff
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled || staffMembers.length === 0) return;
    const sig = staffMembers
      .map((s) => `${s.id}:${s.usernameLower}:${s.loginVersion}:${s.isActive}`)
      .join('|');
    if (lookupBackfillSigRef.current === sig) return;
    const targetShopId = shopId;
    const requestGen = activeOwnerScopeRef.current.generation;
    const targetStaffMembers = staffMembers;
    return scheduleIdleTask(() => {
      if (
        activeOwnerScopeRef.current.shopId !== targetShopId ||
        activeOwnerScopeRef.current.sessionRole !== 'owner' ||
        activeOwnerScopeRef.current.generation !== requestGen
      ) {
        return;
      }
      if (lookupBackfillSigRef.current === sig) return;
      lookupBackfillSigRef.current = sig;
      void ensureUsernameStaffLookupIndexes(targetShopId, targetStaffMembers).catch((err) => {
        console.error('Staff username index sync error:', err);
      });
    }, 3000);
  }, [sessionRole, shopId, liveListenersSettled, staffMembers]);

  // Owner: automatically reconcile any new staffSales into the full P&L ledger and product stock
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    const pending = staffSales.filter((s) => !s.syncedToLedger && !reconcilingIdsRef.current.has(s.id));
    if (pending.length === 0) return;

    for (const ss of pending) {
      reconcilingIdsRef.current.add(ss.id);
      void reconcileStaffSaleToOwnerLedger(shopId, ss)
        .catch((err) => {
          console.error('Staff sale reconciliation failed:', err);
        })
        .finally(() => {
          reconcilingIdsRef.current.delete(ss.id);
        });
    }
  }, [sessionRole, shopId, liveListenersSettled, staffSales]);

  // Automatic daily backup snapshot metadata check (Owner only)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled || !settings || !settings.autoBackupEnabled) return;
    const todayIso = getKarachiDateIso();
    if (settings.lastBackupAt === todayIso) return;
    if (autoBackupAttemptedRef.current === `${shopId}_${todayIso}`) return;

    autoBackupAttemptedRef.current = `${shopId}_${todayIso}`;
    const totalRecords =
      products.length +
      sales.length +
      purchases.length +
      expenses.length +
      stockAdjustments.length;

    void recordBackupSnapshot(
      shopId,
      'automatic',
      totalRecords,
      `Automatic daily snapshot (${todayIso})`
    )
      .then(() => {
        if (
          activeOwnerScopeRef.current.shopId === shopId &&
          backupsLoadedScopeRef.current === shopId
        ) {
          backupsLoadedScopeRef.current = '';
          setBackupsLoaded(false);
        }
      })
      .catch((err) => {
        console.error('Automatic backup snapshot failed:', err);
      });
  }, [
    sessionRole,
    shopId,
    liveListenersSettled,
    settings,
    products.length,
    sales.length,
    purchases.length,
    expenses.length,
    stockAdjustments.length,
  ]);

  // Background precompute / catch-up shared backend co-occurrence cache from already-loaded completed sales (zero extra Firestore reads)
  useEffect(() => {
    if (!user || !shopId || !sessionRole || !liveListenersSettled) return;

    const completedSales: CooccurrenceSaleInput[] = [];
    let sig = '';
    let forceResetRebuild = false;

    let skipBecauseIncrementallyHandled = false;
    if (sessionRole === 'owner') {
      const productIdsBySaleId = new Map<string, string[]>();
      for (const item of liveSaleItems) {
        if (item.status === 'cancelled' || !item.saleId || !item.productId) continue;
        const arr = productIdsBySaleId.get(item.saleId);
        if (arr) {
          arr.push(item.productId);
        } else {
          productIdsBySaleId.set(item.saleId, [item.productId]);
        }
      }

      const orderedOwnerSales = [...liveSales].sort((a, b) => {
        const dateCmp = (a.saleDate || '').localeCompare(b.saleDate || '');
        if (dateCmp !== 0) return dateCmp;
        const aSec = (a.createdAt as { seconds?: number } | undefined)?.seconds ?? 0;
        const bSec = (b.createdAt as { seconds?: number } | undefined)?.seconds ?? 0;
        if (aSec !== bSec) return aSec - bSec;
        const timeCmp = (a.saleDateTime || '').localeCompare(b.saleDateTime || '');
        if (timeCmp !== 0) return timeCmp;
        return (a.id || '').localeCompare(b.id || '');
      });

      const nextCompletedMap = new Map<string, string>();
      let cancelledCount = 0;
      let rollingHash = 2166136261;

      for (const sale of orderedOwnerSales) {
        if (!sale.id) continue;
        if (sale.status === 'cancelled') {
          cancelledCount += 1;
          continue;
        }
        const pids = productIdsBySaleId.get(sale.id);
        if (pids && pids.length > 0) {
          completedSales.push({
            saleId: sale.id,
            status: sale.status,
            productIds: pids,
          });
          const itemFingerprint = pids.slice().sort().join(',');
          nextCompletedMap.set(sale.id, itemFingerprint);
          const entryStr = `${sale.id}=${itemFingerprint}`;
          for (let i = 0; i < entryStr.length; i += 1) {
            rollingHash ^= entryStr.charCodeAt(i);
            rollingHash = Math.imul(rollingHash, 16777619);
          }
        }
      }

      const orderedStaffSales = [...staffSales].sort((a, b) => {
        const dateCmp = (a.saleDate || '').localeCompare(b.saleDate || '');
        if (dateCmp !== 0) return dateCmp;
        const timeCmp = (a.saleDateTime || '').localeCompare(b.saleDateTime || '');
        if (timeCmp !== 0) return timeCmp;
        return (a.id || '').localeCompare(b.id || '');
      });

      for (const ss of orderedStaffSales) {
        if (ss.status === 'cancelled' || !ss.id || ss.syncedToLedger) continue;
        const staffPids = (ss.items || []).map((i) => i.productId).filter(Boolean);
        completedSales.push({
          saleId: ss.id,
          status: ss.status,
          productIds: staffPids,
        });
      }

      const newlyAddedIds: string[] = [];
      if (prevCompletedSaleMapRef.current.shopId === shopId) {
        for (const [prevSaleId, prevFingerprint] of prevCompletedSaleMapRef.current.map.entries()) {
          const nextFingerprint = nextCompletedMap.get(prevSaleId);
          if (nextFingerprint !== prevFingerprint) {
            forceResetRebuild = true;
            break;
          }
        }
        if (!forceResetRebuild) {
          for (const nextId of nextCompletedMap.keys()) {
            if (!prevCompletedSaleMapRef.current.map.has(nextId)) {
              newlyAddedIds.push(nextId);
            }
          }
          if (
            newlyAddedIds.length > 0 &&
            prevCompletedSaleMapRef.current.staffSalesLen === staffSales.length &&
            newlyAddedIds.every((id) => isSaleHandledIncrementally(shopId, id))
          ) {
            skipBecauseIncrementallyHandled = true;
          }
        }
      }
      prevCompletedSaleMapRef.current = {
        shopId,
        staffSalesLen: staffSales.length,
        map: nextCompletedMap,
      };

      sig = `owner:${shopId}:${completedSales.length}:${cancelledCount}:${rollingHash >>> 0}:${staffSales.length}`;
    } else {
      sig = `staff:${shopId}:${staffSales.length}`;
    }

    if (cooccurrenceBackfillSigRef.current === sig && !forceResetRebuild) return;
    cooccurrenceBackfillSigRef.current = sig;

    if (skipBecauseIncrementallyHandled) {
      return;
    }

    const timer = window.setTimeout(() => {
      void syncCooccurrenceWithBackend({
        shopId,
        isOwner: sessionRole === 'owner',
        getIdToken: () => user.getIdToken(),
        completedSales,
        forceResetRebuild,
      });
      void syncFeedbackWithBackend({
        shopId,
        getIdToken: () => user.getIdToken(),
      });
    }, 80);

    return () => {
      window.clearTimeout(timer);
    };
  }, [user, sessionRole, shopId, liveListenersSettled, liveSales, liveSaleItems, staffSales]);

  // Background incremental semantic & cross-category index builder (skips stock-only updates)
  useEffect(() => {
    if (!shopId || !sessionRole || !liveListenersSettled) return;
    const targetShopId = shopId;
    const targetRole = sessionRole;
    const requestGen = activeOwnerScopeRef.current.generation;
    const scheduleIntelTrigger = (
      items: SearchableProductsReconcileState['items'] | SearchableStaffReconcileState['items']
    ) => {
      pendingIntelBuildRef.current = { shopId: targetShopId, role: targetRole, items };
      return scheduleIdleTask(() => {
        if (
          activeOwnerScopeRef.current.shopId !== targetShopId ||
          activeOwnerScopeRef.current.sessionRole !== targetRole ||
          activeOwnerScopeRef.current.generation !== requestGen
        ) {
          return;
        }
        const pending = pendingIntelBuildRef.current;
        if (pending?.shopId === targetShopId && pending.role === targetRole) {
          pendingIntelBuildRef.current = null;
          scheduleCatalogIntelligenceBuild(targetShopId, pending.items);
        }
      }, 3000);
    };

    if (sessionRole === 'owner') {
      if (products.length === 0) return;
      const prev = catalogIntelPrevRef.current;
      const sameMetadata =
        prev.shopId === shopId &&
        prev.categories === categories &&
        prev.productTemplates === productTemplates &&
        prev.productsById.size === products.length &&
        products.every((p) => isProductSameForIntelligence(prev.productsById.get(p.id), p));
      if (sameMetadata) {
        const pending = pendingIntelBuildRef.current;
        if (pending?.shopId === targetShopId && pending.role === targetRole) {
          return scheduleIntelTrigger(pending.items);
        }
        return;
      }

      const nextProductsById = new Map<string, Product>();
      for (const p of products) nextProductsById.set(p.id, p);
      catalogIntelPrevRef.current = {
        shopId,
        categories,
        productTemplates,
        productsById: nextProductsById,
      };

      const nextProductsState = reconcileSearchableProducts(
        products,
        { categories, productTemplates },
        intelOwnerReconcileRef.current?.shopId === shopId
          ? intelOwnerReconcileRef.current.state
          : null,
        { includeInactive: true }
      );
      intelOwnerReconcileRef.current = { shopId, state: nextProductsState };
      return scheduleIntelTrigger(nextProductsState.items);
    }
    if (staffCatalog.length === 0) return;
    const prevStaff = staffCatalogIntelPrevRef.current;
    const sameStaffMetadata =
      prevStaff.shopId === shopId &&
      prevStaff.itemsById.size === staffCatalog.length &&
      staffCatalog.every((item) =>
        isStaffCatalogSameForIntelligence(prevStaff.itemsById.get(item.productId), item)
      );
    if (sameStaffMetadata) {
      const pending = pendingIntelBuildRef.current;
      if (pending?.shopId === targetShopId && pending.role === targetRole) {
        return scheduleIntelTrigger(pending.items);
      }
      return;
    }

    const nextStaffById = new Map<string, StaffCatalogItem>();
    for (const item of staffCatalog) nextStaffById.set(item.productId, item);
    staffCatalogIntelPrevRef.current = { shopId, itemsById: nextStaffById };

    const nextStaffState = reconcileSearchableStaffCatalog(
      staffCatalog,
      intelStaffReconcileRef.current?.shopId === shopId
        ? intelStaffReconcileRef.current.state
        : null,
      { includeInactive: false }
    );
    intelStaffReconcileRef.current = { shopId, state: nextStaffState };
    return scheduleIntelTrigger(nextStaffState.items);
  }, [shopId, sessionRole, liveListenersSettled, products, categories, productTemplates, staffCatalog]);

  // Background non-blocking low-inventory Discord monitor (Owner only, zero extra Firestore reads)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    scheduleLowInventoryEvaluation(shopId, products, suppliers);
  }, [sessionRole, shopId, liveListenersSettled, products, suppliers]);

  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId) return;
    return () => {
      flushPendingLowInventoryNotifications(shopId);
    };
  }, [sessionRole, shopId]);

  // Independent per-collection memoization preserves referential identity across pages
  // (e.g. recording a sale updates `sales`/`products` without re-sorting categories/brands/templates)
  const sortedCategories = useMemo(
    () => [...categories].sort((a, b) => a.name.localeCompare(b.name)),
    [categories]
  );
  const sortedBrands = useMemo(
    () => [...brands].sort((a, b) => a.name.localeCompare(b.name)),
    [brands]
  );
  const sortedSuppliers = useMemo(
    () => [...suppliers].sort((a, b) => a.name.localeCompare(b.name)),
    [suppliers]
  );
  const sortedCustomers = useMemo(
    () => [...customers].sort((a, b) => a.name.localeCompare(b.name)),
    [customers]
  );
  const sortedCustomerPayments = useMemo(
    () =>
      [...customerPayments].sort(
        (a, b) =>
          b.paymentDate.localeCompare(a.paymentDate) ||
          timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)
      ),
    [customerPayments]
  );
  const sortedProducts = useMemo(
    () => [...products].sort((a, b) => a.name.localeCompare(b.name)),
    [products]
  );
  const sortedProductTemplates = useMemo(
    () => [...productTemplates].sort((a, b) => a.name.localeCompare(b.name)),
    [productTemplates]
  );
  const sortedSales = useMemo(
    () =>
      [...sales].sort((a, b) => {
        const dateCmp = b.saleDate.localeCompare(a.saleDate);
        if (dateCmp !== 0) return dateCmp;
        return (b.saleDateTime || '').localeCompare(a.saleDateTime || '');
      }),
    [sales]
  );
  const sortedPurchases = useMemo(
    () => [...purchases].sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate)),
    [purchases]
  );
  const sortedSalesReturns = useMemo(
    () =>
      [...salesReturns].sort(
        (a, b) =>
          b.returnDate.localeCompare(a.returnDate) ||
          timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)
      ),
    [salesReturns]
  );
  const sortedCustomerCredits = useMemo(
    () =>
      [...customerCredits].sort(
        (a, b) =>
          b.creditDate.localeCompare(a.creditDate) ||
          timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)
      ),
    [customerCredits]
  );
  const sortedPurchaseReturns = useMemo(
    () =>
      [...purchaseReturns].sort(
        (a, b) =>
          b.returnDate.localeCompare(a.returnDate) ||
          timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)
      ),
    [purchaseReturns]
  );
  const sortedSupplierCredits = useMemo(
    () =>
      [...supplierCredits].sort(
        (a, b) =>
          b.creditDate.localeCompare(a.creditDate) ||
          timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)
      ),
    [supplierCredits]
  );
  const sortedOwnerWithdrawals = useMemo(
    () =>
      [...ownerWithdrawals].sort(
        (a, b) =>
          b.withdrawalDate.localeCompare(a.withdrawalDate) ||
          timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)
      ),
    [ownerWithdrawals]
  );
  const sortedExpenseCategories = useMemo(
    () => [...expenseCategories].sort((a, b) => a.name.localeCompare(b.name)),
    [expenseCategories]
  );
  const sortedExpenses = useMemo(
    () => [...expenses].sort((a, b) => b.expenseDate.localeCompare(a.expenseDate)),
    [expenses]
  );
  const sortedStockMovements = useMemo(
    () => [...stockMovements].sort((a, b) => b.movementDate.localeCompare(a.movementDate)),
    [stockMovements]
  );
  const sortedStockAdjustments = useMemo(
    () => [...stockAdjustments].sort((a, b) => b.adjustmentDate.localeCompare(a.adjustmentDate)),
    [stockAdjustments]
  );
  const sortedInventoryBatches = useMemo(
    () => [...inventoryBatches].sort((a, b) => a.purchaseDate.localeCompare(b.purchaseDate)),
    [inventoryBatches]
  );
  const sortedAuditLogs = useMemo(
    () => [...auditLogs].sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)),
    [auditLogs]
  );
  const sortedBackups = useMemo(
    () => [...backups].sort((a, b) => timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt)),
    [backups]
  );
  const sortedStaffMembers = useMemo(
    () => [...staffMembers].sort((a, b) => a.name.localeCompare(b.name)),
    [staffMembers]
  );
  const sortedAdminMembers = useMemo(
    () => [...adminMembers].sort((a, b) => a.name.localeCompare(b.name)),
    [adminMembers]
  );
  const sortedStaffCatalog = useMemo(
    () => [...staffCatalog].sort((a, b) => a.name.localeCompare(b.name)),
    [staffCatalog]
  );
  const sortedStaffSales = useMemo(
    () =>
      [...staffSales].sort((a, b) => {
        const dateCmp = b.saleDate.localeCompare(a.saleDate);
        if (dateCmp !== 0) return dateCmp;
        return (b.saleDateTime || '').localeCompare(a.saleDateTime || '');
      }),
    [staffSales]
  );
  const sortedStorefrontCatalog = useMemo(
    () => [...storefrontCatalog].sort((a, b) => a.name.localeCompare(b.name)),
    [storefrontCatalog]
  );
  const sortedWebsiteOrders = useMemo(
    () =>
      [...websiteOrders].sort((a, b) => {
        const timeDiff = timestampToMillis(b.createdAt) - timestampToMillis(a.createdAt);
        if (timeDiff !== 0) return timeDiff;
        return (b.orderNumber || '').localeCompare(a.orderNumber || '');
      }),
    [websiteOrders]
  );

  const value = useMemo<ShopDataContextValue>(
    () => ({
      settings,
      categories: sortedCategories,
      brands: sortedBrands,
      suppliers: sortedSuppliers,
      customers: sortedCustomers,
      customerPayments: sortedCustomerPayments,
      products: sortedProducts,
      productTemplates: sortedProductTemplates,
      sales: sortedSales,
      saleItems,
      salesReturns: sortedSalesReturns,
      customerCredits: sortedCustomerCredits,
      purchases: sortedPurchases,
      purchaseItems,
      purchaseReturns: sortedPurchaseReturns,
      supplierCredits: sortedSupplierCredits,
      ownerWithdrawals: sortedOwnerWithdrawals,
      expenseCategories: sortedExpenseCategories,
      expenses: sortedExpenses,
      stockMovements: sortedStockMovements,
      stockAdjustments: sortedStockAdjustments,
      inventoryBatches: sortedInventoryBatches,
      auditLogs: sortedAuditLogs,
      backups: sortedBackups,
      staffMembers: sortedStaffMembers,
      adminMembers: sortedAdminMembers,
      staffCatalog: sortedStaffCatalog,
      staffSales: sortedStaffSales,
      storefrontCatalog: sortedStorefrontCatalog,
      websiteOrders: sortedWebsiteOrders,
      loadWebsiteOrderItems,
      loading,
      hotWindowCutoffIso,
      lifetimeKPIs,
      lifetimeKPIsLoading,
      refreshLifetimeKPIs,
      refreshLifetimeKPIsIfStale,
      ensureDateRangeLoaded,
      ensureAllStockAdjustmentsLoaded,
      rangeLoading: rangeLoadingCount > 0,
      completenessStatus,
      loadOlderSales,
      hasOlderSales,
      loadingOlderSales,
      loadOlderCustomerPayments,
      hasOlderCustomerPayments,
      loadingOlderCustomerPayments,
      loadOlderSalesReturns,
      hasOlderSalesReturns,
      loadingOlderSalesReturns,
      loadOlderCustomerCredits,
      hasOlderCustomerCredits,
      loadingOlderCustomerCredits,
      loadOlderPurchases,
      hasOlderPurchases,
      loadingOlderPurchases,
      loadOlderPurchaseReturns,
      hasOlderPurchaseReturns,
      loadingOlderPurchaseReturns,
      loadOlderSupplierCredits,
      hasOlderSupplierCredits,
      loadingOlderSupplierCredits,
      loadOlderOwnerWithdrawals,
      hasOlderOwnerWithdrawals,
      loadingOlderOwnerWithdrawals,
      loadOlderExpenses,
      hasOlderExpenses,
      loadingOlderExpenses,
      loadOlderStockMovements,
      hasOlderStockMovements,
      loadingOlderStockMovements,
      syncHistoricalSaleRecord,
      syncHistoricalPurchaseRecord,
      syncHistoricalExpenseRecord,
      auditLogsHasMore,
      auditLogsLastDoc,
      auditLogsLoading,
      auditLogsLoaded,
      auditLogsError,
      ensureAuditLogsLoaded,
      backupsHasMore,
      backupsLastDoc,
      backupsLoading,
      backupsLoaded,
      backupsError,
      ensureBackupsLoaded,
      expenseCategoriesLoading,
      expenseCategoriesLoaded,
      expenseCategoriesError,
      ensureExpenseCategoriesLoaded,
      productTemplatesLoading,
      productTemplatesLoaded,
      productTemplatesError,
      ensureProductTemplatesLoaded,
      stockAdjustmentsHasMore,
      stockAdjustmentsLastDoc,
      staffSalesHasMore,
      staffSalesLastDoc,
    }),
    [
      settings,
      sortedCategories,
      sortedBrands,
      sortedSuppliers,
      sortedCustomers,
      sortedCustomerPayments,
      sortedProducts,
      sortedProductTemplates,
      sortedSales,
      saleItems,
      sortedSalesReturns,
      sortedCustomerCredits,
      sortedPurchases,
      purchaseItems,
      sortedPurchaseReturns,
      sortedSupplierCredits,
      sortedOwnerWithdrawals,
      sortedExpenseCategories,
      sortedExpenses,
      sortedStockMovements,
      sortedStockAdjustments,
      sortedInventoryBatches,
      sortedAuditLogs,
      sortedBackups,
      sortedStaffMembers,
      sortedAdminMembers,
      sortedStaffCatalog,
      sortedStaffSales,
      sortedStorefrontCatalog,
      sortedWebsiteOrders,
      loadWebsiteOrderItems,
      loading,
      hotWindowCutoffIso,
      lifetimeKPIs,
      lifetimeKPIsLoading,
      refreshLifetimeKPIs,
      refreshLifetimeKPIsIfStale,
      ensureDateRangeLoaded,
      ensureAllStockAdjustmentsLoaded,
      rangeLoadingCount,
      completenessStatus,
      loadOlderSales,
      hasOlderSales,
      loadingOlderSales,
      loadOlderCustomerPayments,
      hasOlderCustomerPayments,
      loadingOlderCustomerPayments,
      loadOlderSalesReturns,
      hasOlderSalesReturns,
      loadingOlderSalesReturns,
      loadOlderCustomerCredits,
      hasOlderCustomerCredits,
      loadingOlderCustomerCredits,
      loadOlderPurchases,
      hasOlderPurchases,
      loadingOlderPurchases,
      loadOlderPurchaseReturns,
      hasOlderPurchaseReturns,
      loadingOlderPurchaseReturns,
      loadOlderSupplierCredits,
      hasOlderSupplierCredits,
      loadingOlderSupplierCredits,
      loadOlderOwnerWithdrawals,
      hasOlderOwnerWithdrawals,
      loadingOlderOwnerWithdrawals,
      loadOlderExpenses,
      hasOlderExpenses,
      loadingOlderExpenses,
      loadOlderStockMovements,
      hasOlderStockMovements,
      loadingOlderStockMovements,
      syncHistoricalSaleRecord,
      syncHistoricalPurchaseRecord,
      syncHistoricalExpenseRecord,
      auditLogsHasMore,
      auditLogsLastDoc,
      auditLogsLoading,
      auditLogsLoaded,
      auditLogsError,
      ensureAuditLogsLoaded,
      backupsHasMore,
      backupsLastDoc,
      backupsLoading,
      backupsLoaded,
      backupsError,
      ensureBackupsLoaded,
      expenseCategoriesLoading,
      expenseCategoriesLoaded,
      expenseCategoriesError,
      ensureExpenseCategoriesLoaded,
      productTemplatesLoading,
      productTemplatesLoaded,
      productTemplatesError,
      ensureProductTemplatesLoaded,
      stockAdjustmentsHasMore,
      stockAdjustmentsLastDoc,
      staffSalesHasMore,
      staffSalesLastDoc,
    ]
  );

  return <ShopDataContext.Provider value={value}>{children}</ShopDataContext.Provider>;
}

export function useShopData() {
  const ctx = useContext(ShopDataContext);
  if (!ctx) throw new Error('useShopData must be used inside ShopDataProvider');
  return ctx;
}
