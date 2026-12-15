import {
  collection,
  getDocs,
  query,
  where,
} from 'firebase/firestore';
import * as firestoreModule from 'firebase/firestore';
import { db } from '../lib/firebase';
import type {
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
  ProductTemplate,
  Purchase,
  PurchaseItem,
  PurchaseReturn,
  Sale,
  SaleItem,
  SaleReturn,
  ShopSettings,
  StockAdjustment,
  StockMovement,
  StorefrontMeta,
  Supplier,
  SupplierCredit,
  WebsiteOrder,
  WebsiteOrderItem,
} from '../types/shop';
import {
  fetchAllStockAdjustmentsForExport,
  mergeByIdKeepingPrimary,
} from './historyPaginationService';
import {
  EXPORT_PAGINATION_SIZE,
  fetchAllDocsPaginated,
  type FullSnapshotCountVerification,
} from './ledgerQueryService';

const FORBIDDEN_BACKUP_KEYS = new Set([
  'password',
  'passwordHash',
  'secret',
  'secretKey',
  'apiKey',
  'token',
  'accessToken',
  'refreshToken',
  'idToken',
  'private_key',
  'client_email',
  'ownerProof',
  'webhookUrl',
  'discordWebhook',
  'serviceAccount',
]);

export interface BackupProgressEvent {
  step: number;
  totalSteps: number;
  collection: string;
  loaded: number;
  total: number | null;
}

export interface BackupSnapshotInput {
  settings: ShopSettings | null;
  storefrontMeta?: StorefrontMeta | null;
  categories?: Category[];
  brands?: Brand[];
  productTemplates?: ProductTemplate[];
  suppliers?: Supplier[];
  customers?: Customer[];
  customerPayments?: CustomerPayment[];
  customerCredits?: CustomerCredit[];
  salesReturns?: SaleReturn[];
  products?: Product[];
  expenseCategories?: ExpenseCategory[];
  inventoryBatches?: InventoryBatch[];
  purchaseReturns?: PurchaseReturn[];
  supplierCredits?: SupplierCredit[];
  ownerWithdrawals?: OwnerWithdrawal[];
  websiteOrders?: WebsiteOrder[];
  baseLedger?: {
    sales?: Sale[];
    saleItems?: SaleItem[];
    purchases?: Purchase[];
    purchaseItems?: PurchaseItem[];
    expenses?: Expense[];
    stockMovements?: StockMovement[];
    stockAdjustments?: StockAdjustment[];
  };
}

export interface CompleteShopBackupData {
  settings: ShopSettings | null;
  storefrontMeta: StorefrontMeta | null;
  categories: Category[];
  brands: Brand[];
  productTemplates: ProductTemplate[];
  suppliers: Supplier[];
  customers: Customer[];
  customerPayments: CustomerPayment[];
  customerCredits: CustomerCredit[];
  salesReturns: SaleReturn[];
  products: Product[];
  expenseCategories: ExpenseCategory[];
  inventoryBatches: InventoryBatch[];
  sales: Sale[];
  saleItems: SaleItem[];
  purchases: Purchase[];
  purchaseItems: PurchaseItem[];
  purchaseReturns: PurchaseReturn[];
  supplierCredits: SupplierCredit[];
  ownerWithdrawals: OwnerWithdrawal[];
  expenses: Expense[];
  stockMovements: StockMovement[];
  stockAdjustments: StockAdjustment[];
  websiteOrders: WebsiteOrder[];
  verification: Record<string, FullSnapshotCountVerification>;
  allMatched: boolean;
}

function isTimestampLike(val: unknown): val is {
  seconds: number;
  nanoseconds: number;
  toDate?: () => Date;
} {
  return (
    typeof val === 'object' &&
    val !== null &&
    'seconds' in val &&
    'nanoseconds' in val &&
    typeof (val as { seconds: unknown }).seconds === 'number' &&
    typeof (val as { nanoseconds: unknown }).nanoseconds === 'number'
  );
}

export function sanitizeBackupValue<T>(value: T): T {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString() as unknown as T;
  }
  if (isTimestampLike(value)) {
    const out: { seconds: number; nanoseconds: number; iso?: string } = {
      seconds: value.seconds,
      nanoseconds: value.nanoseconds,
    };
    if (typeof value.toDate === 'function') {
      try {
        const dt = value.toDate();
        if (!Number.isNaN(dt.getTime())) {
          out.iso = dt.toISOString();
        }
      } catch {
        // Ignore broken toDate() on test fixtures
      }
    }
    return out as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeBackupValue(entry)) as unknown as T;
  }
  if (typeof value === 'object') {
    const clean: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (FORBIDDEN_BACKUP_KEYS.has(key) || typeof entry === 'function' || entry === undefined) {
        continue;
      }
      clean[key] = sanitizeBackupValue(entry);
    }
    return clean as T;
  }
  return value;
}

async function readOptionalSingletonDoc<T>(
  shopId: string,
  subcollection: 'settings' | 'storefront',
  docId: string
): Promise<T | null> {
  let docFn: typeof firestoreModule.doc | undefined;
  let getDocFn: typeof firestoreModule.getDoc | undefined;
  try {
    docFn = firestoreModule.doc;
    getDocFn = firestoreModule.getDoc;
  } catch {
    return null;
  }
  if (typeof docFn !== 'function' || typeof getDocFn !== 'function') {
    return null;
  }
  const snap = await getDocFn(docFn(db, 'shops', shopId, subcollection, docId));
  if (!snap.exists()) return null;
  return {
    id: snap.id,
    ...(snap.data() as Record<string, unknown>),
  } as T;
}

async function hydrateWebsiteOrderItems(
  shopId: string,
  orders: Array<Omit<WebsiteOrder, 'items'> & { items?: WebsiteOrderItem[] }>
): Promise<WebsiteOrder[]> {
  const result: WebsiteOrder[] = [];
  for (const order of orders) {
    let items = Array.isArray(order.items) ? order.items : [];
    if (items.length === 0 && typeof collection === 'function' && typeof getDocs === 'function') {
      const snap = await getDocs(
        query(
          collection(db, 'shops', shopId, 'websiteOrders', order.id, 'items'),
          where('ownerUid', '==', shopId)
        )
      );
      if (!snap.empty) {
        items = snap.docs.map((d) => ({
          id: d.id,
          ...(d.data() as Omit<WebsiteOrderItem, 'id'>),
        }));
      }
    }
    result.push({
      ...order,
      items,
      itemsLoaded: true,
    });
  }
  return result;
}

export async function fetchCompleteShopBackupSnapshot(
  shopId: string,
  input: BackupSnapshotInput,
  options?: {
    pageSize?: number;
    onProgress?: (progress: BackupProgressEvent) => void;
  }
): Promise<CompleteShopBackupData> {
  if (!shopId) {
    throw new Error('Shop ID is required to generate a backup snapshot.');
  }

  const pageSize = Math.max(1, options?.pageSize ?? EXPORT_PAGINATION_SIZE);
  const paginatedSpecs: Array<{
    key: keyof Omit<
      CompleteShopBackupData,
      'settings' | 'storefrontMeta' | 'verification' | 'allMatched'
    >;
    fallback: Array<{ id: string }>;
  }> = [
    { key: 'categories', fallback: input.categories || [] },
    { key: 'brands', fallback: input.brands || [] },
    { key: 'productTemplates', fallback: input.productTemplates || [] },
    { key: 'suppliers', fallback: input.suppliers || [] },
    { key: 'customers', fallback: input.customers || [] },
    { key: 'customerPayments', fallback: input.customerPayments || [] },
    { key: 'customerCredits', fallback: input.customerCredits || [] },
    { key: 'products', fallback: input.products || [] },
    { key: 'expenseCategories', fallback: input.expenseCategories || [] },
    { key: 'inventoryBatches', fallback: input.inventoryBatches || [] },
    { key: 'purchases', fallback: input.baseLedger?.purchases || [] },
    { key: 'purchaseItems', fallback: input.baseLedger?.purchaseItems || [] },
    { key: 'purchaseReturns', fallback: input.purchaseReturns || [] },
    { key: 'supplierCredits', fallback: input.supplierCredits || [] },
    { key: 'ownerWithdrawals', fallback: input.ownerWithdrawals || [] },
    { key: 'sales', fallback: input.baseLedger?.sales || [] },
    { key: 'saleItems', fallback: input.baseLedger?.saleItems || [] },
    { key: 'salesReturns', fallback: input.salesReturns || [] },
    { key: 'expenses', fallback: input.baseLedger?.expenses || [] },
    { key: 'stockMovements', fallback: input.baseLedger?.stockMovements || [] },
    { key: 'stockAdjustments', fallback: input.baseLedger?.stockAdjustments || [] },
    { key: 'websiteOrders', fallback: input.websiteOrders || [] },
  ];

  const totalSteps = paginatedSpecs.length + 1; // +1 for singleton metadata docs
  const verification: Record<string, FullSnapshotCountVerification> = {};
  const loadedMap: Record<string, Array<{ id: string }>> = {};

  for (let idx = 0; idx < paginatedSpecs.length; idx += 1) {
    const spec = paginatedSpecs[idx];
    const step = idx + 1;

    if (spec.key === 'stockAdjustments') {
      const countRes = await fetchAllDocsPaginated<StockAdjustment>(
        shopId,
        'stockAdjustments',
        undefined,
        {
          pageSize,
          verifyCount: true,
          onProgress: (p) => {
            options?.onProgress?.({
              step,
              totalSteps,
              collection: spec.key,
              loaded: p.loaded,
              total: p.total,
            });
          },
        }
      );
      // Fallback to ordered export helper only if unordered page was incomplete and count mismatched
      let items = countRes.items;
      let expectedCount = countRes.expectedCount;
      let countMatched = countRes.countMatched;
      if (!countMatched) {
        const ordered = await fetchAllStockAdjustmentsForExport(shopId);
        if (expectedCount === null || ordered.length === expectedCount) {
          items = ordered;
          countMatched = true;
        }
      }
      const resolved =
        expectedCount !== null && countMatched
          ? items
          : mergeByIdKeepingPrimary(items, spec.fallback as StockAdjustment[]);
      loadedMap[spec.key] = resolved;
      verification[spec.key] = {
        loaded: items.length,
        expected: expectedCount,
        matched: countMatched,
      };
      continue;
    }

    const res = await fetchAllDocsPaginated<{ id: string }>(shopId, spec.key, undefined, {
      pageSize,
      verifyCount: true,
      onProgress: (p) => {
        options?.onProgress?.({
          step,
          totalSteps,
          collection: spec.key,
          loaded: p.loaded,
          total: p.total,
        });
      },
    });

    const resolved =
      res.expectedCount !== null && res.countMatched
        ? res.items
        : mergeByIdKeepingPrimary(res.items, spec.fallback);

    loadedMap[spec.key] = resolved;
    verification[spec.key] = {
      loaded: res.items.length,
      expected: res.expectedCount,
      matched: res.countMatched,
    };
  }

  options?.onProgress?.({
    step: totalSteps,
    totalSteps,
    collection: 'settings & storefront',
    loaded: 1,
    total: 2,
  });

  const [fetchedSettings, fetchedStorefrontMeta] = await Promise.all([
    readOptionalSingletonDoc<ShopSettings>(shopId, 'settings', 'general'),
    readOptionalSingletonDoc<StorefrontMeta>(shopId, 'storefront', 'meta'),
  ]);

  const rawWebsiteOrders = loadedMap.websiteOrders as Array<
    Omit<WebsiteOrder, 'items'> & { items?: WebsiteOrderItem[] }
  >;
  const hydratedWebsiteOrders = await hydrateWebsiteOrderItems(shopId, rawWebsiteOrders);

  const mismatchedCollections = Object.entries(verification)
    .filter(([, v]) => !v.matched)
    .map(([col, v]) => `${col} (loaded ${v.loaded}, server ${v.expected})`);

  if (mismatchedCollections.length > 0) {
    throw new Error(
      `Backup verification failed due to record count mismatch in: ${mismatchedCollections.join(', ')}. Please try again.`
    );
  }

  return {
    settings: sanitizeBackupValue(fetchedSettings ?? input.settings ?? null),
    storefrontMeta: sanitizeBackupValue(fetchedStorefrontMeta ?? input.storefrontMeta ?? null),
    categories: sanitizeBackupValue(loadedMap.categories as Category[]),
    brands: sanitizeBackupValue(loadedMap.brands as Brand[]),
    productTemplates: sanitizeBackupValue(loadedMap.productTemplates as ProductTemplate[]),
    suppliers: sanitizeBackupValue(loadedMap.suppliers as Supplier[]),
    customers: sanitizeBackupValue(loadedMap.customers as Customer[]),
    customerPayments: sanitizeBackupValue(loadedMap.customerPayments as CustomerPayment[]),
    customerCredits: sanitizeBackupValue(loadedMap.customerCredits as CustomerCredit[]),
    products: sanitizeBackupValue(loadedMap.products as Product[]),
    expenseCategories: sanitizeBackupValue(loadedMap.expenseCategories as ExpenseCategory[]),
    inventoryBatches: sanitizeBackupValue(loadedMap.inventoryBatches as InventoryBatch[]),
    purchases: sanitizeBackupValue(loadedMap.purchases as Purchase[]),
    purchaseItems: sanitizeBackupValue(loadedMap.purchaseItems as PurchaseItem[]),
    purchaseReturns: sanitizeBackupValue(loadedMap.purchaseReturns as PurchaseReturn[]),
    supplierCredits: sanitizeBackupValue(loadedMap.supplierCredits as SupplierCredit[]),
    ownerWithdrawals: sanitizeBackupValue(loadedMap.ownerWithdrawals as OwnerWithdrawal[]),
    sales: sanitizeBackupValue(loadedMap.sales as Sale[]),
    saleItems: sanitizeBackupValue(loadedMap.saleItems as SaleItem[]),
    salesReturns: sanitizeBackupValue(loadedMap.salesReturns as SaleReturn[]),
    expenses: sanitizeBackupValue(loadedMap.expenses as Expense[]),
    stockMovements: sanitizeBackupValue(loadedMap.stockMovements as StockMovement[]),
    stockAdjustments: sanitizeBackupValue(loadedMap.stockAdjustments as StockAdjustment[]),
    websiteOrders: sanitizeBackupValue(hydratedWebsiteOrders),
    verification,
    allMatched: true,
  };
}
