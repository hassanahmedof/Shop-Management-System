import {
  collection,
  doc,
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
  ensureDefaultProductTemplates,
} from '../services/catalogBackfillService';
import {
  ensureUsernameStaffLookupIndexes,
  getCatalogAllowedUids,
  reconcileStaffSaleToOwnerLedger,
  syncStaffCatalogDocuments,
} from '../services/staffService';
import { scheduleCatalogIntelligenceBuild } from '../services/catalogIntelligenceService';
import {
  mapProductsToSearchable,
  mapStaffCatalogToSearchable,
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
  STAFF_SALES_LIVE_LIMIT,
  STOCK_ADJUSTMENTS_LIVE_LIMIT,
} from '../services/historyPaginationService';
import type {
  AdminMember,
  AuditLog,
  BackupRecord,
  Brand,
  Category,
  Expense,
  ExpenseCategory,
  InventoryBatch,
  Product,
  ProductTemplate,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  ShopSettings,
  StaffCatalogItem,
  StaffMember,
  StaffSale,
  StockAdjustment,
  StockMovement,
  StorefrontCatalogItem,
  Supplier,
  WebsiteOrder,
  WebsiteOrderHeader,
  WebsiteOrderItem,
} from '../types/shop';
import {
  computePendingWebsiteReservedByProduct,
  syncStorefrontCatalogDocuments,
  syncStorefrontMeta,
} from '../services/websiteOrderService';
import { getKarachiDateIso, roundMoney } from '../utils/formatters';
import {
  getEffectiveBaseUnit,
  roundStockQty,
  sortCategoriesForDisplay,
  toStaffPackagingUnits,
  toStorefrontPackagingUnits,
} from '../utils/packaging';
import { useAuth } from './AuthContext';

interface ShopDataContextValue {
  settings: ShopSettings | null;
  categories: Category[];
  brands: Brand[];
  suppliers: Supplier[];
  products: Product[];
  productTemplates: ProductTemplate[];
  sales: Sale[];
  saleItems: SaleItem[];
  purchases: Purchase[];
  purchaseItems: PurchaseItem[];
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
  loading: boolean;
  auditLogsHasMore?: boolean;
  auditLogsLastDoc?: QueryDocumentSnapshot | null;
  backupsHasMore?: boolean;
  backupsLastDoc?: QueryDocumentSnapshot | null;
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

export function ShopDataProvider({ children }: { children: ReactNode }) {
  const { user, sessionRole, shopId, staffProfile, initializingShop, shopReady } = useAuth();
  const [settings, setSettings] = useState<ShopSettings | null>(null);
  const [categories, setCategories] = useState<Category[]>([]);
  const [brands, setBrands] = useState<Brand[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [productTemplates, setProductTemplates] = useState<ProductTemplate[]>([]);
  const [sales, setSales] = useState<Sale[]>([]);
  const [saleItems, setSaleItems] = useState<SaleItem[]>([]);
  const [purchases, setPurchases] = useState<Purchase[]>([]);
  const [purchaseItems, setPurchaseItems] = useState<PurchaseItem[]>([]);
  const [expenseCategories, setExpenseCategories] = useState<ExpenseCategory[]>([]);
  const [expenses, setExpenses] = useState<Expense[]>([]);
  const [stockMovements, setStockMovements] = useState<StockMovement[]>([]);
  const [stockAdjustments, setStockAdjustments] = useState<StockAdjustment[]>([]);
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
  const [backupsHasMore, setBackupsHasMore] = useState(false);
  const [backupsLastDoc, setBackupsLastDoc] = useState<QueryDocumentSnapshot | null>(null);
  const [stockAdjustmentsHasMore, setStockAdjustmentsHasMore] = useState(false);
  const [stockAdjustmentsLastDoc, setStockAdjustmentsLastDoc] =
    useState<QueryDocumentSnapshot | null>(null);
  const [staffSalesHasMore, setStaffSalesHasMore] = useState(false);
  const [staffSalesLastDoc, setStaffSalesLastDoc] = useState<QueryDocumentSnapshot | null>(null);
  const [loading, setLoading] = useState(true);
  const [liveListenersSettled, setLiveListenersSettled] = useState(false);

  const websiteOrderItemUnsubsRef = useRef<{
    scopeKey: string;
    unsubs: Map<string, () => void>;
  }>({
    scopeKey: '',
    unsubs: new Map(),
  });

function haveSameRawPackaging(
  a?: Product['packagingUnits'],
  b?: Product['packagingUnits']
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
      Boolean(u.allowPurchase) !== Boolean(v.allowPurchase) ||
      u.salePrice !== v.salePrice ||
      u.wholesalePrice !== v.wholesalePrice ||
      u.purchasePrice !== v.purchasePrice ||
      Boolean(u.isDefaultSale) !== Boolean(v.isDefaultSale)
    ) {
      return false;
    }
  }
  return true;
}

function isProductSameForStaffSync(a: Product | undefined, b: Product): boolean {
  if (!a) return false;
  return (
    a.name === b.name &&
    a.categoryName === b.categoryName &&
    a.brandName === b.brandName &&
    a.salePrice === b.salePrice &&
    (a.wholesalePrice ?? 0) === (b.wholesalePrice ?? 0) &&
    a.currentStock === b.currentStock &&
    (a.baseUnit || a.unit) === (b.baseUnit || b.unit) &&
    (a.originType || '') === (b.originType || '') &&
    (a.bottleSize || '') === (b.bottleSize || '') &&
    (a.storageLocation || '') === (b.storageLocation || '') &&
    Boolean(a.isReturnable) === Boolean(b.isReturnable) &&
    (a.returnableUnitName || '') === (b.returnableUnitName || '') &&
    (a.depositPerReturnable ?? 0) === (b.depositPerReturnable ?? 0) &&
    Boolean(a.isActive) === Boolean(b.isActive) &&
    haveSameRawPackaging(a.packagingUnits, b.packagingUnits)
  );
}

function isProductSameForStorefrontSync(a: Product | undefined, b: Product): boolean {
  if (!a) return false;
  return (
    a.name === b.name &&
    a.categoryName === b.categoryName &&
    a.brandName === b.brandName &&
    a.salePrice === b.salePrice &&
    a.currentStock === b.currentStock &&
    (a.baseUnit || a.unit) === (b.baseUnit || b.unit) &&
    (a.image || '') === (b.image || '') &&
    Boolean(a.isActive) === Boolean(b.isActive) &&
    haveSameRawPackaging(a.packagingUnits, b.packagingUnits)
  );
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

function clipField(val: string | undefined | null, maxLen: number): string {
  return (val || '').trim().slice(0, maxLen);
}

function isStaffCatalogEntryInSync(
  p: Product,
  cur: StaffCatalogItem | undefined,
  allowedStaffUidsKey: string
): boolean {
  if (!cur) return false;
  const curAllowedKey = [...(cur.allowedStaffUids || [])].sort().join(',');
  if (curAllowedKey !== allowedStaffUidsKey) return false;
  const baseUnit = clipField(getEffectiveBaseUnit(p), 40);
  if (
    cur.name !== clipField(p.name, 180) ||
    cur.categoryName !== clipField(p.categoryName, 100) ||
    cur.brandName !== clipField(p.brandName, 100) ||
    cur.salePrice !== Math.max(0, roundMoney(p.salePrice)) ||
    (cur.wholesalePrice ?? 0) !== Math.max(0, roundMoney(p.wholesalePrice || 0)) ||
    cur.currentStock !== Math.max(0, roundStockQty(p.currentStock)) ||
    cur.unit !== baseUnit ||
    (cur.baseUnit || cur.unit) !== baseUnit ||
    (cur.originType || '') !== (p.originType || '') ||
    (cur.bottleSize || '') !== clipField(p.bottleSize, 40) ||
    (cur.storageLocation || '') !== clipField(p.storageLocation, 80) ||
    Boolean(cur.isReturnable) !== Boolean(p.isReturnable) ||
    (cur.returnableUnitName || '') !== clipField(p.returnableUnitName, 40) ||
    (cur.depositPerReturnable ?? 0) !== Math.max(0, roundMoney(p.depositPerReturnable || 0)) ||
    cur.isActive !== (p.isActive !== false)
  ) {
    return false;
  }
  const nextPkgs = toStaffPackagingUnits(p.packagingUnits, baseUnit);
  const curPkgs = Array.isArray(cur.packagingUnits) ? cur.packagingUnits : [];
  if (curPkgs.length !== nextPkgs.length) return false;
  for (let i = 0; i < nextPkgs.length; i += 1) {
    const a = curPkgs[i];
    const b = nextPkgs[i];
    if (
      !a ||
      a.unitName !== b.unitName ||
      a.conversionQty !== b.conversionQty ||
      (a.containsQty ?? 0) !== (b.containsQty ?? 0) ||
      (a.parentUnitName || '') !== (b.parentUnitName || '') ||
      Boolean(a.allowSale) !== Boolean(b.allowSale) ||
      a.salePrice !== b.salePrice ||
      (a.wholesalePrice ?? 0) !== (b.wholesalePrice ?? 0) ||
      Boolean(a.isDefaultSale) !== Boolean(b.isDefaultSale)
    ) {
      return false;
    }
  }
  return true;
}

function isStorefrontCatalogEntryInSync(
  shopId: string,
  p: Product,
  cur: StorefrontCatalogItem | undefined,
  pendingReservedQty: number
): boolean {
  if (!cur) return false;
  const baseUnit = clipField(getEffectiveBaseUnit(p), 40) || 'Piece';
  const availStock = Math.max(0, roundStockQty((p.currentStock || 0) - pendingReservedQty));
  if (
    cur.ownerUid !== shopId ||
    cur.productId !== p.id ||
    cur.name !== (clipField(p.name, 180) || 'Product') ||
    (cur.category || '') !== clipField(p.categoryName, 100) ||
    (cur.brand || '') !== clipField(p.brandName, 100) ||
    cur.salePrice !== Math.max(0, roundMoney(p.salePrice)) ||
    cur.currentStock !== availStock ||
    cur.unit !== baseUnit ||
    (cur.baseUnit || cur.unit) !== baseUnit ||
    (cur.image || '') !== clipField(p.image, 500) ||
    Boolean(cur.isActive) !== Boolean(p.isActive)
  ) {
    return false;
  }
  const nextPkgs = toStorefrontPackagingUnits(p.packagingUnits, baseUnit);
  const curPkgs = Array.isArray(cur.packagingUnits) ? cur.packagingUnits : [];
  if (curPkgs.length !== nextPkgs.length) return false;
  for (let i = 0; i < nextPkgs.length; i += 1) {
    const a = curPkgs[i];
    const b = nextPkgs[i];
    if (
      !a ||
      a.unitName !== b.unitName ||
      a.conversionQty !== b.conversionQty ||
      (a.containsQty ?? 0) !== (b.containsQty ?? 0) ||
      (a.parentUnitName || '') !== (b.parentUnitName || '') ||
      Boolean(a.allowSale) !== Boolean(b.allowSale) ||
      a.salePrice !== b.salePrice ||
      Boolean(a.isDefaultSale) !== Boolean(b.isDefaultSale)
    ) {
      return false;
    }
  }
  return true;
}

  const autoBackupAttemptedRef = useRef<string>('');
  const defaultCatsCheckedRef = useRef<string>('');
  const prevStaffSyncStateRef = useRef<{
    shopId: string;
    productsById: Map<string, Product>;
    staffMembers: StaffMember[] | null;
    staffCatalog: StaffCatalogItem[] | null;
  }>({
    shopId: '',
    productsById: new Map(),
    staffMembers: null,
    staffCatalog: null,
  });
  const staffSyncTimerRef = useRef<number | null>(null);
  const storefrontMetaSigRef = useRef<string>('');
  const prevStorefrontSyncStateRef = useRef<{
    shopId: string;
    productsById: Map<string, Product>;
    websiteOrders: WebsiteOrder[] | null;
    storefrontCatalog: StorefrontCatalogItem[] | null;
  }>({
    shopId: '',
    productsById: new Map(),
    websiteOrders: null,
    storefrontCatalog: null,
  });
  const storefrontSyncTimerRef = useRef<number | null>(null);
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
  const ownerCacheSaveTimerRef = useRef<number | null>(null);
  const ownerCacheIdleRef = useRef<number | null>(null);
  const cachedOwnerCatalogRef = useRef<{
    shopId: string;
    hasCategories: boolean;
    hasBrands: boolean;
    hasProducts: boolean;
    hasTemplates: boolean;
  } | null>(null);

  useEffect(() => {
    if (!user || !shopId || !sessionRole || initializingShop || !shopReady) {
      setLoading(true);
      setLiveListenersSettled(false);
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
      setSettings(null);
      setCategories([]);
      setBrands([]);
      setSuppliers([]);
      setProducts([]);
      setProductTemplates([]);
      setSales([]);
      setSaleItems([]);
      setPurchases([]);
      setPurchaseItems([]);
      setExpenseCategories([]);
      setExpenses([]);
      setStockMovements([]);
      setStockAdjustments([]);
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
          where('allowedStaffUids', 'array-contains', user.uid)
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
    const totalListeners = 23;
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
      listenList<Product>('products', setProducts, {
        protectEmptyOfflineCache: Boolean(cachedOwnerCatalogRef.current?.hasProducts),
      }),
      listenList<ProductTemplate>('productTemplates', setProductTemplates, {
        protectEmptyOfflineCache: Boolean(cachedOwnerCatalogRef.current?.hasTemplates),
      }),
      listenList<Sale>('sales', setSales, { transitionOnUpdates: true }),
      listenList<SaleItem>('saleItems', setSaleItems, { transitionOnUpdates: true }),
      listenList<Purchase>('purchases', setPurchases),
      listenList<PurchaseItem>('purchaseItems', setPurchaseItems),
      listenList<ExpenseCategory>('expenseCategories', setExpenseCategories),
      listenList<Expense>('expenses', setExpenses),
      listenList<StockMovement>('stockMovements', setStockMovements, { transitionOnUpdates: true }),
      listenList<StockAdjustment>('stockAdjustments', setStockAdjustments, {
        transitionOnUpdates: true,
        extraConstraints: [orderBy('createdAt', 'desc'), limit(STOCK_ADJUSTMENTS_LIVE_LIMIT)],
        pageLimit: STOCK_ADJUSTMENTS_LIVE_LIMIT,
        onPageMeta: (hasMore, lastDoc) => {
          setStockAdjustmentsHasMore(hasMore);
          setStockAdjustmentsLastDoc(lastDoc);
        },
      }),
      listenList<InventoryBatch>('inventoryBatches', setInventoryBatches, {
        transitionOnUpdates: true,
        extraConstraints: [where('status', '==', 'active')],
      }),
      listenList<AuditLog>('auditLogs', setAuditLogs, {
        transitionOnUpdates: true,
        extraConstraints: [orderBy('createdAt', 'desc'), limit(AUDIT_LOGS_LIVE_LIMIT)],
        pageLimit: AUDIT_LOGS_LIVE_LIMIT,
        onPageMeta: (hasMore, lastDoc) => {
          setAuditLogsHasMore(hasMore);
          setAuditLogsLastDoc(lastDoc);
        },
      }),
      listenList<BackupRecord>('backups', setBackups, {
        extraConstraints: [orderBy('createdAt', 'desc'), limit(BACKUPS_LIVE_LIMIT)],
        pageLimit: BACKUPS_LIVE_LIMIT,
        onPageMeta: (hasMore, lastDoc) => {
          setBackupsHasMore(hasMore);
          setBackupsLastDoc(lastDoc);
        },
      }),
      listenList<StaffMember>('staff', setStaffMembers),
      listenList<AdminMember>('adminMembers', setAdminMembers),
      listenList<StaffCatalogItem>('staffCatalog', setStaffCatalog),
      listenList<StaffSale>('staffSales', setStaffSales, {
        extraConstraints: [where('syncedToLedger', '==', false)],
      }),
      listenList<StorefrontCatalogItem>('storefrontCatalog', setStorefrontCatalog),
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
    staffProfile?.isActive,
    staffProfile?.permissions?.canViewStock,
    staffProfile?.permissions?.canAddSales,
    staffProfile?.permissions?.canViewOwnSales,
  ]);

  // Manage live subcollection listeners for /shops/{shopId}/websiteOrders/{orderId}/items
  useEffect(() => {
    const canListenOrderItems =
      Boolean(user && shopId && sessionRole && shopReady && !initializingShop) &&
      (sessionRole === 'owner' ||
        (sessionRole === 'sales_staff' &&
          Boolean(staffProfile?.isActive) &&
          Boolean(staffProfile?.permissions?.canAddSales)));

    const registry = websiteOrderItemUnsubsRef.current;
    const nextScopeKey = canListenOrderItems ? `${shopId}:${sessionRole}` : '';

    if (registry.scopeKey !== nextScopeKey) {
      for (const unsub of registry.unsubs.values()) {
        unsub();
      }
      registry.unsubs.clear();
      registry.scopeKey = nextScopeKey;
      setWebsiteOrderItemsMap({});
    }

    if (!canListenOrderItems || !shopId) {
      return;
    }

    const allOrderIds = new Set(rawWebsiteOrders.map((o) => o.id));
    // P4: Only subscribe live to subcollection items for active Pending Confirmation orders
    const desiredOrderIds = new Set(
      rawWebsiteOrders.filter((o) => o.status === 'Pending Confirmation').map((o) => o.id)
    );

    // Unsubscribe non-pending or deleted orders
    for (const [orderId, unsub] of registry.unsubs.entries()) {
      if (!desiredOrderIds.has(orderId)) {
        unsub();
        registry.unsubs.delete(orderId);
      }
    }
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
      return next;
    });

    // Subscribe any newly arrived Pending Confirmation order headers
    for (const order of rawWebsiteOrders) {
      if (order.status !== 'Pending Confirmation') continue;
      if (registry.unsubs.has(order.id)) continue;
      const itemsPath = `shops/${shopId}/websiteOrders/${order.id}/items`;
      const itemsQ = query(
        collection(db, 'shops', shopId, 'websiteOrders', order.id, 'items'),
        where('ownerUid', '==', shopId)
      );
      const unsub = onSnapshot(
        itemsQ,
        (snap) => {
          const items = snap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<WebsiteOrderItem, 'id'>),
          }));
          setWebsiteOrderItemsMap((prev) => ({
            ...prev,
            [order.id]: items,
          }));
        },
        (error) => {
          if (isNetworkOrOfflineError(error)) {
            return;
          }
          handleFirestoreError(error, OperationType.LIST, itemsPath);
        }
      );
      registry.unsubs.set(order.id, unsub);
    }
  }, [
    user,
    shopId,
    sessionRole,
    shopReady,
    initializingShop,
    staffProfile?.isActive,
    staffProfile?.permissions?.canAddSales,
    rawWebsiteOrders,
  ]);

  // Clean up all order-item subcollection listeners on provider unmount
  useEffect(() => {
    const registry = websiteOrderItemUnsubsRef.current;
    return () => {
      for (const unsub of registry.unsubs.values()) {
        unsub();
      }
      registry.unsubs.clear();
    };
  }, []);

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
          productTemplates,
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

  // Owner: consolidate legacy/overlapping categories, backfill preloaded brand library, product templates, and legacy product isActive
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    if (defaultCatsCheckedRef.current === shopId) return;
    defaultCatsCheckedRef.current = shopId;
    void ensureDefaultCategories(shopId, categories, products)
      .then((syncedCats) =>
        ensureDefaultBrands(shopId, brands, syncedCats).then((syncedBrands) => ({
          syncedCats,
          syncedBrands,
        }))
      )
      .then(({ syncedCats, syncedBrands }) =>
        ensureDefaultProductTemplates(shopId, productTemplates, syncedCats, syncedBrands)
      )
      .then(() => ensureProductsActiveStatus(shopId, products))
      .catch((err) => {
        console.warn('Category/brand/template/product backfill skipped:', err);
      });
  }, [sessionRole, shopId, liveListenersSettled, categories, brands, products, productTemplates]);

  // Owner: keep sanitized staffCatalog synchronized incrementally (debounced, zero JSON.stringify)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    const allowedUids = getCatalogAllowedUids(staffMembers);
    if ((staffMembers.length === 0 || allowedUids.length === 0) && staffCatalog.length === 0) {
      return;
    }

    const prev = prevStaffSyncStateRef.current;
    const isSameShop = prev.shopId === shopId;
    const staffMembersChanged = !isSameShop || prev.staffMembers !== staffMembers;
    const staffCatalogChanged = !isSameShop || prev.staffCatalog !== staffCatalog;

    const changedProductIds = new Set<string>();
    const nextProductsById = new Map<string, Product>();
    let countOrKeysChanged = !isSameShop || products.length !== prev.productsById.size;

    for (const p of products) {
      nextProductsById.set(p.id, p);
      const prevProd = prev.productsById.get(p.id);
      if (!prevProd) {
        countOrKeysChanged = true;
      } else if (!isProductSameForStaffSync(prevProd, p)) {
        changedProductIds.add(p.id);
      }
    }

    prevStaffSyncStateRef.current = {
      shopId,
      productsById: nextProductsById,
      staffMembers,
      staffCatalog,
    };

    const allowedUidsKey = [...allowedUids].sort().join(',');
    const canScopeToChangedIds =
      !staffMembersChanged &&
      !staffCatalogChanged &&
      !countOrKeysChanged &&
      changedProductIds.size > 0 &&
      staffCatalog.length === products.length;

    if (
      !staffMembersChanged &&
      !staffCatalogChanged &&
      !countOrKeysChanged &&
      changedProductIds.size === 0
    ) {
      return;
    }

    const existingMap = new Map(staffCatalog.map((c) => [c.productId, c]));
    let anyDiff = staffCatalog.length !== products.length;
    if (!anyDiff) {
      const targetList = canScopeToChangedIds
        ? products.filter((p) => changedProductIds.has(p.id))
        : products;
      for (const p of targetList) {
        if (!isStaffCatalogEntryInSync(p, existingMap.get(p.id), allowedUidsKey)) {
          anyDiff = true;
          break;
        }
      }
    }

    if (!anyDiff) return;

    if (staffSyncTimerRef.current !== null) {
      window.clearTimeout(staffSyncTimerRef.current);
      staffSyncTimerRef.current = null;
    }

    const scopedIds = canScopeToChangedIds ? changedProductIds : undefined;
    staffSyncTimerRef.current = window.setTimeout(() => {
      staffSyncTimerRef.current = null;
      void syncStaffCatalogDocuments(
        shopId,
        products,
        staffMembers,
        staffCatalog,
        scopedIds ? { onlyProductIds: scopedIds } : undefined
      ).catch((err) => {
        console.error('Staff catalog sync error:', err);
      });
    }, 650);

    return () => {
      if (staffSyncTimerRef.current !== null) {
        window.clearTimeout(staffSyncTimerRef.current);
        staffSyncTimerRef.current = null;
      }
    };
  }, [sessionRole, shopId, liveListenersSettled, products, staffMembers, staffCatalog]);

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

  // Owner: keep public storefrontCatalog synchronized incrementally (debounced, zero JSON.stringify)
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled) return;
    if (products.length === 0 && storefrontCatalog.length === 0) return;
    // Wait until every Pending Confirmation order's /items subcollection has hydrated
    if (websiteOrders.some((o) => o.status === 'Pending Confirmation' && !o.itemsLoaded)) {
      return;
    }

    const prev = prevStorefrontSyncStateRef.current;
    const isSameShop = prev.shopId === shopId;
    const ordersChanged = !isSameShop || prev.websiteOrders !== websiteOrders;
    const sfCatalogChanged = !isSameShop || prev.storefrontCatalog !== storefrontCatalog;

    const changedProductIds = new Set<string>();
    const nextProductsById = new Map<string, Product>();
    let countOrKeysChanged = !isSameShop || products.length !== prev.productsById.size;

    for (const p of products) {
      nextProductsById.set(p.id, p);
      const prevProd = prev.productsById.get(p.id);
      if (!prevProd) {
        countOrKeysChanged = true;
      } else if (!isProductSameForStorefrontSync(prevProd, p)) {
        changedProductIds.add(p.id);
      }
    }

    prevStorefrontSyncStateRef.current = {
      shopId,
      productsById: nextProductsById,
      websiteOrders,
      storefrontCatalog,
    };

    const canScopeToChangedIds =
      !ordersChanged &&
      !sfCatalogChanged &&
      !countOrKeysChanged &&
      changedProductIds.size > 0 &&
      storefrontCatalog.length === products.length;

    if (
      !ordersChanged &&
      !sfCatalogChanged &&
      !countOrKeysChanged &&
      changedProductIds.size === 0
    ) {
      return;
    }

    const pendingReserved = computePendingWebsiteReservedByProduct(websiteOrders);
    const existingMap = new Map(storefrontCatalog.map((item) => [item.productId || item.id, item]));
    let anyDiff = storefrontCatalog.length !== products.length;
    if (!anyDiff) {
      const targetList = canScopeToChangedIds
        ? products.filter((p) => changedProductIds.has(p.id))
        : products;
      for (const p of targetList) {
        if (
          !isStorefrontCatalogEntryInSync(
            shopId,
            p,
            existingMap.get(p.id),
            pendingReserved.get(p.id) || 0
          )
        ) {
          anyDiff = true;
          break;
        }
      }
    }

    if (!anyDiff) return;

    if (storefrontSyncTimerRef.current !== null) {
      window.clearTimeout(storefrontSyncTimerRef.current);
      storefrontSyncTimerRef.current = null;
    }

    const scopedIds = canScopeToChangedIds ? changedProductIds : undefined;
    storefrontSyncTimerRef.current = window.setTimeout(() => {
      storefrontSyncTimerRef.current = null;
      void syncStorefrontCatalogDocuments(
        shopId,
        products,
        websiteOrders,
        storefrontCatalog,
        scopedIds ? { onlyProductIds: scopedIds } : undefined
      ).catch((err) => {
        console.error('Storefront catalog sync error:', err);
      });
    }, 650);

    return () => {
      if (storefrontSyncTimerRef.current !== null) {
        window.clearTimeout(storefrontSyncTimerRef.current);
        storefrontSyncTimerRef.current = null;
      }
    };
  }, [sessionRole, shopId, liveListenersSettled, products, websiteOrders, storefrontCatalog]);

  // Owner: backfill username-only staffLookup documents (u_<username>) for any pre-existing staff
  useEffect(() => {
    if (sessionRole !== 'owner' || !shopId || !liveListenersSettled || staffMembers.length === 0) return;
    const sig = staffMembers
      .map((s) => `${s.id}:${s.usernameLower}:${s.loginVersion}:${s.isActive}`)
      .join('|');
    if (lookupBackfillSigRef.current === sig) return;
    lookupBackfillSigRef.current = sig;

    void ensureUsernameStaffLookupIndexes(shopId, staffMembers).catch((err) => {
      console.error('Staff username index sync error:', err);
    });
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
    ).catch((err) => {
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
      for (const item of saleItems) {
        if (item.status === 'cancelled' || !item.saleId || !item.productId) continue;
        const arr = productIdsBySaleId.get(item.saleId);
        if (arr) {
          arr.push(item.productId);
        } else {
          productIdsBySaleId.set(item.saleId, [item.productId]);
        }
      }

      const orderedOwnerSales = [...sales].sort((a, b) => {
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
  }, [user, sessionRole, shopId, liveListenersSettled, sales, saleItems, staffSales]);

  // Background incremental semantic & cross-category index builder (skips stock-only updates)
  useEffect(() => {
    if (!shopId || !sessionRole || !liveListenersSettled) return;
    if (sessionRole === 'owner') {
      if (products.length === 0) return;
      const prev = catalogIntelPrevRef.current;
      const sameMetadata =
        prev.shopId === shopId &&
        prev.categories === categories &&
        prev.productTemplates === productTemplates &&
        prev.productsById.size === products.length &&
        products.every((p) => isProductSameForIntelligence(prev.productsById.get(p.id), p));
      if (sameMetadata) return;

      const nextProductsById = new Map<string, Product>();
      for (const p of products) nextProductsById.set(p.id, p);
      catalogIntelPrevRef.current = {
        shopId,
        categories,
        productTemplates,
        productsById: nextProductsById,
      };

      scheduleCatalogIntelligenceBuild(
        shopId,
        mapProductsToSearchable(products, { categories, productTemplates })
      );
      return;
    }
    if (staffCatalog.length === 0) return;
    scheduleCatalogIntelligenceBuild(
      shopId,
      mapStaffCatalogToSearchable(staffCatalog.filter((c) => c.isActive))
    );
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
      products: sortedProducts,
      productTemplates: sortedProductTemplates,
      sales: sortedSales,
      saleItems,
      purchases: sortedPurchases,
      purchaseItems,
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
      loading,
      auditLogsHasMore,
      auditLogsLastDoc,
      backupsHasMore,
      backupsLastDoc,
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
      sortedProducts,
      sortedProductTemplates,
      sortedSales,
      saleItems,
      sortedPurchases,
      purchaseItems,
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
      loading,
      auditLogsHasMore,
      auditLogsLastDoc,
      backupsHasMore,
      backupsLastDoc,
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
