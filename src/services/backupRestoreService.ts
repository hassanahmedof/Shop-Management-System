import {
  collection,
  doc,
  documentId,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  where,
  writeBatch,
  type WriteBatch,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import type { SessionRole } from '../types/shop';
import { normalizeCustomerWhatsapp, toCustomerPhoneLockId } from '../utils/formatters';
import {
  enqueueCatalogProjectionRetry,
  syncCatalogProjectionsForProducts,
} from './catalogProjectionService';

export const RESTORE_BATCH_LIMIT = 400;
const EXISTING_CHECK_CHUNK_SIZE = 10;
const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{1,128}$/;
const DATE_ISO_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const WEBSITE_PHONE_REGEX = /^[0-9+\-() ]{7,24}$/;

const VALID_PAYMENT_METHODS = new Set(['Cash', 'Online']);
const VALID_TXN_STATUS = new Set(['completed', 'cancelled']);
const VALID_SALE_TYPES = new Set(['retail', 'wholesale']);
const VALID_SALE_PAYMENT_STATUSES = new Set(['paid', 'partial', 'unpaid']);
const VALID_BATCH_STATUS = new Set(['active', 'exhausted', 'cancelled']);
const VALID_MOVEMENT_TYPES = new Set([
  'sale',
  'sale_edit',
  'sale_cancel',
  'sale_return',
  'sale_return_damaged',
  'purchase',
  'purchase_cancel',
  'purchase_return',
  'adjustment_add',
  'adjustment_reduce',
  'adjustment_damaged',
  'adjustment_expired',
  'adjustment_missing',
  'owner_withdrawal',
  'initial_stock',
]);
const VALID_ADJUSTMENT_TYPES = new Set(['add', 'reduce', 'damaged', 'expired', 'missing']);
const VALID_RETURN_REFUND_METHODS = new Set([
  'payable_reduction',
  'cash_refund',
  'supplier_credit',
  'mixed',
]);
const VALID_SALE_RETURN_REFUND_METHODS = new Set([
  'due_reduction',
  'cash_refund',
  'customer_credit',
  'mixed',
]);
const VALID_SUPPLIER_CREDIT_STATUSES = new Set(['available', 'partial', 'exhausted']);
const VALID_WEBSITE_ORDER_STATUSES = new Set([
  'Pending Confirmation',
  'Confirmed',
  'Out for Delivery',
  'Delivered',
  'Cancelled/Rejected',
]);

const ALLOWED_METADATA_KEYS = new Set([
  'schemaVersion',
  'app',
  'shopId',
  'exportedAt',
  'timezone',
  'currency',
  'dateFormat',
  'collectionCounts',
]);

const REQUIRED_V1_ARRAY_COLLECTIONS = [
  'categories',
  'brands',
  'suppliers',
  'products',
  'sales',
  'saleItems',
  'purchases',
  'purchaseItems',
  'expenseCategories',
  'expenses',
  'stockMovements',
  'stockAdjustments',
] as const;

const REQUIRED_V2_ARRAY_COLLECTIONS = [
  ...REQUIRED_V1_ARRAY_COLLECTIONS,
  'productTemplates',
  'inventoryBatches',
] as const;

const OPTIONAL_V2_ARRAY_COLLECTIONS = [
  'customers',
  'purchaseReturns',
  'supplierCredits',
  'ownerWithdrawals',
  'customerPayments',
  'salesReturns',
  'customerCredits',
  'websiteOrders',
] as const;

const ALL_RECOVERABLE_ARRAY_COLLECTIONS = [
  'categories',
  'brands',
  'productTemplates',
  'suppliers',
  'customers',
  'products',
  'expenseCategories',
  'purchases',
  'purchaseItems',
  'inventoryBatches',
  'purchaseReturns',
  'supplierCredits',
  'ownerWithdrawals',
  'sales',
  'saleItems',
  'salesReturns',
  'customerCredits',
  'customerPayments',
  'expenses',
  'stockMovements',
  'stockAdjustments',
  'websiteOrders',
] as const;

export type RecoverableArrayCollection = (typeof ALL_RECOVERABLE_ARRAY_COLLECTIONS)[number];

const FORBIDDEN_CREDENTIAL_FIELDS = new Set([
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
  'ownerProof',
  'webhookUrl',
  'discordWebhook',
  'serviceAccount',
  'loginVersion',
]);

const CREDENTIAL_COLLECTION_NAMES = new Set([
  'staff',
  'staffSales',
  'adminMembers',
  'admins',
  'users',
  'staffAuthMap',
  'adminAuthMap',
  'staffLookup',
  'adminLookup',
  'integrations',
  'sheetsSyncQueue',
  'credentials',
  'tokens',
  'serviceAccount',
]);

export interface BackupSkippedItemDetail {
  collection: string;
  id: string;
  reason: string;
  blockedByRules: boolean;
}

export interface BackupCollectionPlanSummary {
  collection: string;
  label: string;
  totalInFile: number;
  toRestore: number;
  skippedCount: number;
  blockedByRulesCount: number;
  reasons: string[];
}

export interface BackupConflictDetail {
  collection: string;
  id: string;
}

export interface PreparedWriteOperation {
  collection: RecoverableArrayCollection | 'settings' | 'storefrontMeta';
  id: string;
  data: Record<string, unknown>;
  childItems?: Array<{ id: string; data: Record<string, unknown> }>;
  finalizeExhaustedBatch?: boolean;
  finalizeSupplierCredit?: {
    remainingAmount: number;
    usedAmount: number;
    status: 'partial' | 'exhausted';
    appliedPurchaseIds: string[];
  };
  finalizeCustomerCredit?: {
    remainingAmount: number;
    usedAmount: number;
    status: 'partial' | 'exhausted';
    appliedSaleIds: string[];
    appliedPaymentIds?: string[];
  };
}

export type SingletonPlanStatus = 'exists_preserve' | 'missing_create' | 'not_in_backup';
export type SingletonRestoreOutcome = 'created' | 'preserved' | 'not_in_backup' | 'failed';

export interface BackupRestorePlan {
  schemaVersion: 1 | 2;
  sourceShopId: string;
  targetShopId: string;
  exportedAt: string;
  canProceed: boolean;
  blockingReason: string | null;
  collections: BackupCollectionPlanSummary[];
  conflicts: BackupConflictDetail[];
  skippedItems: BackupSkippedItemDetail[];
  warnings: string[];
  totalInFile: number;
  totalToRestore: number;
  totalSkipped: number;
  totalBlockedByRules: number;
  singletonStatus?: {
    settings: SingletonPlanStatus;
    storefrontMeta: SingletonPlanStatus;
  };
  fifoStats: {
    activeBatchesToRestore: number;
    exhaustedBatchesToRestore: number;
    skippedCancelledBatches: number;
    saleItemsWithBatchAllocations: number;
  };
  operations: PreparedWriteOperation[];
  restoredProductIds: string[];
}

export interface RestoreProgressEvent {
  phase: 'preparing' | 'writing' | 'finalizing' | 'verifying';
  chunkIndex: number;
  totalChunks: number;
  collection: string;
  writtenCount: number;
  totalToWrite: number;
}

export interface RestoreChunkOutcome {
  chunkIndex: number;
  collection: string;
  opCount: number;
  docIds: string[];
  status: 'succeeded' | 'failed';
  error?: string;
}

export interface BackupRestoreExecutionResult {
  success: boolean;
  verified: boolean;
  totalPlanned: number;
  totalWritten: number;
  succeededCollections: Record<string, number>;
  failedCollections: Record<string, number>;
  preservedCollections?: Record<string, number>;
  createdCollections?: Record<string, number>;
  singletonResults?: {
    settings: SingletonRestoreOutcome;
    storefrontMeta: SingletonRestoreOutcome;
  };
  chunks: RestoreChunkOutcome[];
  failedError: string | null;
  warnings: string[];
}

const COLLECTION_LABELS: Record<string, string> = {
  settings: 'Shop Settings (general)',
  storefrontMeta: 'Storefront Profile (meta)',
  categories: 'Categories',
  brands: 'Brands',
  productTemplates: 'Product Templates',
  suppliers: 'Suppliers',
  customers: 'Customers',
  products: 'Products',
  expenseCategories: 'Expense Categories',
  purchases: 'Purchases',
  purchaseItems: 'Purchase Items',
  inventoryBatches: 'FIFO Inventory Batches',
  purchaseReturns: 'Purchase Returns',
  supplierCredits: 'Supplier Credits',
  ownerWithdrawals: 'Owner Personal Withdrawals',
  sales: 'Sales',
  saleItems: 'Sale Line Items',
  salesReturns: 'Sales Returns',
  customerCredits: 'Customer Store Credits',
  customerPayments: 'Customer Payments',
  expenses: 'Expenses',
  stockMovements: 'Stock Movements',
  stockAdjustments: 'Stock Adjustments',
  websiteOrders: 'Website Orders',
};

function isPlainObject(val: unknown): val is Record<string, unknown> {
  return typeof val === 'object' && val !== null && !Array.isArray(val);
}

function isValidId(val: unknown): val is string {
  return typeof val === 'string' && VALID_ID_REGEX.test(val);
}

function isFiniteNonNeg(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0;
}

function isFinitePos(val: unknown): val is number {
  return typeof val === 'number' && Number.isFinite(val) && val > 0;
}

function isWholeMoney(val: unknown): val is number {
  return (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    val >= 0 &&
    val < 1_000_000_000 &&
    Math.floor(val) === val
  );
}

function isValidDateStr(val: unknown): val is string {
  return typeof val === 'string' && val.length === 10 && DATE_ISO_REGEX.test(val);
}

function isValidOptionalDateStr(val: unknown): val is string {
  return typeof val === 'string' && (val === '' || isValidDateStr(val));
}

function assertBoundedString(
  val: unknown,
  field: string,
  minLen: number,
  maxLen: number,
  ctx: string
): string {
  if (typeof val !== 'string') {
    throw new Error(`${ctx}: "${field}" must be a string.`);
  }
  if (val.length < minLen) {
    throw new Error(`${ctx}: "${field}" is required (min ${minLen} characters).`);
  }
  if (val.length > maxLen) {
    throw new Error(`${ctx}: "${field}" exceeds maximum length of ${maxLen}.`);
  }
  return val;
}

function checkObjectForForbiddenCredentialFields(
  obj: unknown,
  ctx: string
): void {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (let i = 0; i < obj.length; i += 1) {
      checkObjectForForbiddenCredentialFields(obj[i], `${ctx}[${i}]`);
    }
    return;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    if (FORBIDDEN_CREDENTIAL_FIELDS.has(k)) {
      throw new Error(
        `Security violation: credential or sensitive field "${k}" is not allowed inside backup payloads (${ctx}).`
      );
    }
    if (typeof v === 'object' && v !== null) {
      checkObjectForForbiddenCredentialFields(v, `${ctx}.${k}`);
    }
  }
}

function assertRecordShopOwnership(
  rec: Record<string, unknown>,
  targetShopId: string,
  ctx: string
): void {
  if (typeof rec.ownerUid !== 'string' || !rec.ownerUid.trim()) {
    throw new Error(`${ctx}: missing "ownerUid".`);
  }
  if (rec.ownerUid !== targetShopId) {
    throw new Error(
      `Wrong shop ownership: ${ctx} belongs to shop "${rec.ownerUid}", expected "${targetShopId}".`
    );
  }
}

function sanitizeAndValidateCategory(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  return {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 100, ctx),
    description: assertBoundedString(raw.description ?? '', 'description', 0, 300, ctx),
  };
}

function sanitizeAndValidateBrand(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 100, ctx),
  };
  if (raw.categoryIds !== undefined) {
    if (
      !Array.isArray(raw.categoryIds) ||
      raw.categoryIds.length > 25 ||
      raw.categoryIds.some((c) => typeof c !== 'string')
    ) {
      throw new Error(`${ctx}: "categoryIds" must be an array of at most 25 category ID strings.`);
    }
    out.categoryIds = raw.categoryIds;
  }
  if (raw.isActive !== undefined) {
    if (typeof raw.isActive !== 'boolean') {
      throw new Error(`${ctx}: "isActive" must be a boolean.`);
    }
    out.isActive = raw.isActive;
  }
  return out;
}

function sanitizeAndValidateProductTemplate(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 180, ctx),
    categoryId: assertBoundedString(raw.categoryId ?? '', 'categoryId', 0, 128, ctx),
    categoryName: assertBoundedString(raw.categoryName ?? '', 'categoryName', 0, 100, ctx),
    brandId: assertBoundedString(raw.brandId ?? '', 'brandId', 0, 128, ctx),
    brandName: assertBoundedString(raw.brandName ?? '', 'brandName', 0, 100, ctx),
    variant: assertBoundedString(raw.variant ?? '', 'variant', 0, 120, ctx),
    baseUnit: assertBoundedString(raw.baseUnit, 'baseUnit', 1, 40, ctx),
    isActive: typeof raw.isActive === 'boolean' ? raw.isActive : true,
  };
  if (raw.originType !== undefined) {
    if (raw.originType !== '' && raw.originType !== 'local' && raw.originType !== 'imported') {
      throw new Error(`${ctx}: invalid "originType".`);
    }
    out.originType = raw.originType;
  }
  if (raw.defaultPurchaseUnit !== undefined) {
    out.defaultPurchaseUnit = assertBoundedString(
      raw.defaultPurchaseUnit,
      'defaultPurchaseUnit',
      0,
      40,
      ctx
    );
  }
  if (raw.defaultSaleUnit !== undefined) {
    out.defaultSaleUnit = assertBoundedString(raw.defaultSaleUnit, 'defaultSaleUnit', 0, 40, ctx);
  }
  if (raw.packagingUnits !== undefined) {
    if (
      !Array.isArray(raw.packagingUnits) ||
      raw.packagingUnits.length > 15 ||
      raw.packagingUnits.some((u) => !isPlainObject(u))
    ) {
      throw new Error(`${ctx}: "packagingUnits" must be an array of at most 15 objects.`);
    }
    out.packagingUnits = raw.packagingUnits;
  }
  if (raw.hasUnconfirmedPackaging !== undefined) {
    if (typeof raw.hasUnconfirmedPackaging !== 'boolean') {
      throw new Error(`${ctx}: "hasUnconfirmedPackaging" must be boolean.`);
    }
    out.hasUnconfirmedPackaging = raw.hasUnconfirmedPackaging;
  }
  for (const numField of [
    'suggestedPurchasePrice',
    'suggestedSalePrice',
    'suggestedWholesalePrice',
  ] as const) {
    if (raw[numField] !== undefined) {
      if (!isFiniteNonNeg(raw[numField])) {
        throw new Error(`${ctx}: "${numField}" must be a non-negative number.`);
      }
      out[numField] = raw[numField];
    }
  }
  if (raw.priceSource !== undefined) {
    out.priceSource = assertBoundedString(raw.priceSource, 'priceSource', 0, 150, ctx);
  }
  if (raw.priceUpdatedAt !== undefined) {
    out.priceUpdatedAt = assertBoundedString(raw.priceUpdatedAt, 'priceUpdatedAt', 0, 40, ctx);
  }
  if (raw.trackExpiry !== undefined) {
    if (typeof raw.trackExpiry !== 'boolean') {
      throw new Error(`${ctx}: "trackExpiry" must be boolean.`);
    }
    out.trackExpiry = raw.trackExpiry;
  }
  if (raw.bottleSize !== undefined) {
    out.bottleSize = assertBoundedString(raw.bottleSize, 'bottleSize', 0, 40, ctx);
  }
  if (raw.storageLocation !== undefined) {
    out.storageLocation = assertBoundedString(raw.storageLocation, 'storageLocation', 0, 80, ctx);
  }
  if (raw.isReturnable !== undefined) {
    if (typeof raw.isReturnable !== 'boolean') {
      throw new Error(`${ctx}: "isReturnable" must be boolean.`);
    }
    out.isReturnable = raw.isReturnable;
  }
  if (raw.returnableUnitName !== undefined) {
    out.returnableUnitName = assertBoundedString(
      raw.returnableUnitName,
      'returnableUnitName',
      0,
      40,
      ctx
    );
  }
  if (raw.searchKeywords !== undefined) {
    if (
      !Array.isArray(raw.searchKeywords) ||
      raw.searchKeywords.length > 15 ||
      raw.searchKeywords.some((k) => typeof k !== 'string')
    ) {
      throw new Error(`${ctx}: "searchKeywords" must be at most 15 strings.`);
    }
    out.searchKeywords = raw.searchKeywords;
  }
  if (raw.isCustom !== undefined) {
    if (typeof raw.isCustom !== 'boolean') {
      throw new Error(`${ctx}: "isCustom" must be boolean.`);
    }
    out.isCustom = raw.isCustom;
  }
  return out;
}

function sanitizeAndValidateSupplier(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isFiniteNonNeg(raw.totalPurchased)) {
    throw new Error(`${ctx}: "totalPurchased" must be a non-negative number.`);
  }
  if (!isFiniteNonNeg(raw.totalPaid)) {
    throw new Error(`${ctx}: "totalPaid" must be a non-negative number.`);
  }
  if (!isFiniteNonNeg(raw.outstandingBalance)) {
    throw new Error(`${ctx}: "outstandingBalance" must be a non-negative number.`);
  }
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 150, ctx),
    phone: assertBoundedString(raw.phone ?? '', 'phone', 0, 40, ctx),
    address: assertBoundedString(raw.address ?? '', 'address', 0, 300, ctx),
    totalPurchased: raw.totalPurchased,
    totalPaid: raw.totalPaid,
    outstandingBalance: raw.outstandingBalance,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
  };
  if (raw.email !== undefined) {
    out.email = assertBoundedString(raw.email, 'email', 0, 200, ctx);
  }
  if (raw.creditBalance !== undefined) {
    if (!isWholeMoney(raw.creditBalance)) throw new Error(`${ctx}: "creditBalance" must be a non-negative whole integer.`);
    out.creditBalance = raw.creditBalance;
  }
  if (raw.totalReturned !== undefined) {
    if (!isWholeMoney(raw.totalReturned)) throw new Error(`${ctx}: "totalReturned" must be a non-negative whole integer.`);
    out.totalReturned = raw.totalReturned;
  }
  if (raw.totalRefundedCash !== undefined) {
    if (!isWholeMoney(raw.totalRefundedCash)) throw new Error(`${ctx}: "totalRefundedCash" must be a non-negative whole integer.`);
    out.totalRefundedCash = raw.totalRefundedCash;
  }
  if (raw.totalCreditIssued !== undefined) {
    if (!isWholeMoney(raw.totalCreditIssued)) throw new Error(`${ctx}: "totalCreditIssued" must be a non-negative whole integer.`);
    out.totalCreditIssued = raw.totalCreditIssued;
  }
  if (raw.totalCreditApplied !== undefined) {
    if (!isWholeMoney(raw.totalCreditApplied)) throw new Error(`${ctx}: "totalCreditApplied" must be a non-negative whole integer.`);
    out.totalCreditApplied = raw.totalCreditApplied;
  }
  return out;
}

function sanitizeAndValidateProduct(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isFiniteNonNeg(raw.purchasePrice)) {
    throw new Error(`${ctx}: "purchasePrice" must be a non-negative number.`);
  }
  if (!isWholeMoney(raw.salePrice)) {
    throw new Error(`${ctx}: "salePrice" must be a non-negative whole integer PKR amount.`);
  }
  if (!isWholeMoney(raw.wholesalePrice)) {
    throw new Error(`${ctx}: "wholesalePrice" must be a non-negative whole integer PKR amount.`);
  }
  if (!isFiniteNonNeg(raw.currentStock)) {
    throw new Error(`${ctx}: "currentStock" must be a non-negative number.`);
  }
  if (!isFiniteNonNeg(raw.minStockLevel) || !isFiniteNonNeg(raw.maxStockLevel)) {
    throw new Error(`${ctx}: "minStockLevel" and "maxStockLevel" must be non-negative numbers.`);
  }
  const expiryDate = raw.expiryDate ?? '';
  if (!isValidOptionalDateStr(expiryDate)) {
    throw new Error(`${ctx}: "expiryDate" must be empty or YYYY-MM-DD.`);
  }
  if (
    typeof raw.profitMarginPct !== 'number' ||
    !Number.isFinite(raw.profitMarginPct) ||
    raw.profitMarginPct < -1000 ||
    raw.profitMarginPct > 100
  ) {
    throw new Error(`${ctx}: "profitMarginPct" must be between -1000 and 100.`);
  }

  const out: Record<string, unknown> = {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 180, ctx),
    categoryId: assertBoundedString(raw.categoryId ?? '', 'categoryId', 0, 128, ctx),
    categoryName: assertBoundedString(raw.categoryName ?? '', 'categoryName', 0, 100, ctx),
    brandId: assertBoundedString(raw.brandId ?? '', 'brandId', 0, 128, ctx),
    brandName: assertBoundedString(raw.brandName ?? '', 'brandName', 0, 100, ctx),
    purchasePrice: raw.purchasePrice,
    salePrice: raw.salePrice,
    wholesalePrice: raw.wholesalePrice,
    currentStock: raw.currentStock,
    minStockLevel: raw.minStockLevel,
    maxStockLevel: raw.maxStockLevel,
    unit: assertBoundedString(raw.unit, 'unit', 1, 40, ctx),
    supplierId: assertBoundedString(raw.supplierId ?? '', 'supplierId', 0, 128, ctx),
    supplierName: assertBoundedString(raw.supplierName ?? '', 'supplierName', 0, 150, ctx),
    expiryDate,
    profitMarginPct: raw.profitMarginPct,
    isActive: typeof raw.isActive === 'boolean' ? raw.isActive : true,
  };

  if (raw.wholesaleMinQty !== undefined) {
    if (!isFinitePos(raw.wholesaleMinQty)) {
      throw new Error(`${ctx}: "wholesaleMinQty" must be > 0.`);
    }
    out.wholesaleMinQty = raw.wholesaleMinQty;
  }
  if (raw.wholesaleMultipleQty !== undefined) {
    if (!isFinitePos(raw.wholesaleMultipleQty)) {
      throw new Error(`${ctx}: "wholesaleMultipleQty" must be > 0.`);
    }
    out.wholesaleMultipleQty = raw.wholesaleMultipleQty;
  }

  if (raw.baseUnit !== undefined && raw.baseUnit !== '') {
    out.baseUnit = assertBoundedString(raw.baseUnit, 'baseUnit', 1, 40, ctx);
  }
  if (raw.packagingUnits !== undefined) {
    if (
      !Array.isArray(raw.packagingUnits) ||
      raw.packagingUnits.length > 25 ||
      raw.packagingUnits.some((u) => !isPlainObject(u))
    ) {
      throw new Error(`${ctx}: "packagingUnits" must be an array of at most 25 objects.`);
    }
    for (let i = 0; i < raw.packagingUnits.length; i += 1) {
      const pu = raw.packagingUnits[i] as Record<string, unknown>;
      if (pu.wholesalePrice !== undefined && !isWholeMoney(pu.wholesalePrice)) {
        throw new Error(`${ctx}.packagingUnits[${i}]: "wholesalePrice" must be a non-negative whole integer.`);
      }
      if (pu.wholesaleMinQty !== undefined && !isFinitePos(pu.wholesaleMinQty)) {
        throw new Error(`${ctx}.packagingUnits[${i}]: "wholesaleMinQty" must be > 0.`);
      }
      if (pu.wholesaleMultipleQty !== undefined && !isFinitePos(pu.wholesaleMultipleQty)) {
        throw new Error(`${ctx}.packagingUnits[${i}]: "wholesaleMultipleQty" must be > 0.`);
      }
    }
    out.packagingUnits = raw.packagingUnits;
  }
  if (raw.originType !== undefined) {
    if (raw.originType !== '' && raw.originType !== 'local' && raw.originType !== 'imported') {
      throw new Error(`${ctx}: invalid "originType".`);
    }
    out.originType = raw.originType;
  }
  if (raw.bottleSize !== undefined) {
    out.bottleSize = assertBoundedString(raw.bottleSize, 'bottleSize', 0, 40, ctx);
  }
  if (raw.storageLocation !== undefined) {
    out.storageLocation = assertBoundedString(raw.storageLocation, 'storageLocation', 0, 80, ctx);
  }
  if (raw.isReturnable !== undefined) {
    if (typeof raw.isReturnable !== 'boolean') {
      throw new Error(`${ctx}: "isReturnable" must be boolean.`);
    }
    out.isReturnable = raw.isReturnable;
  }
  if (raw.returnableUnitName !== undefined) {
    out.returnableUnitName = assertBoundedString(
      raw.returnableUnitName,
      'returnableUnitName',
      0,
      40,
      ctx
    );
  }
  if (raw.depositPerReturnable !== undefined) {
    if (!isWholeMoney(raw.depositPerReturnable)) {
      throw new Error(`${ctx}: "depositPerReturnable" must be a non-negative whole integer PKR amount.`);
    }
    out.depositPerReturnable = raw.depositPerReturnable;
  }
  if (raw.emptyContainersOnHand !== undefined) {
    if (!isFiniteNonNeg(raw.emptyContainersOnHand)) {
      throw new Error(`${ctx}: "emptyContainersOnHand" must be non-negative.`);
    }
    out.emptyContainersOnHand = raw.emptyContainersOnHand;
  }
  if (raw.damagedStock !== undefined) {
    if (!isFiniteNonNeg(raw.damagedStock)) {
      throw new Error(`${ctx}: "damagedStock" must be non-negative.`);
    }
    out.damagedStock = raw.damagedStock;
  }
  if (raw.image !== undefined) {
    out.image = assertBoundedString(raw.image, 'image', 0, 500, ctx);
  }
  return out;
}

function sanitizeAndValidateExpenseCategory(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (typeof raw.isDefault !== 'boolean') {
    throw new Error(`${ctx}: "isDefault" must be boolean.`);
  }
  return {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 100, ctx),
    isDefault: raw.isDefault,
  };
}

function sanitizeAndValidatePurchase(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): { status: 'completed' | 'cancelled'; data?: Record<string, unknown> } {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (typeof raw.status !== 'string' || !VALID_TXN_STATUS.has(raw.status)) {
    throw new Error(`${ctx}: invalid "status".`);
  }
  if (!isValidDateStr(raw.purchaseDate)) {
    throw new Error(`${ctx}: "purchaseDate" must be YYYY-MM-DD.`);
  }
  if (!isValidId(raw.supplierId)) {
    throw new Error(`${ctx}: "supplierId" must be a valid ID.`);
  }
  if (typeof raw.paymentMethod !== 'string' || !VALID_PAYMENT_METHODS.has(raw.paymentMethod)) {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash" or "Online".`);
  }
  if (!isWholeMoney(raw.totalAmount) || !isWholeMoney(raw.amountPaid) || !isWholeMoney(raw.balanceDue)) {
    throw new Error(`${ctx}: purchase amounts must be non-negative whole integers.`);
  }
  if (!isFiniteNonNeg(raw.totalQuantity) || typeof raw.itemCount !== 'number' || raw.itemCount < 1) {
    throw new Error(`${ctx}: invalid "totalQuantity" or "itemCount".`);
  }
  if (raw.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    purchaseNumber: assertBoundedString(raw.purchaseNumber, 'purchaseNumber', 1, 40, ctx),
    purchaseDate: raw.purchaseDate,
    supplierId: raw.supplierId,
    supplierName: assertBoundedString(raw.supplierName, 'supplierName', 1, 150, ctx),
    totalAmount: raw.totalAmount,
    amountPaid: raw.amountPaid,
    balanceDue: raw.balanceDue,
    paymentMethod: raw.paymentMethod,
    totalQuantity: raw.totalQuantity,
    itemCount: raw.itemCount,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
    status: 'completed',
  };
  if (raw.creditApplied !== undefined) {
    if (!isWholeMoney(raw.creditApplied)) throw new Error(`${ctx}: "creditApplied" must be a non-negative whole integer.`);
    out.creditApplied = raw.creditApplied;
  }
  if (raw.appliedCreditIds !== undefined) {
    if (
      !Array.isArray(raw.appliedCreditIds) ||
      raw.appliedCreditIds.length > 50 ||
      raw.appliedCreditIds.some((id) => typeof id !== 'string')
    ) {
      throw new Error(`${ctx}: "appliedCreditIds" must be an array of at most 50 credit IDs.`);
    }
    out.appliedCreditIds = raw.appliedCreditIds;
  }
  if (raw.returnedAmount !== undefined) {
    if (!isWholeMoney(raw.returnedAmount)) throw new Error(`${ctx}: "returnedAmount" must be a non-negative whole integer.`);
    out.returnedAmount = raw.returnedAmount;
  }
  if (raw.cashRefunded !== undefined) {
    if (!isWholeMoney(raw.cashRefunded)) throw new Error(`${ctx}: "cashRefunded" must be a non-negative whole integer.`);
    out.cashRefunded = raw.cashRefunded;
  }
  if (raw.creditIssued !== undefined) {
    if (!isWholeMoney(raw.creditIssued)) throw new Error(`${ctx}: "creditIssued" must be a non-negative whole integer.`);
    out.creditIssued = raw.creditIssued;
  }
  return {
    status: 'completed',
    data: out,
  };
}

function sanitizeAndValidatePurchaseItem(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): { status: 'completed' | 'cancelled'; data?: Record<string, unknown> } {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (typeof raw.status !== 'string' || !VALID_TXN_STATUS.has(raw.status)) {
    throw new Error(`${ctx}: invalid "status".`);
  }
  if (!isValidId(raw.purchaseId) || !isValidId(raw.supplierId) || !isValidId(raw.productId)) {
    throw new Error(`${ctx}: invalid "purchaseId", "supplierId", or "productId".`);
  }
  if (!isValidDateStr(raw.purchaseDate)) {
    throw new Error(`${ctx}: "purchaseDate" must be YYYY-MM-DD.`);
  }
  if (!isFinitePos(raw.quantity)) {
    throw new Error(`${ctx}: "quantity" must be > 0.`);
  }
  if (!isWholeMoney(raw.purchasePricePerUnit) || !isWholeMoney(raw.lineTotal)) {
    throw new Error(`${ctx}: "purchasePricePerUnit" and "lineTotal" must be whole non-negative integers.`);
  }
  if (raw.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    purchaseId: raw.purchaseId,
    purchaseDate: raw.purchaseDate,
    supplierId: raw.supplierId,
    productId: raw.productId,
    productName: assertBoundedString(raw.productName, 'productName', 1, 180, ctx),
    quantity: raw.quantity,
    purchasePricePerUnit: raw.purchasePricePerUnit,
    lineTotal: raw.lineTotal,
    status: 'completed',
  };
  if (raw.unitName !== undefined) {
    out.unitName = assertBoundedString(raw.unitName, 'unitName', 0, 40, ctx);
  }
  if (raw.unitQuantity !== undefined) {
    if (!isFinitePos(raw.unitQuantity)) throw new Error(`${ctx}: "unitQuantity" must be > 0.`);
    out.unitQuantity = raw.unitQuantity;
  }
  if (raw.conversionFactor !== undefined) {
    if (!isFinitePos(raw.conversionFactor)) throw new Error(`${ctx}: "conversionFactor" must be > 0.`);
    out.conversionFactor = raw.conversionFactor;
  }
  if (raw.baseQuantity !== undefined) {
    if (!isFinitePos(raw.baseQuantity)) throw new Error(`${ctx}: "baseQuantity" must be > 0.`);
    out.baseQuantity = raw.baseQuantity;
  }
  if (raw.expiryDate !== undefined) {
    if (!isValidOptionalDateStr(raw.expiryDate)) {
      throw new Error(`${ctx}: "expiryDate" must be empty or YYYY-MM-DD.`);
    }
    out.expiryDate = raw.expiryDate;
  }
  if (raw.returnedBaseQty !== undefined) {
    if (!isFiniteNonNeg(raw.returnedBaseQty)) throw new Error(`${ctx}: "returnedBaseQty" must be non-negative.`);
    out.returnedBaseQty = raw.returnedBaseQty;
  }
  if (raw.returnedAmount !== undefined) {
    if (!isWholeMoney(raw.returnedAmount)) throw new Error(`${ctx}: "returnedAmount" must be a non-negative whole integer.`);
    out.returnedAmount = raw.returnedAmount;
  }
  return { status: 'completed', data: out };
}

function sanitizeAndValidateInventoryBatch(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  status: 'active' | 'exhausted' | 'cancelled';
  data?: Record<string, unknown>;
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (typeof raw.status !== 'string' || !VALID_BATCH_STATUS.has(raw.status)) {
    throw new Error(`${ctx}: invalid "status".`);
  }
  if (!isValidId(raw.productId)) {
    throw new Error(`${ctx}: "productId" must be a valid ID.`);
  }
  if (!isValidDateStr(raw.purchaseDate)) {
    throw new Error(`${ctx}: "purchaseDate" must be YYYY-MM-DD.`);
  }
  if (!isFinitePos(raw.initialBaseQty)) {
    throw new Error(`${ctx}: "initialBaseQty" must be > 0.`);
  }
  if (!isFiniteNonNeg(raw.remainingBaseQty) || raw.remainingBaseQty > raw.initialBaseQty) {
    throw new Error(`${ctx}: "remainingBaseQty" must be between 0 and "initialBaseQty".`);
  }
  if (!isFiniteNonNeg(raw.unitCostInBase)) {
    throw new Error(`${ctx}: "unitCostInBase" must be non-negative.`);
  }
  const expiryDate = raw.expiryDate ?? '';
  if (!isValidOptionalDateStr(expiryDate)) {
    throw new Error(`${ctx}: "expiryDate" must be empty or YYYY-MM-DD.`);
  }
  if (raw.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  if (raw.status === 'exhausted' && raw.remainingBaseQty !== 0) {
    throw new Error(`${ctx}: exhausted batch must have "remainingBaseQty" equal to 0.`);
  }

  return {
    status: raw.status as 'active' | 'exhausted',
    data: {
      ownerUid: shopId,
      productId: raw.productId,
      productName: assertBoundedString(raw.productName, 'productName', 1, 180, ctx),
      purchaseId: assertBoundedString(raw.purchaseId, 'purchaseId', 1, 128, ctx),
      purchaseNumber: assertBoundedString(raw.purchaseNumber, 'purchaseNumber', 1, 40, ctx),
      purchaseDate: raw.purchaseDate,
      supplierId: assertBoundedString(raw.supplierId ?? '', 'supplierId', 0, 128, ctx),
      supplierName: assertBoundedString(raw.supplierName ?? '', 'supplierName', 0, 150, ctx),
      initialBaseQty: raw.initialBaseQty,
      remainingBaseQty: raw.remainingBaseQty,
      unitCostInBase: raw.unitCostInBase,
      expiryDate,
      status: 'active', // Always created as active under firestore.rules; finalized to exhausted if needed
    },
  };
}

function sanitizeAndValidateSale(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): { status: 'completed' | 'cancelled'; data?: Record<string, unknown> } {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (typeof raw.status !== 'string' || !VALID_TXN_STATUS.has(raw.status)) {
    throw new Error(`${ctx}: invalid "status".`);
  }
  if (!isValidDateStr(raw.saleDate)) {
    throw new Error(`${ctx}: "saleDate" must be YYYY-MM-DD.`);
  }
  if (typeof raw.paymentMethod !== 'string' || !VALID_PAYMENT_METHODS.has(raw.paymentMethod)) {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash" or "Online".`);
  }
  if (!isWholeMoney(raw.totalAmount)) {
    throw new Error(`${ctx}: "totalAmount" must be a non-negative whole integer.`);
  }
  if (!isFiniteNonNeg(raw.totalCost) || typeof raw.totalProfit !== 'number' || !Number.isFinite(raw.totalProfit)) {
    throw new Error(`${ctx}: invalid "totalCost" or "totalProfit".`);
  }
  if (!isFiniteNonNeg(raw.totalQuantity) || typeof raw.itemCount !== 'number' || raw.itemCount < 1) {
    throw new Error(`${ctx}: invalid "totalQuantity" or "itemCount".`);
  }
  if (raw.status === 'cancelled') {
    return { status: 'cancelled' };
  }
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    saleNumber: assertBoundedString(raw.saleNumber, 'saleNumber', 1, 40, ctx),
    saleDate: raw.saleDate,
    paymentMethod: raw.paymentMethod,
    totalAmount: raw.totalAmount,
    totalCost: raw.totalCost,
    totalProfit: raw.totalProfit,
    totalQuantity: raw.totalQuantity,
    itemCount: raw.itemCount,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
    status: 'completed',
  };
  if (raw.saleDateTime !== undefined) {
    out.saleDateTime = assertBoundedString(raw.saleDateTime, 'saleDateTime', 0, 30, ctx);
  }
  if (raw.saleType !== undefined) {
    if (typeof raw.saleType !== 'string' || !VALID_SALE_TYPES.has(raw.saleType)) {
      throw new Error(`${ctx}: "saleType" must be "retail" or "wholesale".`);
    }
    out.saleType = raw.saleType;
  }
  if (raw.customerId !== undefined && raw.customerId !== '') {
    if (!isValidId(raw.customerId)) {
      throw new Error(`${ctx}: invalid "customerId".`);
    }
    out.customerId = raw.customerId;
  }
  if (raw.customerName !== undefined) {
    out.customerName = assertBoundedString(raw.customerName, 'customerName', 0, 150, ctx);
  }
  if (raw.amountPaid !== undefined) {
    if (!isWholeMoney(raw.amountPaid)) {
      throw new Error(`${ctx}: "amountPaid" must be a non-negative whole integer.`);
    }
    out.amountPaid = raw.amountPaid;
  }
  if (raw.balanceDue !== undefined) {
    if (!isWholeMoney(raw.balanceDue)) {
      throw new Error(`${ctx}: "balanceDue" must be a non-negative whole integer.`);
    }
    out.balanceDue = raw.balanceDue;
  }
  if (raw.paymentStatus !== undefined) {
    if (
      typeof raw.paymentStatus !== 'string' ||
      !VALID_SALE_PAYMENT_STATUSES.has(raw.paymentStatus)
    ) {
      throw new Error(`${ctx}: invalid "paymentStatus".`);
    }
    out.paymentStatus = raw.paymentStatus;
  }
  if (raw.creditApplied !== undefined) {
    if (!isWholeMoney(raw.creditApplied)) {
      throw new Error(`${ctx}: "creditApplied" must be a non-negative whole integer.`);
    }
    out.creditApplied = raw.creditApplied;
  }
  if (raw.appliedCustomerCreditIds !== undefined) {
    if (
      !Array.isArray(raw.appliedCustomerCreditIds) ||
      raw.appliedCustomerCreditIds.length > 50 ||
      raw.appliedCustomerCreditIds.some((id) => typeof id !== 'string')
    ) {
      throw new Error(`${ctx}: "appliedCustomerCreditIds" must be an array of at most 50 IDs.`);
    }
    out.appliedCustomerCreditIds = raw.appliedCustomerCreditIds;
  }
  if (raw.returnedAmount !== undefined) {
    if (!isWholeMoney(raw.returnedAmount)) {
      throw new Error(`${ctx}: "returnedAmount" must be a non-negative whole integer.`);
    }
    out.returnedAmount = raw.returnedAmount;
  }
  if (raw.returnedCost !== undefined) {
    if (!isFiniteNonNeg(raw.returnedCost)) {
      throw new Error(`${ctx}: "returnedCost" must be non-negative.`);
    }
    out.returnedCost = raw.returnedCost;
  }
  if (raw.returnedDamagedCost !== undefined) {
    if (!isFiniteNonNeg(raw.returnedDamagedCost)) {
      throw new Error(`${ctx}: "returnedDamagedCost" must be non-negative.`);
    }
    out.returnedDamagedCost = raw.returnedDamagedCost;
  }
  if (raw.returnedProfit !== undefined) {
    if (typeof raw.returnedProfit !== 'number' || !Number.isFinite(raw.returnedProfit)) {
      throw new Error(`${ctx}: "returnedProfit" must be a finite number.`);
    }
    out.returnedProfit = raw.returnedProfit;
  }
  if (raw.returnedQuantity !== undefined) {
    if (!isFiniteNonNeg(raw.returnedQuantity)) {
      throw new Error(`${ctx}: "returnedQuantity" must be non-negative.`);
    }
    out.returnedQuantity = raw.returnedQuantity;
  }
  if (raw.returnedDueReduced !== undefined) {
    if (!isWholeMoney(raw.returnedDueReduced)) {
      throw new Error(`${ctx}: "returnedDueReduced" must be a non-negative whole integer.`);
    }
    out.returnedDueReduced = raw.returnedDueReduced;
  }
  if (raw.cashRefunded !== undefined) {
    if (!isWholeMoney(raw.cashRefunded)) {
      throw new Error(`${ctx}: "cashRefunded" must be a non-negative whole integer.`);
    }
    out.cashRefunded = raw.cashRefunded;
  }
  if (raw.creditIssued !== undefined) {
    if (!isWholeMoney(raw.creditIssued)) {
      throw new Error(`${ctx}: "creditIssued" must be a non-negative whole integer.`);
    }
    out.creditIssued = raw.creditIssued;
  }
  if (raw.staffId !== undefined) {
    out.staffId = assertBoundedString(raw.staffId, 'staffId', 0, 128, ctx);
  }
  if (raw.staffName !== undefined) {
    out.staffName = assertBoundedString(raw.staffName, 'staffName', 0, 120, ctx);
  }
  if (raw.recordedByRole !== undefined) {
    if (
      raw.recordedByRole !== 'owner' &&
      raw.recordedByRole !== 'staff' &&
      raw.recordedByRole !== 'website'
    ) {
      throw new Error(`${ctx}: invalid "recordedByRole".`);
    }
    out.recordedByRole = raw.recordedByRole;
  }
  if (raw.customerWhatsapp !== undefined && raw.customerWhatsapp !== null) {
    out.customerWhatsapp = assertBoundedString(raw.customerWhatsapp, 'customerWhatsapp', 0, 32, ctx);
  }
  if (raw.customerWhatsappNormalized !== undefined && raw.customerWhatsappNormalized !== null) {
    out.customerWhatsappNormalized = assertBoundedString(
      raw.customerWhatsappNormalized,
      'customerWhatsappNormalized',
      0,
      32,
      ctx
    );
  }
  return { status: 'completed', data: out };
}

function sanitizeAndValidateSaleItem(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  status: 'completed' | 'cancelled';
  data?: Record<string, unknown>;
  allocationBatchIds: string[];
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (typeof raw.status !== 'string' || !VALID_TXN_STATUS.has(raw.status)) {
    throw new Error(`${ctx}: invalid "status".`);
  }
  if (!isValidId(raw.saleId) || !isValidId(raw.productId)) {
    throw new Error(`${ctx}: invalid "saleId" or "productId".`);
  }
  if (!isValidDateStr(raw.saleDate)) {
    throw new Error(`${ctx}: "saleDate" must be YYYY-MM-DD.`);
  }
  if (!isFinitePos(raw.quantity)) {
    throw new Error(`${ctx}: "quantity" must be > 0.`);
  }
  if (!isWholeMoney(raw.salePricePerUnit) || !isWholeMoney(raw.lineTotal)) {
    throw new Error(`${ctx}: "salePricePerUnit" and "lineTotal" must be whole non-negative integers.`);
  }
  if (
    !isFiniteNonNeg(raw.purchasePriceAtSale) ||
    !isFiniteNonNeg(raw.lineCost) ||
    typeof raw.lineProfit !== 'number' ||
    !Number.isFinite(raw.lineProfit)
  ) {
    throw new Error(`${ctx}: invalid cost/profit numbers.`);
  }

  const allocationBatchIds: string[] = [];
  if (raw.batchAllocations !== undefined) {
    if (!Array.isArray(raw.batchAllocations) || raw.batchAllocations.length > 50) {
      throw new Error(`${ctx}: "batchAllocations" must be an array of at most 50 entries.`);
    }
    for (let i = 0; i < raw.batchAllocations.length; i += 1) {
      const alloc = raw.batchAllocations[i];
      if (
        !isPlainObject(alloc) ||
        !isValidId(alloc.batchId) ||
        !isFinitePos(alloc.consumedBaseQty) ||
        !isFiniteNonNeg(alloc.unitCostInBase)
      ) {
        throw new Error(`${ctx}: invalid "batchAllocations[${i}]" entry.`);
      }
      allocationBatchIds.push(alloc.batchId);
    }
  }

  if (raw.status === 'cancelled') {
    return { status: 'cancelled', allocationBatchIds };
  }

  const out: Record<string, unknown> = {
    ownerUid: shopId,
    saleId: raw.saleId,
    saleDate: raw.saleDate,
    productId: raw.productId,
    productName: assertBoundedString(raw.productName, 'productName', 1, 180, ctx),
    categoryId: assertBoundedString(raw.categoryId ?? '', 'categoryId', 0, 128, ctx),
    categoryName: assertBoundedString(raw.categoryName ?? '', 'categoryName', 0, 100, ctx),
    brandId: assertBoundedString(raw.brandId ?? '', 'brandId', 0, 128, ctx),
    brandName: assertBoundedString(raw.brandName ?? '', 'brandName', 0, 100, ctx),
    quantity: raw.quantity,
    salePricePerUnit: raw.salePricePerUnit,
    purchasePriceAtSale: raw.purchasePriceAtSale,
    lineTotal: raw.lineTotal,
    lineCost: raw.lineCost,
    lineProfit: raw.lineProfit,
    status: 'completed',
  };
  if (raw.unitName !== undefined) {
    out.unitName = assertBoundedString(raw.unitName, 'unitName', 0, 40, ctx);
  }
  if (raw.unitQuantity !== undefined) {
    if (!isFinitePos(raw.unitQuantity)) throw new Error(`${ctx}: "unitQuantity" must be > 0.`);
    out.unitQuantity = raw.unitQuantity;
  }
  if (raw.conversionFactor !== undefined) {
    if (!isFinitePos(raw.conversionFactor)) throw new Error(`${ctx}: "conversionFactor" must be > 0.`);
    out.conversionFactor = raw.conversionFactor;
  }
  if (raw.baseQuantity !== undefined) {
    if (!isFinitePos(raw.baseQuantity)) throw new Error(`${ctx}: "baseQuantity" must be > 0.`);
    out.baseQuantity = raw.baseQuantity;
  }
  if (raw.batchAllocations !== undefined) {
    out.batchAllocations = (raw.batchAllocations as Array<Record<string, unknown>>).map((a) => ({
      batchId: a.batchId,
      consumedBaseQty: a.consumedBaseQty,
      unitCostInBase: a.unitCostInBase,
    }));
  }
  if (raw.saleType !== undefined) {
    if (typeof raw.saleType !== 'string' || !VALID_SALE_TYPES.has(raw.saleType)) {
      throw new Error(`${ctx}: "saleType" must be "retail" or "wholesale".`);
    }
    out.saleType = raw.saleType;
  }
  if (raw.returnedBaseQty !== undefined) {
    if (!isFiniteNonNeg(raw.returnedBaseQty)) {
      throw new Error(`${ctx}: "returnedBaseQty" must be non-negative.`);
    }
    out.returnedBaseQty = raw.returnedBaseQty;
  }
  if (raw.returnedSaleableBaseQty !== undefined) {
    if (!isFiniteNonNeg(raw.returnedSaleableBaseQty)) {
      throw new Error(`${ctx}: "returnedSaleableBaseQty" must be non-negative.`);
    }
    out.returnedSaleableBaseQty = raw.returnedSaleableBaseQty;
  }
  if (raw.returnedDamagedBaseQty !== undefined) {
    if (!isFiniteNonNeg(raw.returnedDamagedBaseQty)) {
      throw new Error(`${ctx}: "returnedDamagedBaseQty" must be non-negative.`);
    }
    out.returnedDamagedBaseQty = raw.returnedDamagedBaseQty;
  }
  if (raw.returnedAmount !== undefined) {
    if (!isWholeMoney(raw.returnedAmount)) {
      throw new Error(`${ctx}: "returnedAmount" must be a non-negative whole integer.`);
    }
    out.returnedAmount = raw.returnedAmount;
  }
  if (raw.staffId !== undefined) {
    out.staffId = assertBoundedString(raw.staffId, 'staffId', 0, 128, ctx);
  }
  if (raw.staffName !== undefined) {
    out.staffName = assertBoundedString(raw.staffName, 'staffName', 0, 120, ctx);
  }
  return { status: 'completed', data: out, allocationBatchIds };
}

function sanitizeAndValidateExpense(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isFinitePos(raw.amount) || !isWholeMoney(raw.amount)) {
    throw new Error(`${ctx}: "amount" must be a positive whole integer.`);
  }
  if (!isValidDateStr(raw.expenseDate)) {
    throw new Error(`${ctx}: "expenseDate" must be YYYY-MM-DD.`);
  }
  if (typeof raw.paymentMethod !== 'string' || !VALID_PAYMENT_METHODS.has(raw.paymentMethod)) {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash" or "Online".`);
  }
  return {
    ownerUid: shopId,
    title: assertBoundedString(raw.title, 'title', 1, 150, ctx),
    categoryId: assertBoundedString(raw.categoryId ?? '', 'categoryId', 0, 128, ctx),
    categoryName: assertBoundedString(raw.categoryName, 'categoryName', 1, 100, ctx),
    amount: raw.amount,
    expenseDate: raw.expenseDate,
    paymentMethod: raw.paymentMethod,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
  };
}

function sanitizeAndValidateStockMovement(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidId(raw.productId)) {
    throw new Error(`${ctx}: invalid "productId".`);
  }
  if (!isValidDateStr(raw.movementDate)) {
    throw new Error(`${ctx}: "movementDate" must be YYYY-MM-DD.`);
  }
  if (typeof raw.movementType !== 'string' || !VALID_MOVEMENT_TYPES.has(raw.movementType)) {
    throw new Error(`${ctx}: invalid "movementType".`);
  }
  if (
    typeof raw.quantityChange !== 'number' ||
    !Number.isFinite(raw.quantityChange) ||
    !isFiniteNonNeg(raw.previousStock) ||
    !isFiniteNonNeg(raw.newStock)
  ) {
    throw new Error(`${ctx}: invalid movement stock quantities.`);
  }
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    productId: raw.productId,
    productName: assertBoundedString(raw.productName, 'productName', 1, 180, ctx),
    movementDate: raw.movementDate,
    movementType: raw.movementType,
    quantityChange: raw.quantityChange,
    previousStock: raw.previousStock,
    newStock: raw.newStock,
    referenceId: assertBoundedString(raw.referenceId ?? '', 'referenceId', 0, 128, ctx),
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
  };
  if (raw.unitName !== undefined) {
    out.unitName = assertBoundedString(raw.unitName, 'unitName', 0, 40, ctx);
  }
  if (raw.unitQuantity !== undefined) {
    if (!isFinitePos(raw.unitQuantity)) throw new Error(`${ctx}: "unitQuantity" must be > 0.`);
    out.unitQuantity = raw.unitQuantity;
  }
  if (raw.conversionFactor !== undefined) {
    if (!isFinitePos(raw.conversionFactor)) throw new Error(`${ctx}: "conversionFactor" must be > 0.`);
    out.conversionFactor = raw.conversionFactor;
  }
  if (raw.baseQuantity !== undefined) {
    if (!isFinitePos(raw.baseQuantity)) throw new Error(`${ctx}: "baseQuantity" must be > 0.`);
    out.baseQuantity = raw.baseQuantity;
  }
  if (raw.unitCost !== undefined) {
    if (!isFiniteNonNeg(raw.unitCost)) throw new Error(`${ctx}: "unitCost" must be non-negative.`);
    out.unitCost = raw.unitCost;
  }
  if (raw.totalCost !== undefined) {
    if (!isFiniteNonNeg(raw.totalCost)) throw new Error(`${ctx}: "totalCost" must be non-negative.`);
    out.totalCost = raw.totalCost;
  }
  return out;
}

function sanitizeAndValidateStockAdjustment(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidId(raw.productId)) {
    throw new Error(`${ctx}: invalid "productId".`);
  }
  if (!isValidDateStr(raw.adjustmentDate)) {
    throw new Error(`${ctx}: "adjustmentDate" must be YYYY-MM-DD.`);
  }
  if (typeof raw.adjustmentType !== 'string' || !VALID_ADJUSTMENT_TYPES.has(raw.adjustmentType)) {
    throw new Error(`${ctx}: invalid "adjustmentType".`);
  }
  if (
    !isFinitePos(raw.quantity) ||
    !isFiniteNonNeg(raw.previousStock) ||
    !isFiniteNonNeg(raw.newStock)
  ) {
    throw new Error(`${ctx}: invalid adjustment quantities.`);
  }
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    productId: raw.productId,
    productName: assertBoundedString(raw.productName, 'productName', 1, 180, ctx),
    adjustmentDate: raw.adjustmentDate,
    adjustmentType: raw.adjustmentType,
    quantity: raw.quantity,
    reason: assertBoundedString(raw.reason, 'reason', 1, 200, ctx),
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
    previousStock: raw.previousStock,
    newStock: raw.newStock,
  };
  if (raw.unitName !== undefined) {
    out.unitName = assertBoundedString(raw.unitName, 'unitName', 0, 40, ctx);
  }
  if (raw.unitQuantity !== undefined) {
    if (!isFinitePos(raw.unitQuantity)) throw new Error(`${ctx}: "unitQuantity" must be > 0.`);
    out.unitQuantity = raw.unitQuantity;
  }
  if (raw.conversionFactor !== undefined) {
    if (!isFinitePos(raw.conversionFactor)) throw new Error(`${ctx}: "conversionFactor" must be > 0.`);
    out.conversionFactor = raw.conversionFactor;
  }
  if (raw.baseQuantity !== undefined) {
    if (!isFinitePos(raw.baseQuantity)) throw new Error(`${ctx}: "baseQuantity" must be > 0.`);
    out.baseQuantity = raw.baseQuantity;
  }
  if (raw.unitCost !== undefined) {
    if (!isFiniteNonNeg(raw.unitCost)) throw new Error(`${ctx}: "unitCost" must be non-negative.`);
    out.unitCost = raw.unitCost;
  }
  if (raw.totalCost !== undefined) {
    if (!isFiniteNonNeg(raw.totalCost)) throw new Error(`${ctx}: "totalCost" must be non-negative.`);
    out.totalCost = raw.totalCost;
  }
  if (raw.batchAllocations !== undefined) {
    if (!Array.isArray(raw.batchAllocations) || raw.batchAllocations.length > 50) {
      throw new Error(`${ctx}: "batchAllocations" must be an array of at most 50 entries.`);
    }
    out.batchAllocations = (raw.batchAllocations as Array<Record<string, unknown>>).map((a, i) => {
      if (
        !isPlainObject(a) ||
        !isValidId(a.batchId) ||
        !isFinitePos(a.consumedBaseQty) ||
        !isFiniteNonNeg(a.unitCostInBase)
      ) {
        throw new Error(`${ctx}: invalid "batchAllocations[${i}]" entry.`);
      }
      return {
        batchId: a.batchId,
        consumedBaseQty: a.consumedBaseQty,
        unitCostInBase: a.unitCostInBase,
      };
    });
  }
  return out;
}

function sanitizeAndValidatePurchaseReturn(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  data: Record<string, unknown>;
  referencedProductIds: string[];
  referencedBatchIds: string[];
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidDateStr(raw.returnDate)) {
    throw new Error(`${ctx}: "returnDate" must be YYYY-MM-DD.`);
  }
  if (!isValidId(raw.purchaseId) || !isValidId(raw.supplierId)) {
    throw new Error(`${ctx}: invalid "purchaseId" or "supplierId".`);
  }
  if (typeof raw.refundMethod !== 'string' || !VALID_RETURN_REFUND_METHODS.has(raw.refundMethod)) {
    throw new Error(`${ctx}: invalid "refundMethod".`);
  }
  if (typeof raw.paymentMethod !== 'string' || !VALID_PAYMENT_METHODS.has(raw.paymentMethod)) {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash" or "Online".`);
  }
  if (
    !isWholeMoney(raw.totalReturnAmount) ||
    raw.totalReturnAmount <= 0 ||
    !isWholeMoney(raw.payableReductionAmount) ||
    !isWholeMoney(raw.cashRefundAmount) ||
    !isWholeMoney(raw.supplierCreditAmount) ||
    raw.payableReductionAmount + raw.cashRefundAmount + raw.supplierCreditAmount !== raw.totalReturnAmount
  ) {
    throw new Error(`${ctx}: invalid purchase return refund breakdown amounts.`);
  }
  if (!isFinitePos(raw.totalBaseQuantity) || typeof raw.itemCount !== 'number' || raw.itemCount < 1) {
    throw new Error(`${ctx}: invalid "totalBaseQuantity" or "itemCount".`);
  }
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > 100) {
    throw new Error(`${ctx}: "items" must be an array of 1 to 100 entries.`);
  }
  const referencedProductIds: string[] = [];
  const referencedBatchIds: string[] = [];
  const cleanItems = raw.items.map((item, idx) => {
    if (!isPlainObject(item) || !isValidId(item.productId)) {
      throw new Error(`${ctx}.items[${idx}]: invalid item.`);
    }
    referencedProductIds.push(item.productId);
    if (typeof item.batchId === 'string' && item.batchId) {
      referencedBatchIds.push(item.batchId);
    }
    return { ...item };
  });

  const out: Record<string, unknown> = {
    ownerUid: shopId,
    returnNumber: assertBoundedString(raw.returnNumber, 'returnNumber', 1, 40, ctx),
    returnDate: raw.returnDate,
    purchaseId: raw.purchaseId,
    purchaseNumber: assertBoundedString(raw.purchaseNumber, 'purchaseNumber', 1, 40, ctx),
    supplierId: raw.supplierId,
    supplierName: assertBoundedString(raw.supplierName, 'supplierName', 1, 150, ctx),
    refundMethod: raw.refundMethod,
    paymentMethod: raw.paymentMethod,
    totalReturnAmount: raw.totalReturnAmount,
    payableReductionAmount: raw.payableReductionAmount,
    cashRefundAmount: raw.cashRefundAmount,
    supplierCreditAmount: raw.supplierCreditAmount,
    totalBaseQuantity: raw.totalBaseQuantity,
    itemCount: raw.itemCount,
    items: cleanItems,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
    status: 'completed',
  };
  if (raw.supplierCreditId !== undefined && raw.supplierCreditId !== '') {
    if (!isValidId(raw.supplierCreditId)) {
      throw new Error(`${ctx}: invalid "supplierCreditId".`);
    }
    out.supplierCreditId = raw.supplierCreditId;
  }
  return { data: out, referencedProductIds, referencedBatchIds };
}

function sanitizeAndValidateSupplierCredit(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  status: 'available' | 'partial' | 'exhausted';
  data: Record<string, unknown>;
  finalState?: {
    remainingAmount: number;
    usedAmount: number;
    status: 'partial' | 'exhausted';
    appliedPurchaseIds: string[];
  };
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidDateStr(raw.creditDate)) {
    throw new Error(`${ctx}: "creditDate" must be YYYY-MM-DD.`);
  }
  if (!isValidId(raw.supplierId) || !isValidId(raw.sourceReturnId) || !isValidId(raw.sourcePurchaseId)) {
    throw new Error(`${ctx}: invalid "supplierId", "sourceReturnId", or "sourcePurchaseId".`);
  }
  if (typeof raw.status !== 'string' || !VALID_SUPPLIER_CREDIT_STATUSES.has(raw.status)) {
    throw new Error(`${ctx}: invalid supplier credit status.`);
  }
  if (
    !isWholeMoney(raw.originalAmount) ||
    raw.originalAmount <= 0 ||
    !isWholeMoney(raw.remainingAmount) ||
    !isWholeMoney(raw.usedAmount) ||
    raw.remainingAmount + raw.usedAmount !== raw.originalAmount
  ) {
    throw new Error(`${ctx}: invalid supplier credit amounts.`);
  }
  const appliedPurchaseIds = Array.isArray(raw.appliedPurchaseIds)
    ? raw.appliedPurchaseIds.map((id) => {
        if (typeof id !== 'string') throw new Error(`${ctx}: invalid "appliedPurchaseIds" entry.`);
        return id;
      })
    : [];

  const status = raw.status as 'available' | 'partial' | 'exhausted';
  const baseData: Record<string, unknown> = {
    ownerUid: shopId,
    creditNumber: assertBoundedString(raw.creditNumber, 'creditNumber', 1, 40, ctx),
    creditDate: raw.creditDate,
    supplierId: raw.supplierId,
    supplierName: assertBoundedString(raw.supplierName, 'supplierName', 1, 150, ctx),
    sourceReturnId: raw.sourceReturnId,
    sourceReturnNumber: assertBoundedString(raw.sourceReturnNumber, 'sourceReturnNumber', 1, 40, ctx),
    sourcePurchaseId: raw.sourcePurchaseId,
    sourcePurchaseNumber: assertBoundedString(raw.sourcePurchaseNumber, 'sourcePurchaseNumber', 1, 40, ctx),
    originalAmount: raw.originalAmount,
    remainingAmount: raw.originalAmount,
    usedAmount: 0,
    status: 'available',
    appliedPurchaseIds: [],
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
  };

  if (status === 'partial' || status === 'exhausted') {
    return {
      status,
      data: baseData,
      finalState: {
        remainingAmount: raw.remainingAmount,
        usedAmount: raw.usedAmount,
        status,
        appliedPurchaseIds,
      },
    };
  }
  return { status, data: baseData };
}

function sanitizeAndValidateOwnerWithdrawal(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  data: Record<string, unknown>;
  allocationBatchIds: string[];
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidId(raw.productId)) {
    throw new Error(`${ctx}: invalid "productId".`);
  }
  if (!isValidDateStr(raw.withdrawalDate)) {
    throw new Error(`${ctx}: "withdrawalDate" must be YYYY-MM-DD.`);
  }
  if (
    !isFinitePos(raw.quantity) ||
    !isFinitePos(raw.unitQuantity) ||
    !isFinitePos(raw.conversionFactor) ||
    !isFinitePos(raw.baseQuantity) ||
    !isFiniteNonNeg(raw.unitCost) ||
    !isFiniteNonNeg(raw.totalCost) ||
    !isFiniteNonNeg(raw.previousStock) ||
    !isFiniteNonNeg(raw.newStock) ||
    raw.newStock > raw.previousStock
  ) {
    throw new Error(`${ctx}: invalid owner withdrawal quantities or cost.`);
  }
  if (!Array.isArray(raw.batchAllocations) || raw.batchAllocations.length > 50) {
    throw new Error(`${ctx}: "batchAllocations" must be an array of at most 50 entries.`);
  }
  const allocationBatchIds: string[] = [];
  const batchAllocations = raw.batchAllocations.map((a, i) => {
    if (
      !isPlainObject(a) ||
      !isValidId(a.batchId) ||
      !isFinitePos(a.consumedBaseQty) ||
      !isFiniteNonNeg(a.unitCostInBase)
    ) {
      throw new Error(`${ctx}: invalid "batchAllocations[${i}]" entry.`);
    }
    allocationBatchIds.push(a.batchId);
    return {
      batchId: a.batchId,
      consumedBaseQty: a.consumedBaseQty,
      unitCostInBase: a.unitCostInBase,
    };
  });

  return {
    data: {
      ownerUid: shopId,
      withdrawalNumber: assertBoundedString(raw.withdrawalNumber, 'withdrawalNumber', 1, 40, ctx),
      withdrawalDate: raw.withdrawalDate,
      productId: raw.productId,
      productName: assertBoundedString(raw.productName, 'productName', 1, 180, ctx),
      quantity: raw.quantity,
      unitName: assertBoundedString(raw.unitName, 'unitName', 1, 40, ctx),
      unitQuantity: raw.unitQuantity,
      conversionFactor: raw.conversionFactor,
      baseQuantity: raw.baseQuantity,
      unitCost: raw.unitCost,
      totalCost: raw.totalCost,
      batchAllocations,
      withdrawnBy: assertBoundedString(raw.withdrawnBy ?? '', 'withdrawnBy', 0, 120, ctx),
      reason: assertBoundedString(raw.reason, 'reason', 1, 200, ctx),
      notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
      previousStock: raw.previousStock,
      newStock: raw.newStock,
    },
    allocationBatchIds,
  };
}

function sanitizeAndValidateCustomer(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isWholeMoney(raw.totalBilled)) {
    throw new Error(`${ctx}: "totalBilled" must be a non-negative whole integer.`);
  }
  if (!isWholeMoney(raw.totalPaid)) {
    throw new Error(`${ctx}: "totalPaid" must be a non-negative whole integer.`);
  }
  if (!isWholeMoney(raw.outstandingBalance)) {
    throw new Error(`${ctx}: "outstandingBalance" must be a non-negative whole integer.`);
  }
  const phone = assertBoundedString(raw.phone ?? '', 'phone', 0, 40, ctx);
  const out: Record<string, unknown> = {
    ownerUid: shopId,
    name: assertBoundedString(raw.name, 'name', 1, 150, ctx),
    phone,
    address: assertBoundedString(raw.address ?? '', 'address', 0, 300, ctx),
    totalBilled: raw.totalBilled,
    totalPaid: raw.totalPaid,
    outstandingBalance: raw.outstandingBalance,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
    isActive: typeof raw.isActive === 'boolean' ? raw.isActive : true,
  };
  if (raw.phoneNormalized !== undefined) {
    out.phoneNormalized = assertBoundedString(raw.phoneNormalized, 'phoneNormalized', 0, 30, ctx);
  } else if (phone) {
    const normalized = normalizeCustomerWhatsapp(phone);
    if (normalized) {
      out.phoneNormalized = normalized.slice(0, 30);
    }
  }
  if (raw.creditLimit !== undefined) {
    if (!isWholeMoney(raw.creditLimit)) {
      throw new Error(`${ctx}: "creditLimit" must be a non-negative whole integer.`);
    }
    if (raw.creditLimit > 0) {
      out.creditLimit = raw.creditLimit;
    }
  }
  if (raw.creditBalance !== undefined) {
    if (!isWholeMoney(raw.creditBalance)) {
      throw new Error(`${ctx}: "creditBalance" must be a non-negative whole integer.`);
    }
    out.creditBalance = raw.creditBalance;
  }
  if (raw.totalReturned !== undefined) {
    if (!isWholeMoney(raw.totalReturned)) {
      throw new Error(`${ctx}: "totalReturned" must be a non-negative whole integer.`);
    }
    out.totalReturned = raw.totalReturned;
  }
  if (raw.totalRefundedCash !== undefined) {
    if (!isWholeMoney(raw.totalRefundedCash)) {
      throw new Error(`${ctx}: "totalRefundedCash" must be a non-negative whole integer.`);
    }
    out.totalRefundedCash = raw.totalRefundedCash;
  }
  if (raw.totalCreditIssued !== undefined) {
    if (!isWholeMoney(raw.totalCreditIssued)) {
      throw new Error(`${ctx}: "totalCreditIssued" must be a non-negative whole integer.`);
    }
    out.totalCreditIssued = raw.totalCreditIssued;
  }
  if (raw.totalCreditApplied !== undefined) {
    if (!isWholeMoney(raw.totalCreditApplied)) {
      throw new Error(`${ctx}: "totalCreditApplied" must be a non-negative whole integer.`);
    }
    out.totalCreditApplied = raw.totalCreditApplied;
  }
  return out;
}

function sanitizeAndValidateSaleReturn(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  data: Record<string, unknown>;
  referencedSaleId: string;
  referencedCustomerId: string;
  referencedProductIds: string[];
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidDateStr(raw.returnDate) || !isValidDateStr(raw.saleDate)) {
    throw new Error(`${ctx}: "returnDate" and "saleDate" must be YYYY-MM-DD.`);
  }
  if (!isValidId(raw.saleId)) {
    throw new Error(`${ctx}: invalid "saleId".`);
  }
  if (
    typeof raw.refundMethod !== 'string' ||
    !VALID_SALE_RETURN_REFUND_METHODS.has(raw.refundMethod)
  ) {
    throw new Error(`${ctx}: invalid "refundMethod".`);
  }
  if (typeof raw.paymentMethod !== 'string' || !VALID_PAYMENT_METHODS.has(raw.paymentMethod)) {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash" or "Online".`);
  }
  if (
    !isWholeMoney(raw.totalReturnAmount) ||
    raw.totalReturnAmount <= 0 ||
    !isWholeMoney(raw.dueReductionAmount) ||
    !isWholeMoney(raw.cashRefundAmount) ||
    !isWholeMoney(raw.customerCreditAmount) ||
    raw.dueReductionAmount + raw.cashRefundAmount + raw.customerCreditAmount !==
      raw.totalReturnAmount
  ) {
    throw new Error(`${ctx}: invalid sale return refund breakdown amounts.`);
  }
  if (
    !isFinitePos(raw.totalBaseQuantity) ||
    !isFiniteNonNeg(raw.saleableBaseQuantity) ||
    !isFiniteNonNeg(raw.damagedBaseQuantity) ||
    Math.abs(raw.saleableBaseQuantity + raw.damagedBaseQuantity - raw.totalBaseQuantity) > 0.0001
  ) {
    throw new Error(`${ctx}: invalid saleable/damaged base quantities.`);
  }
  if (!isFiniteNonNeg(raw.totalCostRestored) || !isFiniteNonNeg(raw.totalDamagedCost)) {
    throw new Error(`${ctx}: invalid return cost totals.`);
  }
  if (typeof raw.itemCount !== 'number' || raw.itemCount < 1 || raw.itemCount > 100) {
    throw new Error(`${ctx}: invalid "itemCount".`);
  }
  if (!Array.isArray(raw.items) || raw.items.length < 1 || raw.items.length > 100) {
    throw new Error(`${ctx}: "items" must be an array of 1 to 100 entries.`);
  }
  const referencedProductIds: string[] = [];
  const cleanItems = raw.items.map((item, idx) => {
    if (!isPlainObject(item) || !isValidId(item.productId)) {
      throw new Error(`${ctx}.items[${idx}]: invalid item.`);
    }
    referencedProductIds.push(item.productId);
    return { ...item };
  });

  const out: Record<string, unknown> = {
    ownerUid: shopId,
    returnNumber: assertBoundedString(raw.returnNumber, 'returnNumber', 1, 40, ctx),
    returnDate: raw.returnDate,
    saleId: raw.saleId,
    saleNumber: assertBoundedString(raw.saleNumber, 'saleNumber', 1, 40, ctx),
    saleDate: raw.saleDate,
    refundMethod: raw.refundMethod,
    paymentMethod: raw.paymentMethod,
    totalReturnAmount: raw.totalReturnAmount,
    dueReductionAmount: raw.dueReductionAmount,
    cashRefundAmount: raw.cashRefundAmount,
    customerCreditAmount: raw.customerCreditAmount,
    totalBaseQuantity: raw.totalBaseQuantity,
    saleableBaseQuantity: raw.saleableBaseQuantity,
    damagedBaseQuantity: raw.damagedBaseQuantity,
    totalCostRestored: raw.totalCostRestored,
    totalDamagedCost: raw.totalDamagedCost,
    itemCount: raw.itemCount,
    items: cleanItems,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
    status: 'completed',
  };

  if (raw.saleType !== undefined) {
    if (typeof raw.saleType !== 'string' || !VALID_SALE_TYPES.has(raw.saleType)) {
      throw new Error(`${ctx}: "saleType" must be "retail" or "wholesale".`);
    }
    out.saleType = raw.saleType;
  }
  let referencedCustomerId = '';
  if (raw.customerId !== undefined && raw.customerId !== '') {
    if (!isValidId(raw.customerId)) {
      throw new Error(`${ctx}: invalid "customerId".`);
    }
    out.customerId = raw.customerId;
    referencedCustomerId = raw.customerId;
  }
  if (raw.customerName !== undefined) {
    out.customerName = assertBoundedString(raw.customerName, 'customerName', 0, 150, ctx);
  }
  if (raw.customerWhatsapp !== undefined && raw.customerWhatsapp !== null) {
    out.customerWhatsapp = assertBoundedString(raw.customerWhatsapp, 'customerWhatsapp', 0, 32, ctx);
  }
  if (raw.customerCreditId !== undefined && raw.customerCreditId !== '') {
    if (!isValidId(raw.customerCreditId)) {
      throw new Error(`${ctx}: invalid "customerCreditId".`);
    }
    out.customerCreditId = raw.customerCreditId;
  }
  if (raw.clientRequestId !== undefined && raw.clientRequestId !== '') {
    out.clientRequestId = assertBoundedString(raw.clientRequestId, 'clientRequestId', 1, 96, ctx);
  }

  return {
    data: out,
    referencedSaleId: raw.saleId,
    referencedCustomerId,
    referencedProductIds,
  };
}

function sanitizeAndValidateCustomerCredit(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  status: 'available' | 'partial' | 'exhausted';
  data: Record<string, unknown>;
  finalState?: {
    remainingAmount: number;
    usedAmount: number;
    status: 'partial' | 'exhausted';
    appliedSaleIds: string[];
    appliedPaymentIds?: string[];
  };
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidDateStr(raw.creditDate)) {
    throw new Error(`${ctx}: "creditDate" must be YYYY-MM-DD.`);
  }
  if (!isValidId(raw.customerId) || !isValidId(raw.sourceReturnId) || !isValidId(raw.sourceSaleId)) {
    throw new Error(`${ctx}: invalid "customerId", "sourceReturnId", or "sourceSaleId".`);
  }
  if (typeof raw.status !== 'string' || !VALID_SUPPLIER_CREDIT_STATUSES.has(raw.status)) {
    throw new Error(`${ctx}: invalid customer credit status.`);
  }
  if (
    !isWholeMoney(raw.originalAmount) ||
    raw.originalAmount <= 0 ||
    !isWholeMoney(raw.remainingAmount) ||
    !isWholeMoney(raw.usedAmount) ||
    raw.remainingAmount + raw.usedAmount !== raw.originalAmount
  ) {
    throw new Error(`${ctx}: invalid customer credit amounts.`);
  }
  const appliedSaleIds = Array.isArray(raw.appliedSaleIds)
    ? raw.appliedSaleIds.map((id) => {
        if (typeof id !== 'string') throw new Error(`${ctx}: invalid "appliedSaleIds" entry.`);
        return id;
      })
    : [];
  const appliedPaymentIds = Array.isArray(raw.appliedPaymentIds)
    ? raw.appliedPaymentIds.map((id) => {
        if (typeof id !== 'string') throw new Error(`${ctx}: invalid "appliedPaymentIds" entry.`);
        return id;
      })
    : undefined;

  const status = raw.status as 'available' | 'partial' | 'exhausted';
  const baseData: Record<string, unknown> = {
    ownerUid: shopId,
    creditNumber: assertBoundedString(raw.creditNumber, 'creditNumber', 1, 40, ctx),
    creditDate: raw.creditDate,
    customerId: raw.customerId,
    customerName: assertBoundedString(raw.customerName, 'customerName', 1, 150, ctx),
    sourceReturnId: raw.sourceReturnId,
    sourceReturnNumber: assertBoundedString(raw.sourceReturnNumber, 'sourceReturnNumber', 1, 40, ctx),
    sourceSaleId: raw.sourceSaleId,
    sourceSaleNumber: assertBoundedString(raw.sourceSaleNumber, 'sourceSaleNumber', 1, 40, ctx),
    originalAmount: raw.originalAmount,
    remainingAmount: raw.originalAmount,
    usedAmount: 0,
    status: 'available',
    appliedSaleIds: [],
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
  };

  if (status === 'partial' || status === 'exhausted') {
    return {
      status,
      data: baseData,
      finalState: {
        remainingAmount: raw.remainingAmount,
        usedAmount: raw.usedAmount,
        status,
        appliedSaleIds,
        ...(appliedPaymentIds ? { appliedPaymentIds } : {}),
      },
    };
  }
  return { status, data: baseData };
}

function sanitizeAndValidateCustomerPayment(
  raw: Record<string, unknown>,
  shopId: string,
  ctx: string
): {
  data: Record<string, unknown>;
  referencedSaleIds: string[];
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (!isValidDateStr(raw.paymentDate)) {
    throw new Error(`${ctx}: "paymentDate" must be YYYY-MM-DD.`);
  }
  if (!isValidId(raw.customerId)) {
    throw new Error(`${ctx}: invalid "customerId".`);
  }
  if (!isFinitePos(raw.amount) || !isWholeMoney(raw.amount)) {
    throw new Error(`${ctx}: "amount" must be a positive whole integer.`);
  }
  if (typeof raw.paymentMethod !== 'string' || !VALID_PAYMENT_METHODS.has(raw.paymentMethod)) {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash" or "Online".`);
  }

  const out: Record<string, unknown> = {
    ownerUid: shopId,
    paymentNumber: assertBoundedString(raw.paymentNumber, 'paymentNumber', 1, 40, ctx),
    paymentDate: raw.paymentDate,
    customerId: raw.customerId,
    customerName: assertBoundedString(raw.customerName, 'customerName', 1, 150, ctx),
    amount: raw.amount,
    paymentMethod: raw.paymentMethod,
    notes: assertBoundedString(raw.notes ?? '', 'notes', 0, 500, ctx),
  };

  const referencedSaleIds: string[] = [];
  if (raw.saleId !== undefined && raw.saleId !== '') {
    if (!isValidId(raw.saleId)) {
      throw new Error(`${ctx}: invalid "saleId".`);
    }
    out.saleId = raw.saleId;
    referencedSaleIds.push(raw.saleId);
  }
  if (raw.saleNumber !== undefined && raw.saleNumber !== '') {
    out.saleNumber = assertBoundedString(raw.saleNumber, 'saleNumber', 1, 40, ctx);
  }
  if (raw.allocations !== undefined) {
    if (!Array.isArray(raw.allocations) || raw.allocations.length > 100) {
      throw new Error(`${ctx}: "allocations" must be an array of at most 100 entries.`);
    }
    out.allocations = (raw.allocations as Array<Record<string, unknown>>).map((a, idx) => {
      if (
        !isPlainObject(a) ||
        !isValidId(a.saleId) ||
        !isFinitePos(a.amountApplied) ||
        !isWholeMoney(a.amountApplied)
      ) {
        throw new Error(`${ctx}: invalid "allocations[${idx}]" entry.`);
      }
      referencedSaleIds.push(a.saleId);
      return {
        saleId: a.saleId,
        saleNumber: assertBoundedString(a.saleNumber, 'saleNumber', 1, 40, `${ctx}.allocations[${idx}]`),
        amountApplied: a.amountApplied,
      };
    });
  }
  if (raw.clientRequestId !== undefined && raw.clientRequestId !== '') {
    out.clientRequestId = assertBoundedString(raw.clientRequestId, 'clientRequestId', 1, 80, ctx);
  }
  if (raw.recordedBy !== undefined && raw.recordedBy !== '') {
    out.recordedBy = assertBoundedString(raw.recordedBy, 'recordedBy', 1, 120, ctx);
  }

  return { data: out, referencedSaleIds };
}

function sanitizeAndValidateWebsiteOrder(
  raw: Record<string, unknown>,
  orderId: string,
  shopId: string,
  ctx: string
): {
  status: string;
  data?: Record<string, unknown>;
  childItems: Array<{ id: string; data: Record<string, unknown> }>;
} {
  assertRecordShopOwnership(raw, shopId, ctx);
  if (raw.shopId !== undefined && raw.shopId !== shopId) {
    throw new Error(`Wrong shop ownership: ${ctx}.shopId belongs to "${String(raw.shopId)}".`);
  }
  if (typeof raw.status !== 'string' || !VALID_WEBSITE_ORDER_STATUSES.has(raw.status)) {
    throw new Error(`${ctx}: invalid "status".`);
  }
  if (
    typeof raw.customerPhone !== 'string' ||
    !WEBSITE_PHONE_REGEX.test(raw.customerPhone)
  ) {
    throw new Error(`${ctx}: invalid "customerPhone".`);
  }
  if (raw.paymentMethod !== 'Cash on Delivery') {
    throw new Error(`${ctx}: "paymentMethod" must be "Cash on Delivery".`);
  }
  if (
    !isWholeMoney(raw.subtotal) ||
    !isWholeMoney(raw.deliveryFee) ||
    !isWholeMoney(raw.totalAmount)
  ) {
    throw new Error(`${ctx}: monetary fields must be whole non-negative integers.`);
  }
  if (
    typeof raw.itemCount !== 'number' ||
    raw.itemCount < 1 ||
    raw.itemCount > 50 ||
    !isFinitePos(raw.totalQuantity) ||
    raw.totalQuantity > 100000
  ) {
    throw new Error(`${ctx}: invalid "itemCount" or "totalQuantity".`);
  }

  if (raw.status !== 'Pending Confirmation') {
    return { status: raw.status, childItems: [] };
  }

  const rawItems = Array.isArray(raw.items) ? raw.items : [];
  if (rawItems.length === 0) {
    return { status: 'MissingItems', childItems: [] };
  }

  const seenItemIds = new Set<string>();
  const childItems: Array<{ id: string; data: Record<string, unknown> }> = [];

  for (let i = 0; i < rawItems.length; i += 1) {
    const it = rawItems[i];
    if (!isPlainObject(it)) {
      throw new Error(`${ctx}.items[${i}] must be an object.`);
    }
    const itemId = it.id !== undefined ? it.id : `item_${i + 1}`;
    if (!isValidId(itemId)) {
      throw new Error(`${ctx}.items[${i}]: invalid item document ID.`);
    }
    if (seenItemIds.has(itemId)) {
      throw new Error(`${ctx}: duplicate website order item ID "${itemId}".`);
    }
    seenItemIds.add(itemId);

    if (it.ownerUid !== undefined && it.ownerUid !== shopId) {
      throw new Error(`Wrong shop ownership: ${ctx}.items[${i}] belongs to another shop.`);
    }
    if (!isValidId(it.productId)) {
      throw new Error(`${ctx}.items[${i}]: invalid "productId".`);
    }
    if (!isFinitePos(it.conversionFactor) || !isFinitePos(it.quantity) || !isFinitePos(it.baseQuantity)) {
      throw new Error(`${ctx}.items[${i}]: invalid quantity or conversionFactor.`);
    }
    if (!isWholeMoney(it.unitPrice) || !isWholeMoney(it.lineTotal)) {
      throw new Error(`${ctx}.items[${i}]: monetary fields must be whole integers.`);
    }

    childItems.push({
      id: itemId,
      data: {
        ownerUid: shopId,
        shopId,
        orderId,
        productId: it.productId,
        productName: assertBoundedString(it.productName, 'productName', 1, 180, `${ctx}.items[${i}]`),
        unitName: assertBoundedString(it.unitName, 'unitName', 1, 40, `${ctx}.items[${i}]`),
        conversionFactor: it.conversionFactor,
        quantity: it.quantity,
        baseQuantity: it.baseQuantity,
        unitPrice: it.unitPrice,
        lineTotal: it.lineTotal,
      },
    });
  }

  return {
    status: 'Pending Confirmation',
    data: {
      ownerUid: shopId,
      shopId,
      orderNumber: assertBoundedString(raw.orderNumber, 'orderNumber', 3, 40, ctx),
      customerName: assertBoundedString(raw.customerName, 'customerName', 2, 120, ctx),
      customerPhone: raw.customerPhone,
      customerAddress: assertBoundedString(raw.customerAddress, 'customerAddress', 5, 400, ctx),
      customerNotes: assertBoundedString(raw.customerNotes ?? '', 'customerNotes', 0, 500, ctx),
      paymentMethod: 'Cash on Delivery',
      status: 'Pending Confirmation',
      itemCount: raw.itemCount,
      totalQuantity: raw.totalQuantity,
      subtotal: raw.subtotal,
      deliveryFee: raw.deliveryFee,
      totalAmount: raw.totalAmount,
    },
    childItems,
  };
}

function sanitizeAndValidateSettings(
  raw: Record<string, unknown>,
  shopId: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, 'settings');
  const expiryAlertDays = Number(raw.expiryAlertDays ?? 30);
  if (!Number.isFinite(expiryAlertDays) || expiryAlertDays < 1 || expiryAlertDays > 365) {
    throw new Error('settings: "expiryAlertDays" must be between 1 and 365.');
  }
  const autoBackupEnabled =
    typeof raw.autoBackupEnabled === 'boolean' ? raw.autoBackupEnabled : true;
  return {
    ownerUid: shopId,
    shopName: assertBoundedString(raw.shopName, 'shopName', 1, 150, 'settings'),
    ownerName: assertBoundedString(raw.ownerName ?? '', 'ownerName', 0, 120, 'settings'),
    phone: assertBoundedString(raw.phone ?? '', 'phone', 0, 40, 'settings'),
    address: assertBoundedString(raw.address ?? '', 'address', 0, 300, 'settings'),
    currency: 'PKR',
    timezone: 'Asia/Karachi',
    dateFormat: 'DD-MM-YYYY',
    language: 'English',
    expiryAlertDays,
    autoBackupEnabled,
    lastBackupAt: assertBoundedString(raw.lastBackupAt ?? '', 'lastBackupAt', 0, 64, 'settings'),
  };
}

function sanitizeAndValidateStorefrontMeta(
  raw: Record<string, unknown>,
  shopId: string
): Record<string, unknown> {
  assertRecordShopOwnership(raw, shopId, 'storefrontMeta');
  return {
    ownerUid: shopId,
    shopName: assertBoundedString(raw.shopName, 'shopName', 1, 150, 'storefrontMeta'),
    phone: assertBoundedString(raw.phone ?? '', 'phone', 0, 40, 'storefrontMeta'),
    address: assertBoundedString(raw.address ?? '', 'address', 0, 300, 'storefrontMeta'),
    currency: 'PKR',
  };
}

async function fetchExistingDocIdsInCollection(
  shopId: string,
  colName: RecoverableArrayCollection,
  candidateIds: string[]
): Promise<string[]> {
  const uniqueIds = Array.from(new Set(candidateIds.filter(Boolean)));
  if (uniqueIds.length === 0) return [];
  const existingIds: string[] = [];
  const colRef = collection(db, 'shops', shopId, colName);

  for (let i = 0; i < uniqueIds.length; i += EXISTING_CHECK_CHUNK_SIZE) {
    const chunk = uniqueIds.slice(i, i + EXISTING_CHECK_CHUNK_SIZE);
    const snap = await getDocs(
      query(colRef, where('ownerUid', '==', shopId), where(documentId(), 'in', chunk))
    );
    for (const d of snap.docs) {
      existingIds.push(d.id);
    }
  }
  return existingIds;
}

async function singletonDocExists(
  shopId: string,
  subcollection: 'settings' | 'storefront',
  docId: string
): Promise<boolean> {
  const snap = await getDoc(doc(db, 'shops', shopId, subcollection, docId));
  return snap.exists();
}

export async function prepareBackupRestorePlan(
  rawJsonText: string,
  options: {
    shopId: string;
    actorUid: string;
    sessionRole: SessionRole | null | undefined;
  }
): Promise<BackupRestorePlan> {
  const { shopId, actorUid, sessionRole } = options;
  if (!actorUid || !shopId || sessionRole !== 'owner') {
    throw new Error('Unauthorized: Only the authenticated shop owner can prepare or restore backups.');
  }

  let parsedUnknown: unknown;
  try {
    parsedUnknown = JSON.parse(rawJsonText);
  } catch {
    throw new Error('Invalid JSON file: Unable to parse backup content.');
  }

  if (!isPlainObject(parsedUnknown)) {
    throw new Error('Invalid backup format: Root JSON value must be an object.');
  }

  if (parsedUnknown.type === 'service_account' || parsedUnknown.private_key !== undefined) {
    throw new Error(
      'Security error: Service account credentials files cannot be used as shop backups.'
    );
  }

  for (const key of Object.keys(parsedUnknown)) {
    if (CREDENTIAL_COLLECTION_NAMES.has(key)) {
      throw new Error(
        `Security error: Credential or auth collection "${key}" is not allowed in shop backup restores.`
      );
    }
    if (
      !ALLOWED_METADATA_KEYS.has(key) &&
      key !== 'settings' &&
      key !== 'storefrontMeta' &&
      !(ALL_RECOVERABLE_ARRAY_COLLECTIONS as readonly string[]).includes(key)
    ) {
      throw new Error(`Invalid backup format: Unrecognized top-level collection or field "${key}".`);
    }
  }

  // Schema version validation (support v1 legacy backups with omitted schemaVersion as well as v1 & v2)
  let schemaVersion: 1 | 2 = 1;
  if (parsedUnknown.schemaVersion !== undefined) {
    if (parsedUnknown.schemaVersion !== 1 && parsedUnknown.schemaVersion !== 2) {
      throw new Error(
        `Unsupported backup schemaVersion "${String(parsedUnknown.schemaVersion)}". Expected version 1 or 2.`
      );
    }
    schemaVersion = parsedUnknown.schemaVersion;
  } else {
    // Require basic v1 markers so arbitrary JSON objects aren't accepted
    const hasCurrencyOrTimezone =
      parsedUnknown.currency === 'PKR' || parsedUnknown.timezone === 'Asia/Karachi';
    const hasAnyCoreArray = REQUIRED_V1_ARRAY_COLLECTIONS.some((c) => Array.isArray(parsedUnknown[c]));
    if (!hasCurrencyOrTimezone && !hasAnyCoreArray) {
      throw new Error('Invalid backup file: Unrecognized CareMart backup structure.');
    }
  }

  if (parsedUnknown.currency !== undefined && parsedUnknown.currency !== 'PKR') {
    throw new Error(`Unsupported currency "${String(parsedUnknown.currency)}". Expected "PKR".`);
  }
  if (parsedUnknown.timezone !== undefined && parsedUnknown.timezone !== 'Asia/Karachi') {
    throw new Error(
      `Unsupported timezone "${String(parsedUnknown.timezone)}". Expected "Asia/Karachi".`
    );
  }
  if (parsedUnknown.shopId !== undefined) {
    if (typeof parsedUnknown.shopId !== 'string' || parsedUnknown.shopId !== shopId) {
      throw new Error(
        `Wrong shop ownership: Backup belongs to shop "${String(parsedUnknown.shopId)}", active shop is "${shopId}".`
      );
    }
  }

  const requiredCollections =
    schemaVersion === 2 ? REQUIRED_V2_ARRAY_COLLECTIONS : REQUIRED_V1_ARRAY_COLLECTIONS;
  for (const colName of requiredCollections) {
    if (!Array.isArray(parsedUnknown[colName])) {
      throw new Error(
        `Invalid or missing collection "${colName}": Backup is incomplete or malformed.`
      );
    }
  }

  // Validate optional collections if present
  for (const optCol of OPTIONAL_V2_ARRAY_COLLECTIONS) {
    if (parsedUnknown[optCol] !== undefined && !Array.isArray(parsedUnknown[optCol])) {
      throw new Error(`Invalid collection "${optCol}": expected an array.`);
    }
  }
  if (schemaVersion === 1) {
    for (const col of [
      'productTemplates',
      'customers',
      'inventoryBatches',
      'purchaseReturns',
      'supplierCredits',
      'ownerWithdrawals',
      'customerPayments',
      'salesReturns',
      'customerCredits',
      'websiteOrders',
    ] as const) {
      if (parsedUnknown[col] !== undefined && !Array.isArray(parsedUnknown[col])) {
        throw new Error(`Invalid collection "${col}": expected an array.`);
      }
    }
  }

  // Reject any embedded credential/secret keys anywhere in the payload
  checkObjectForForbiddenCredentialFields(parsedUnknown, 'backup');

  // Parse arrays, verify IDs & duplicate IDs, and validate each record
  const rawCollections: Record<RecoverableArrayCollection, Array<Record<string, unknown>>> = {
    categories: [],
    brands: [],
    productTemplates: [],
    suppliers: [],
    customers: [],
    products: [],
    expenseCategories: [],
    purchases: [],
    purchaseItems: [],
    inventoryBatches: [],
    purchaseReturns: [],
    supplierCredits: [],
    ownerWithdrawals: [],
    sales: [],
    saleItems: [],
    salesReturns: [],
    customerCredits: [],
    customerPayments: [],
    expenses: [],
    stockMovements: [],
    stockAdjustments: [],
    websiteOrders: [],
  };

  const docIdsByCollection = new Map<RecoverableArrayCollection, Set<string>>();

  for (const colName of ALL_RECOVERABLE_ARRAY_COLLECTIONS) {
    const rawVal = parsedUnknown[colName];
    const arr = Array.isArray(rawVal) ? rawVal : [];
    const seen = new Set<string>();
    const list: Array<Record<string, unknown>> = [];

    for (let i = 0; i < arr.length; i += 1) {
      const item = arr[i];
      if (!isPlainObject(item)) {
        throw new Error(`${colName}[${i}]: record must be a JSON object.`);
      }
      if (!isValidId(item.id)) {
        throw new Error(
          `${colName}[${i}]: invalid document ID "${String(item.id)}". Must match ^[a-zA-Z0-9_-]{1,128}$.`
        );
      }
      if (seen.has(item.id)) {
        throw new Error(
          `Duplicate document ID "${item.id}" detected in "${colName}".`
        );
      }
      seen.add(item.id);
      list.push(item);
    }

    rawCollections[colName] = list;
    docIdsByCollection.set(colName, seen);
  }

  const skippedItems: BackupSkippedItemDetail[] = [];
  const warnings: string[] = [];
  const summaryMap = new Map<string, BackupCollectionPlanSummary>();
  const operations: PreparedWriteOperation[] = [];
  const restoredProductIds: string[] = [];

  const getOrCreateSummary = (collectionName: string, totalInFile: number) => {
    let entry = summaryMap.get(collectionName);
    if (!entry) {
      entry = {
        collection: collectionName,
        label: COLLECTION_LABELS[collectionName] || collectionName,
        totalInFile,
        toRestore: 0,
        skippedCount: 0,
        blockedByRulesCount: 0,
        reasons: [],
      };
      summaryMap.set(collectionName, entry);
    }
    return entry;
  };

  const addReason = (summary: BackupCollectionPlanSummary, reason: string) => {
    if (!summary.reasons.includes(reason)) {
      summary.reasons.push(reason);
    }
  };

  // Explicitly inspect both shops/{shopId}/settings/general and shops/{shopId}/storefront/meta
  const [settingsDocExists, storefrontMetaDocExists] = await Promise.all([
    singletonDocExists(shopId, 'settings', 'general'),
    singletonDocExists(shopId, 'storefront', 'meta'),
  ]);

  const singletonStatus: {
    settings: SingletonPlanStatus;
    storefrontMeta: SingletonPlanStatus;
  } = {
    settings: 'not_in_backup',
    storefrontMeta: 'not_in_backup',
  };

  if (parsedUnknown.settings !== undefined && parsedUnknown.settings !== null) {
    if (!isPlainObject(parsedUnknown.settings)) {
      throw new Error('Invalid "settings" field: expected an object or null.');
    }
    const cleanSettings = sanitizeAndValidateSettings(parsedUnknown.settings, shopId);
    const sSummary = getOrCreateSummary('settings', 1);
    if (settingsDocExists) {
      const reason = 'Existing shop settings preserved (non-destructive skip).';
      sSummary.skippedCount += 1;
      addReason(sSummary, reason);
      skippedItems.push({ collection: 'settings', id: 'general', reason, blockedByRules: false });
      singletonStatus.settings = 'exists_preserve';
    } else {
      sSummary.toRestore += 1;
      addReason(
        sSummary,
        'Missing document staged for atomic create-only restore (existing contents will never be overwritten).'
      );
      operations.push({ collection: 'settings', id: 'general', data: cleanSettings });
      singletonStatus.settings = 'missing_create';
    }
  }

  if (parsedUnknown.storefrontMeta !== undefined && parsedUnknown.storefrontMeta !== null) {
    if (!isPlainObject(parsedUnknown.storefrontMeta)) {
      throw new Error('Invalid "storefrontMeta" field: expected an object or null.');
    }
    const cleanMeta = sanitizeAndValidateStorefrontMeta(parsedUnknown.storefrontMeta, shopId);
    const mSummary = getOrCreateSummary('storefrontMeta', 1);
    if (storefrontMetaDocExists) {
      const reason = 'Existing storefront profile preserved (non-destructive skip).';
      mSummary.skippedCount += 1;
      addReason(mSummary, reason);
      skippedItems.push({
        collection: 'storefrontMeta',
        id: 'meta',
        reason,
        blockedByRules: false,
      });
      singletonStatus.storefrontMeta = 'exists_preserve';
    } else {
      mSummary.toRestore += 1;
      addReason(
        mSummary,
        'Missing document staged for atomic create-only restore (existing contents will never be overwritten).'
      );
      operations.push({ collection: 'storefrontMeta', id: 'meta', data: cleanMeta });
      singletonStatus.storefrontMeta = 'missing_create';
    }
  }

  const fifoStats = {
    activeBatchesToRestore: 0,
    exhaustedBatchesToRestore: 0,
    skippedCancelledBatches: 0,
    saleItemsWithBatchAllocations: 0,
  };

  // Validate and stage parent-first entity collections
  const simpleSpecs: Array<{
    col: RecoverableArrayCollection;
    validator: (raw: Record<string, unknown>, shopId: string, ctx: string) => Record<string, unknown>;
  }> = [
    { col: 'categories', validator: sanitizeAndValidateCategory },
    { col: 'brands', validator: sanitizeAndValidateBrand },
    { col: 'productTemplates', validator: sanitizeAndValidateProductTemplate },
    { col: 'suppliers', validator: sanitizeAndValidateSupplier },
    { col: 'customers', validator: sanitizeAndValidateCustomer },
    { col: 'products', validator: sanitizeAndValidateProduct },
    { col: 'expenseCategories', validator: sanitizeAndValidateExpenseCategory },
  ];

  for (const spec of simpleSpecs) {
    const items = rawCollections[spec.col];
    const summary = getOrCreateSummary(spec.col, items.length);
    for (const item of items) {
      const id = item.id as string;
      const clean = spec.validator(item, shopId, `${spec.col}/${id}`);
      summary.toRestore += 1;
      operations.push({ collection: spec.col, id, data: clean });
      if (spec.col === 'products') {
        restoredProductIds.push(id);
      }
    }
  }

  // Purchases
  const activePurchaseIds = new Set<string>();
  const purchaseSummary = getOrCreateSummary('purchases', rawCollections.purchases.length);
  for (const item of rawCollections.purchases) {
    const id = item.id as string;
    const res = sanitizeAndValidatePurchase(item, shopId, `purchases/${id}`);
    if (res.status === 'cancelled' || !res.data) {
      const reason =
        'Blocked by firestore.rules create policy (cancelled purchases cannot be created directly).';
      purchaseSummary.skippedCount += 1;
      purchaseSummary.blockedByRulesCount += 1;
      addReason(purchaseSummary, reason);
      skippedItems.push({ collection: 'purchases', id, reason, blockedByRules: true });
      continue;
    }
    activePurchaseIds.add(id);
    purchaseSummary.toRestore += 1;
    operations.push({ collection: 'purchases', id, data: res.data });
  }

  // Purchase Items
  const purchaseItemSummary = getOrCreateSummary(
    'purchaseItems',
    rawCollections.purchaseItems.length
  );
  for (const item of rawCollections.purchaseItems) {
    const id = item.id as string;
    const res = sanitizeAndValidatePurchaseItem(item, shopId, `purchaseItems/${id}`);
    if (res.status === 'cancelled' || !res.data) {
      const reason =
        'Blocked by firestore.rules create policy (cancelled purchase items cannot be created directly).';
      purchaseItemSummary.skippedCount += 1;
      purchaseItemSummary.blockedByRulesCount += 1;
      addReason(purchaseItemSummary, reason);
      skippedItems.push({ collection: 'purchaseItems', id, reason, blockedByRules: true });
      continue;
    }
    purchaseItemSummary.toRestore += 1;
    operations.push({ collection: 'purchaseItems', id, data: res.data });
  }

  // Inventory Batches (active + exhausted via rules-safe active->exhausted transition)
  const restorableBatchIds = new Set<string>();
  const batchSummary = getOrCreateSummary(
    'inventoryBatches',
    rawCollections.inventoryBatches.length
  );
  for (const item of rawCollections.inventoryBatches) {
    const id = item.id as string;
    const res = sanitizeAndValidateInventoryBatch(item, shopId, `inventoryBatches/${id}`);
    if (res.status === 'cancelled' || !res.data) {
      const reason =
        'Blocked by firestore.rules create policy (cancelled inventory batches cannot be created directly).';
      batchSummary.skippedCount += 1;
      batchSummary.blockedByRulesCount += 1;
      fifoStats.skippedCancelledBatches += 1;
      addReason(batchSummary, reason);
      skippedItems.push({ collection: 'inventoryBatches', id, reason, blockedByRules: true });
      continue;
    }
    restorableBatchIds.add(id);
    batchSummary.toRestore += 1;
    if (res.status === 'exhausted') {
      fifoStats.exhaustedBatchesToRestore += 1;
      addReason(
        batchSummary,
        'Exhausted FIFO batches are created active at 0 remaining qty and immediately updated to exhausted.'
      );
      operations.push({
        collection: 'inventoryBatches',
        id,
        data: res.data,
        finalizeExhaustedBatch: true,
      });
    } else {
      fifoStats.activeBatchesToRestore += 1;
      operations.push({ collection: 'inventoryBatches', id, data: res.data });
    }
  }

  // Sales
  const activeSaleIds = new Set<string>();
  const saleSummary = getOrCreateSummary('sales', rawCollections.sales.length);
  for (const item of rawCollections.sales) {
    const id = item.id as string;
    const res = sanitizeAndValidateSale(item, shopId, `sales/${id}`);
    if (res.status === 'cancelled' || !res.data) {
      const reason =
        'Blocked by firestore.rules create policy (cancelled sales cannot be created directly).';
      saleSummary.skippedCount += 1;
      saleSummary.blockedByRulesCount += 1;
      addReason(saleSummary, reason);
      skippedItems.push({ collection: 'sales', id, reason, blockedByRules: true });
      continue;
    }
    activeSaleIds.add(id);
    saleSummary.toRestore += 1;
    operations.push({ collection: 'sales', id, data: res.data });
  }

  // Sale Items (including batchAllocations)
  const saleItemSummary = getOrCreateSummary('saleItems', rawCollections.saleItems.length);
  const referencedBatchIdsInSales = new Set<string>();
  for (const item of rawCollections.saleItems) {
    const id = item.id as string;
    const res = sanitizeAndValidateSaleItem(item, shopId, `saleItems/${id}`);
    if (res.status === 'cancelled' || !res.data) {
      const reason =
        'Blocked by firestore.rules create policy (cancelled sale items cannot be created directly).';
      saleItemSummary.skippedCount += 1;
      saleItemSummary.blockedByRulesCount += 1;
      addReason(saleItemSummary, reason);
      skippedItems.push({ collection: 'saleItems', id, reason, blockedByRules: true });
      continue;
    }
    if (res.allocationBatchIds.length > 0) {
      fifoStats.saleItemsWithBatchAllocations += 1;
      res.allocationBatchIds.forEach((bId) => referencedBatchIdsInSales.add(bId));
    }
    saleItemSummary.toRestore += 1;
    operations.push({ collection: 'saleItems', id, data: res.data });
  }

  // Expenses, Stock Movements, Stock Adjustments
  const postSaleSpecs: Array<{
    col: RecoverableArrayCollection;
    validator: (raw: Record<string, unknown>, shopId: string, ctx: string) => Record<string, unknown>;
  }> = [
    { col: 'expenses', validator: sanitizeAndValidateExpense },
    { col: 'stockMovements', validator: sanitizeAndValidateStockMovement },
    { col: 'stockAdjustments', validator: sanitizeAndValidateStockAdjustment },
  ];

  for (const spec of postSaleSpecs) {
    const items = rawCollections[spec.col];
    const summary = getOrCreateSummary(spec.col, items.length);
    for (const item of items) {
      const id = item.id as string;
      const clean = spec.validator(item, shopId, `${spec.col}/${id}`);
      summary.toRestore += 1;
      operations.push({ collection: spec.col, id, data: clean });
    }
  }

  // Purchase Returns (immutable)
  const referencedBatchIdsInReturnsAndWithdrawals = new Set<string>();
  const referencedProductIdsInReturns = new Set<string>();
  if (rawCollections.purchaseReturns.length > 0) {
    const retSummary = getOrCreateSummary('purchaseReturns', rawCollections.purchaseReturns.length);
    for (const item of rawCollections.purchaseReturns) {
      const id = item.id as string;
      const res = sanitizeAndValidatePurchaseReturn(item, shopId, `purchaseReturns/${id}`);
      res.referencedProductIds.forEach((pId) => referencedProductIdsInReturns.add(pId));
      res.referencedBatchIds.forEach((bId) => referencedBatchIdsInReturnsAndWithdrawals.add(bId));
      retSummary.toRestore += 1;
      operations.push({ collection: 'purchaseReturns', id, data: res.data });
    }
  }

  // Supplier Credits (available created directly; partial/exhausted created available then updated monotonically)
  if (rawCollections.supplierCredits.length > 0) {
    const scSummary = getOrCreateSummary('supplierCredits', rawCollections.supplierCredits.length);
    for (const item of rawCollections.supplierCredits) {
      const id = item.id as string;
      const res = sanitizeAndValidateSupplierCredit(item, shopId, `supplierCredits/${id}`);
      scSummary.toRestore += 1;
      if (res.finalState) {
        addReason(
          scSummary,
          'Used/partial supplier credits are created available and then updated monotonically to preserve remainingAmount.'
        );
        operations.push({
          collection: 'supplierCredits',
          id,
          data: res.data,
          finalizeSupplierCredit: res.finalState,
        });
      } else {
        operations.push({ collection: 'supplierCredits', id, data: res.data });
      }
    }
  }

  // Owner Withdrawals (immutable)
  if (rawCollections.ownerWithdrawals.length > 0) {
    const owSummary = getOrCreateSummary('ownerWithdrawals', rawCollections.ownerWithdrawals.length);
    for (const item of rawCollections.ownerWithdrawals) {
      const id = item.id as string;
      const res = sanitizeAndValidateOwnerWithdrawal(item, shopId, `ownerWithdrawals/${id}`);
      res.allocationBatchIds.forEach((bId) => referencedBatchIdsInReturnsAndWithdrawals.add(bId));
      owSummary.toRestore += 1;
      operations.push({ collection: 'ownerWithdrawals', id, data: res.data });
    }
  }

  // Sales Returns (immutable)
  const referencedSaleIdsInReturns = new Set<string>();
  const referencedCustomerIdsInReturns = new Set<string>();
  if (rawCollections.salesReturns.length > 0) {
    const srSummary = getOrCreateSummary('salesReturns', rawCollections.salesReturns.length);
    for (const item of rawCollections.salesReturns) {
      const id = item.id as string;
      const res = sanitizeAndValidateSaleReturn(item, shopId, `salesReturns/${id}`);
      referencedSaleIdsInReturns.add(res.referencedSaleId);
      if (res.referencedCustomerId) {
        referencedCustomerIdsInReturns.add(res.referencedCustomerId);
      }
      res.referencedProductIds.forEach((pId) => referencedProductIdsInReturns.add(pId));
      srSummary.toRestore += 1;
      operations.push({ collection: 'salesReturns', id, data: res.data });
    }
  }

  // Customer Credits (available created directly; partial/exhausted updated monotonically)
  const referencedSaleIdsInCredits = new Set<string>();
  const referencedCustomerIdsInCredits = new Set<string>();
  if (rawCollections.customerCredits.length > 0) {
    const ccSummary = getOrCreateSummary('customerCredits', rawCollections.customerCredits.length);
    for (const item of rawCollections.customerCredits) {
      const id = item.id as string;
      const res = sanitizeAndValidateCustomerCredit(item, shopId, `customerCredits/${id}`);
      referencedSaleIdsInCredits.add(String(res.data.sourceSaleId));
      referencedCustomerIdsInCredits.add(String(res.data.customerId));
      ccSummary.toRestore += 1;
      if (res.finalState) {
        addReason(
          ccSummary,
          'Used/partial customer store credits are created available and then updated monotonically to preserve remainingAmount.'
        );
        operations.push({
          collection: 'customerCredits',
          id,
          data: res.data,
          finalizeCustomerCredit: res.finalState,
        });
      } else {
        operations.push({ collection: 'customerCredits', id, data: res.data });
      }
    }
  }

  // Customer Payments (append-only)
  const referencedSaleIdsInPayments = new Set<string>();
  if (rawCollections.customerPayments.length > 0) {
    const cpSummary = getOrCreateSummary('customerPayments', rawCollections.customerPayments.length);
    for (const item of rawCollections.customerPayments) {
      const id = item.id as string;
      const res = sanitizeAndValidateCustomerPayment(item, shopId, `customerPayments/${id}`);
      res.referencedSaleIds.forEach((sId) => referencedSaleIdsInPayments.add(sId));
      cpSummary.toRestore += 1;
      operations.push({ collection: 'customerPayments', id, data: res.data });
    }
  }

  // Website Orders (Pending Confirmation only per firestore.rules)
  if (rawCollections.websiteOrders.length > 0) {
    const woSummary = getOrCreateSummary('websiteOrders', rawCollections.websiteOrders.length);
    for (const item of rawCollections.websiteOrders) {
      const id = item.id as string;
      const res = sanitizeAndValidateWebsiteOrder(item, id, shopId, `websiteOrders/${id}`);
      if (res.status === 'MissingItems') {
        const reason = 'Skipped website order with empty items list.';
        woSummary.skippedCount += 1;
        addReason(woSummary, reason);
        skippedItems.push({ collection: 'websiteOrders', id, reason, blockedByRules: false });
        continue;
      }
      if (res.status !== 'Pending Confirmation' || !res.data) {
        const reason = `Blocked by firestore.rules create policy (status "${res.status}" cannot be created; only "Pending Confirmation" is permitted).`;
        woSummary.skippedCount += 1;
        woSummary.blockedByRulesCount += 1;
        addReason(woSummary, reason);
        skippedItems.push({ collection: 'websiteOrders', id, reason, blockedByRules: true });
        continue;
      }
      woSummary.toRestore += 1;
      operations.push({
        collection: 'websiteOrders',
        id,
        data: res.data,
        childItems: res.childItems,
      });
    }
  }

  // Referential relationship checks (verify parent IDs exist either in backup or Firestore)
  const productIdSet = docIdsByCollection.get('products') || new Set<string>();
  const supplierIdSet = docIdsByCollection.get('suppliers') || new Set<string>();
  const customerIdSet = docIdsByCollection.get('customers') || new Set<string>();
  const saleIdSet = docIdsByCollection.get('sales') || new Set<string>();
  const purchaseIdSet = docIdsByCollection.get('purchases') || new Set<string>();
  const expCatIdSet = docIdsByCollection.get('expenseCategories') || new Set<string>();

  const missingProductRefs = new Set<string>();
  const missingSupplierRefs = new Set<string>();
  const missingCustomerRefs = new Set<string>();
  const missingSaleRefs = new Set<string>();
  const missingPurchaseRefs = new Set<string>();
  const missingExpCatRefs = new Set<string>();
  const missingBatchRefs = new Set<string>();

  for (const op of operations) {
    if (op.collection === 'sales') {
      const custId = String(op.data.customerId || '');
      if (custId && !customerIdSet.has(custId)) missingCustomerRefs.add(custId);
    } else if (op.collection === 'purchaseItems') {
      const pId = String(op.data.purchaseId || '');
      const prodId = String(op.data.productId || '');
      const supId = String(op.data.supplierId || '');
      if (pId && !activePurchaseIds.has(pId) && !purchaseIdSet.has(pId)) missingPurchaseRefs.add(pId);
      if (prodId && !productIdSet.has(prodId)) missingProductRefs.add(prodId);
      if (supId && !supplierIdSet.has(supId)) missingSupplierRefs.add(supId);
    } else if (op.collection === 'inventoryBatches') {
      const prodId = String(op.data.productId || '');
      const purId = String(op.data.purchaseId || '');
      if (prodId && !productIdSet.has(prodId)) missingProductRefs.add(prodId);
      if (
        purId &&
        purId !== 'opening' &&
        purId !== 'adj_add' &&
        !activePurchaseIds.has(purId) &&
        !purchaseIdSet.has(purId)
      ) {
        missingPurchaseRefs.add(purId);
      }
    } else if (op.collection === 'saleItems') {
      const sId = String(op.data.saleId || '');
      const prodId = String(op.data.productId || '');
      if (sId && !activeSaleIds.has(sId) && !saleIdSet.has(sId)) missingSaleRefs.add(sId);
      if (prodId && !productIdSet.has(prodId)) missingProductRefs.add(prodId);
    } else if (op.collection === 'expenses') {
      const ecId = String(op.data.categoryId || '');
      if (ecId && !expCatIdSet.has(ecId)) missingExpCatRefs.add(ecId);
    } else if (op.collection === 'stockMovements' || op.collection === 'stockAdjustments') {
      const prodId = String(op.data.productId || '');
      if (prodId && !productIdSet.has(prodId)) missingProductRefs.add(prodId);
    } else if (op.collection === 'purchaseReturns') {
      const purId = String(op.data.purchaseId || '');
      const supId = String(op.data.supplierId || '');
      if (purId && !activePurchaseIds.has(purId) && !purchaseIdSet.has(purId)) {
        missingPurchaseRefs.add(purId);
      }
      if (supId && !supplierIdSet.has(supId)) missingSupplierRefs.add(supId);
    } else if (op.collection === 'supplierCredits') {
      const purId = String(op.data.sourcePurchaseId || '');
      const supId = String(op.data.supplierId || '');
      if (purId && !activePurchaseIds.has(purId) && !purchaseIdSet.has(purId)) {
        missingPurchaseRefs.add(purId);
      }
      if (supId && !supplierIdSet.has(supId)) missingSupplierRefs.add(supId);
    } else if (op.collection === 'ownerWithdrawals') {
      const prodId = String(op.data.productId || '');
      if (prodId && !productIdSet.has(prodId)) missingProductRefs.add(prodId);
    } else if (op.collection === 'customerPayments') {
      const custId = String(op.data.customerId || '');
      if (custId && !customerIdSet.has(custId)) missingCustomerRefs.add(custId);
    } else if (op.collection === 'websiteOrders' && op.childItems) {
      for (const child of op.childItems) {
        const prodId = String(child.data.productId || '');
        if (prodId && !productIdSet.has(prodId)) missingProductRefs.add(prodId);
      }
    }
  }

  for (const sId of referencedSaleIdsInPayments) {
    if (!activeSaleIds.has(sId) && !saleIdSet.has(sId)) {
      missingSaleRefs.add(sId);
    }
  }
  for (const sId of referencedSaleIdsInReturns) {
    if (!activeSaleIds.has(sId) && !saleIdSet.has(sId)) {
      missingSaleRefs.add(sId);
    }
  }
  for (const sId of referencedSaleIdsInCredits) {
    if (!activeSaleIds.has(sId) && !saleIdSet.has(sId)) {
      missingSaleRefs.add(sId);
    }
  }
  for (const cId of referencedCustomerIdsInReturns) {
    if (!customerIdSet.has(cId)) {
      missingCustomerRefs.add(cId);
    }
  }
  for (const cId of referencedCustomerIdsInCredits) {
    if (!customerIdSet.has(cId)) {
      missingCustomerRefs.add(cId);
    }
  }

  for (const prodId of referencedProductIdsInReturns) {
    if (!productIdSet.has(prodId)) missingProductRefs.add(prodId);
  }

  for (const bId of referencedBatchIdsInSales) {
    if (!restorableBatchIds.has(bId)) {
      missingBatchRefs.add(bId);
    }
  }
  for (const bId of referencedBatchIdsInReturnsAndWithdrawals) {
    if (!restorableBatchIds.has(bId)) {
      missingBatchRefs.add(bId);
    }
  }

  const filterMissingAgainstFirestore = async (
    col: RecoverableArrayCollection,
    missingSet: Set<string>
  ): Promise<string[]> => {
    if (missingSet.size === 0) return [];
    const candidates = Array.from(missingSet);
    const presentInFirestore = new Set(await fetchExistingDocIdsInCollection(shopId, col, candidates));
    return candidates.filter((id) => !presentInFirestore.has(id));
  };

  const [
    unresolvedProducts,
    unresolvedSuppliers,
    unresolvedCustomers,
    unresolvedSales,
    unresolvedPurchases,
    unresolvedExpCats,
    unresolvedBatches,
  ] = await Promise.all([
    filterMissingAgainstFirestore('products', missingProductRefs),
    filterMissingAgainstFirestore('suppliers', missingSupplierRefs),
    filterMissingAgainstFirestore('customers', missingCustomerRefs),
    filterMissingAgainstFirestore('sales', missingSaleRefs),
    filterMissingAgainstFirestore('purchases', missingPurchaseRefs),
    filterMissingAgainstFirestore('expenseCategories', missingExpCatRefs),
    schemaVersion === 2
      ? filterMissingAgainstFirestore('inventoryBatches', missingBatchRefs)
      : Promise.resolve([]),
  ]);

  if (unresolvedProducts.length > 0) {
    throw new Error(
      `Broken product references: ${unresolvedProducts.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }
  if (unresolvedSuppliers.length > 0) {
    throw new Error(
      `Broken supplier references: ${unresolvedSuppliers.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }
  if (unresolvedCustomers.length > 0) {
    throw new Error(
      `Broken customer references: ${unresolvedCustomers.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }
  if (unresolvedSales.length > 0) {
    throw new Error(
      `Broken sale references on saleItems/payments: ${unresolvedSales.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }
  if (unresolvedPurchases.length > 0) {
    throw new Error(
      `Broken purchase references: ${unresolvedPurchases.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }
  if (unresolvedExpCats.length > 0) {
    throw new Error(
      `Broken expense category references: ${unresolvedExpCats.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }
  if (unresolvedBatches.length > 0) {
    throw new Error(
      `Broken FIFO batchAllocations references: ${unresolvedBatches.slice(0, 5).join(', ')} not found in backup or shop.`
    );
  }

  if (schemaVersion === 1 && fifoStats.saleItemsWithBatchAllocations > 0) {
    warnings.push(
      'Legacy v1 backup contains saleItems with FIFO batchAllocations without an inventoryBatches collection.'
    );
  }

  // Non-destructive conflict check: inspect Firestore for any existing document IDs across all target writes
  const opsByArrayCol = new Map<RecoverableArrayCollection, string[]>();
  for (const op of operations) {
    if (op.collection === 'settings' || op.collection === 'storefrontMeta') continue;
    const arr = opsByArrayCol.get(op.collection) || [];
    arr.push(op.id);
    opsByArrayCol.set(op.collection, arr);
  }

  const conflicts: BackupConflictDetail[] = [];
  for (const [col, ids] of opsByArrayCol.entries()) {
    const existingIds = await fetchExistingDocIdsInCollection(shopId, col, ids);
    for (const id of existingIds) {
      conflicts.push({ collection: col, id });
    }
  }

  const collections = Array.from(summaryMap.values());
  const totalInFile = collections.reduce((s, c) => s + c.totalInFile, 0);
  const totalToRestore = operations.length;
  const totalSkipped = skippedItems.length;
  const totalBlockedByRules = skippedItems.filter((s) => s.blockedByRules).length;

  let blockingReason: string | null = null;
  if (conflicts.length > 0) {
    const grouped = new Map<string, string[]>();
    for (const c of conflicts) {
      const list = grouped.get(c.collection) || [];
      list.push(c.id);
      grouped.set(c.collection, list);
    }
    const sampleSummary = Array.from(grouped.entries())
      .map(([col, ids]) => `${col}: ${ids.slice(0, 3).join(', ')}${ids.length > 3 ? ` (+${ids.length - 3} more)` : ''}`)
      .join('; ');
    blockingReason = `Non-destructive restore stopped: ${conflicts.length} conflicting document ID(s) already exist in Firestore (${sampleSummary}). Existing shop data was not overwritten or deleted.`;
  } else if (totalToRestore === 0) {
    blockingReason = 'No new restorable records found in this backup file.';
  }

  return {
    schemaVersion,
    sourceShopId: typeof parsedUnknown.shopId === 'string' ? parsedUnknown.shopId : shopId,
    targetShopId: shopId,
    exportedAt: typeof parsedUnknown.exportedAt === 'string' ? parsedUnknown.exportedAt : '',
    canProceed: conflicts.length === 0 && totalToRestore > 0,
    blockingReason,
    collections,
    conflicts,
    skippedItems,
    warnings,
    totalInFile,
    totalToRestore,
    totalSkipped,
    totalBlockedByRules,
    singletonStatus,
    fifoStats,
    operations,
    restoredProductIds,
  };
}

interface BuiltBatchChunk {
  collection: string;
  docIds: string[];
  opCount: number;
  apply: (batch: WriteBatch, shopId: string) => void;
}

function buildWriteChunks(operations: PreparedWriteOperation[]): {
  createChunks: BuiltBatchChunk[];
  exhaustBatchChunks: BuiltBatchChunk[];
} {
  const createChunks: BuiltBatchChunk[] = [];

  let currentCol = '';
  let currentOps: PreparedWriteOperation[] = [];
  let currentOpCount = 0;

  const flushCurrent = () => {
    if (currentOps.length === 0) return;
    const opsSnapshot = [...currentOps];
    const docIds = opsSnapshot.map((o) => o.id);
    const colLabel = currentCol;
    const opCount = currentOpCount;
    createChunks.push({
      collection: colLabel,
      docIds,
      opCount,
      apply: (batch, shopId) => {
        for (const op of opsSnapshot) {
          if (op.collection === 'settings' || op.collection === 'storefrontMeta') {
            // Handled atomically via create-only runTransaction; never batch.set unconditionally
            continue;
          } else if (
            op.collection === 'stockMovements' ||
            op.collection === 'stockAdjustments' ||
            op.collection === 'purchaseReturns' ||
            op.collection === 'salesReturns' ||
            op.collection === 'ownerWithdrawals' ||
            op.collection === 'customerPayments'
          ) {
            batch.set(doc(db, 'shops', shopId, op.collection, op.id), {
              ...op.data,
              createdAt: serverTimestamp(),
            });
          } else if (op.collection === 'websiteOrders') {
            batch.set(doc(db, 'shops', shopId, 'websiteOrders', op.id), {
              ...op.data,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
            for (const child of op.childItems || []) {
              batch.set(doc(db, 'shops', shopId, 'websiteOrders', op.id, 'items', child.id), {
                ...child.data,
                createdAt: serverTimestamp(),
              });
            }
          } else {
            batch.set(doc(db, 'shops', shopId, op.collection, op.id), {
              ...op.data,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
        }
      },
    });
    currentOps = [];
    currentOpCount = 0;
  };

  for (const op of operations) {
    if (op.collection === 'settings' || op.collection === 'storefrontMeta') {
      continue;
    }
    const neededOps = 1 + (op.childItems ? op.childItems.length : 0);
    if (
      currentOps.length > 0 &&
      (currentCol !== op.collection || currentOpCount + neededOps > RESTORE_BATCH_LIMIT)
    ) {
      flushCurrent();
    }
    currentCol = op.collection;
    currentOps.push(op);
    currentOpCount += neededOps;
  }
  flushCurrent();

  // Finalize exhausted FIFO batches (remainingBaseQty: 0, status: 'exhausted')
  const exhaustedOps = operations.filter(
    (o) => o.collection === 'inventoryBatches' && o.finalizeExhaustedBatch
  );
  const exhaustBatchChunks: BuiltBatchChunk[] = [];
  for (let i = 0; i < exhaustedOps.length; i += RESTORE_BATCH_LIMIT) {
    const slice = exhaustedOps.slice(i, i + RESTORE_BATCH_LIMIT);
    exhaustBatchChunks.push({
      collection: 'inventoryBatches (exhausted status)',
      docIds: slice.map((o) => o.id),
      opCount: slice.length,
      apply: (batch, shopId) => {
        for (const op of slice) {
          batch.update(doc(db, 'shops', shopId, 'inventoryBatches', op.id), {
            remainingBaseQty: 0,
            status: 'exhausted',
            updatedAt: serverTimestamp(),
          });
        }
      },
    });
  }

  // Finalize partial/exhausted supplier credits monotonically
  const finalizeCreditOps = operations.filter(
    (o) => o.collection === 'supplierCredits' && o.finalizeSupplierCredit
  );
  for (let i = 0; i < finalizeCreditOps.length; i += RESTORE_BATCH_LIMIT) {
    const slice = finalizeCreditOps.slice(i, i + RESTORE_BATCH_LIMIT);
    exhaustBatchChunks.push({
      collection: 'supplierCredits (used/exhausted status)',
      docIds: slice.map((o) => o.id),
      opCount: slice.length,
      apply: (batch, shopId) => {
        for (const op of slice) {
          if (!op.finalizeSupplierCredit) continue;
          batch.update(doc(db, 'shops', shopId, 'supplierCredits', op.id), {
            remainingAmount: op.finalizeSupplierCredit.remainingAmount,
            usedAmount: op.finalizeSupplierCredit.usedAmount,
            status: op.finalizeSupplierCredit.status,
            appliedPurchaseIds: op.finalizeSupplierCredit.appliedPurchaseIds,
            updatedAt: serverTimestamp(),
          });
        }
      },
    });
  }

  // Finalize partial/exhausted customer credits monotonically
  const finalizeCustomerCreditOps = operations.filter(
    (o) => o.collection === 'customerCredits' && o.finalizeCustomerCredit
  );
  for (let i = 0; i < finalizeCustomerCreditOps.length; i += RESTORE_BATCH_LIMIT) {
    const slice = finalizeCustomerCreditOps.slice(i, i + RESTORE_BATCH_LIMIT);
    exhaustBatchChunks.push({
      collection: 'customerCredits (used/exhausted status)',
      docIds: slice.map((o) => o.id),
      opCount: slice.length,
      apply: (batch, shopId) => {
        for (const op of slice) {
          if (!op.finalizeCustomerCredit) continue;
          batch.update(doc(db, 'shops', shopId, 'customerCredits', op.id), {
            remainingAmount: op.finalizeCustomerCredit.remainingAmount,
            usedAmount: op.finalizeCustomerCredit.usedAmount,
            status: op.finalizeCustomerCredit.status,
            appliedSaleIds: op.finalizeCustomerCredit.appliedSaleIds,
            ...(op.finalizeCustomerCredit.appliedPaymentIds
              ? { appliedPaymentIds: op.finalizeCustomerCredit.appliedPaymentIds }
              : {}),
            updatedAt: serverTimestamp(),
          });
        }
      },
    });
  }

  return { createChunks, exhaustBatchChunks };
}

export async function executeBackupRestorePlan(
  plan: BackupRestorePlan,
  options: {
    shopId: string;
    actorUid: string;
    sessionRole: SessionRole | null | undefined;
    onProgress?: (progress: RestoreProgressEvent) => void;
  }
): Promise<BackupRestoreExecutionResult> {
  const { shopId, actorUid, sessionRole, onProgress } = options;

  if (!actorUid || !shopId || sessionRole !== 'owner') {
    throw new Error('Unauthorized: Only the authenticated shop owner can restore backups.');
  }
  if (plan.targetShopId !== shopId) {
    throw new Error('Restore target shop mismatch. Please re-validate the backup file.');
  }
  if (!plan.canProceed || plan.conflicts.length > 0) {
    throw new Error(
      plan.blockingReason || 'Cannot proceed with restore due to conflicts or empty plan.'
    );
  }

  // Re-verify conflicts immediately prior to first write
  onProgress?.({
    phase: 'preparing',
    chunkIndex: 0,
    totalChunks: 0,
    collection: 'pre-flight check',
    writtenCount: 0,
    totalToWrite: plan.totalToRestore,
  });

  const idsByCol = new Map<RecoverableArrayCollection, string[]>();
  for (const op of plan.operations) {
    if (op.collection === 'settings' || op.collection === 'storefrontMeta') continue;
    const arr = idsByCol.get(op.collection) || [];
    arr.push(op.id);
    idsByCol.set(op.collection, arr);
  }
  for (const [col, ids] of idsByCol.entries()) {
    const liveConflicts = await fetchExistingDocIdsInCollection(shopId, col, ids);
    if (liveConflicts.length > 0) {
      throw new Error(
        `Non-destructive restore aborted: document ID(s) in "${col}" (${liveConflicts.slice(0, 3).join(', ')}) now exist in Firestore. No documents were overwritten.`
      );
    }
  }

  const singletonOps = plan.operations.filter(
    (op): op is PreparedWriteOperation & { collection: 'settings' | 'storefrontMeta' } =>
      op.collection === 'settings' || op.collection === 'storefrontMeta'
  );
  const arrayOps = plan.operations.filter(
    (op) => op.collection !== 'settings' && op.collection !== 'storefrontMeta'
  );

  const { createChunks, exhaustBatchChunks } = buildWriteChunks(arrayOps);
  const totalChunks = singletonOps.length + createChunks.length + exhaustBatchChunks.length;

  const succeededCollections: Record<string, number> = {};
  const failedCollections: Record<string, number> = {};
  const preservedCollections: Record<string, number> = {};
  const createdCollections: Record<string, number> = {};
  const singletonResults: {
    settings: SingletonRestoreOutcome;
    storefrontMeta: SingletonRestoreOutcome;
  } = {
    settings: plan.skippedItems.some((s) => s.collection === 'settings')
      ? 'preserved'
      : 'not_in_backup',
    storefrontMeta: plan.skippedItems.some((s) => s.collection === 'storefrontMeta')
      ? 'preserved'
      : 'not_in_backup',
  };
  if (singletonResults.settings === 'preserved') {
    preservedCollections.settings = 1;
  }
  if (singletonResults.storefrontMeta === 'preserved') {
    preservedCollections.storefrontMeta = 1;
  }

  const chunkOutcomes: RestoreChunkOutcome[] = [];
  const warnings = [...plan.warnings];
  let totalWritten = 0;

  // Create-only atomic transaction restores for settings/general and storefront/meta
  for (let idx = 0; idx < singletonOps.length; idx += 1) {
    const op = singletonOps[idx];
    const chunkNumber = idx + 1;
    onProgress?.({
      phase: 'writing',
      chunkIndex: chunkNumber,
      totalChunks,
      collection: op.collection,
      writtenCount: totalWritten,
      totalToWrite: plan.totalToRestore,
    });

    const docRef =
      op.collection === 'settings'
        ? doc(db, 'shops', shopId, 'settings', 'general')
        : doc(db, 'shops', shopId, 'storefront', 'meta');

    try {
      const txOutcome = await runTransaction(db, async (tx) => {
        const snap = await tx.get(docRef);
        if (snap.exists()) {
          return 'preserved' as const;
        }
        const payload =
          op.collection === 'settings'
            ? {
                ...op.data,
                createdAt: serverTimestamp(),
                updatedAt: serverTimestamp(),
              }
            : {
                ...op.data,
                updatedAt: serverTimestamp(),
              };
        tx.set(docRef, payload);
        return 'created' as const;
      });

      if (txOutcome === 'created') {
        totalWritten += 1;
        succeededCollections[op.collection] = (succeededCollections[op.collection] || 0) + 1;
        createdCollections[op.collection] = (createdCollections[op.collection] || 0) + 1;
        singletonResults[op.collection] = 'created';
        chunkOutcomes.push({
          chunkIndex: chunkNumber,
          collection: op.collection,
          opCount: 1,
          docIds: [op.id],
          status: 'succeeded',
        });
      } else {
        preservedCollections[op.collection] = (preservedCollections[op.collection] || 0) + 1;
        singletonResults[op.collection] = 'preserved';
        const docPath =
          op.collection === 'settings' ? 'settings/general' : 'storefront/meta';
        warnings.push(
          `Preserved ${docPath}: document already existed at write time and was not overwritten.`
        );
        chunkOutcomes.push({
          chunkIndex: chunkNumber,
          collection: op.collection,
          opCount: 0,
          docIds: [op.id],
          status: 'succeeded',
        });
      }
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : `Transaction restore failed for ${op.collection}.`;
      singletonResults[op.collection] = 'failed';
      failedCollections[op.collection] = (failedCollections[op.collection] || 0) + 1;
      chunkOutcomes.push({
        chunkIndex: chunkNumber,
        collection: op.collection,
        opCount: 1,
        docIds: [op.id],
        status: 'failed',
        error: errorMessage,
      });

      return {
        success: false,
        verified: false,
        totalPlanned: plan.totalToRestore,
        totalWritten,
        succeededCollections,
        failedCollections,
        preservedCollections,
        createdCollections,
        singletonResults,
        chunks: chunkOutcomes,
        failedError: `Restore stopped at chunk ${chunkNumber}/${totalChunks} (${op.collection}): ${errorMessage}`,
        warnings,
      };
    }
  }

  for (let idx = 0; idx < createChunks.length; idx += 1) {
    const chunk = createChunks[idx];
    const overallIdx = singletonOps.length + idx + 1;
    onProgress?.({
      phase: 'writing',
      chunkIndex: overallIdx,
      totalChunks,
      collection: chunk.collection,
      writtenCount: totalWritten,
      totalToWrite: plan.totalToRestore,
    });
    try {
      const batch = writeBatch(db);
      chunk.apply(batch, shopId);
      await batch.commit();

      totalWritten += chunk.docIds.length;
      succeededCollections[chunk.collection] =
        (succeededCollections[chunk.collection] || 0) + chunk.docIds.length;
      createdCollections[chunk.collection] =
        (createdCollections[chunk.collection] || 0) + chunk.docIds.length;
      chunkOutcomes.push({
        chunkIndex: overallIdx,
        collection: chunk.collection,
        opCount: chunk.opCount,
        docIds: chunk.docIds,
        status: 'succeeded',
      });
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : 'Batch write failed.';
      failedCollections[chunk.collection] =
        (failedCollections[chunk.collection] || 0) + chunk.docIds.length;
      chunkOutcomes.push({
        chunkIndex: overallIdx,
        collection: chunk.collection,
        opCount: chunk.opCount,
        docIds: chunk.docIds,
        status: 'failed',
        error: errorMessage,
      });

      return {
        success: false,
        verified: false,
        totalPlanned: plan.totalToRestore,
        totalWritten,
        succeededCollections,
        failedCollections,
        preservedCollections,
        createdCollections,
        singletonResults,
        chunks: chunkOutcomes,
        failedError: `Restore stopped at chunk ${overallIdx}/${totalChunks} (${chunk.collection}): ${errorMessage}`,
        warnings,
      };
    }
  }

  for (let idx = 0; idx < exhaustBatchChunks.length; idx += 1) {
    const chunk = exhaustBatchChunks[idx];
    const overallIdx = singletonOps.length + createChunks.length + idx + 1;
    onProgress?.({
      phase: 'finalizing',
      chunkIndex: overallIdx,
      totalChunks,
      collection: chunk.collection,
      writtenCount: totalWritten,
      totalToWrite: plan.totalToRestore,
    });
    try {
      const batch = writeBatch(db);
      chunk.apply(batch, shopId);
      await batch.commit();
      chunkOutcomes.push({
        chunkIndex: overallIdx,
        collection: chunk.collection,
        opCount: chunk.opCount,
        docIds: chunk.docIds,
        status: 'succeeded',
      });
    } catch (err) {
      const errorMessage =
        err instanceof Error ? err.message : 'Failed to finalize exhausted FIFO batches.';
      failedCollections[chunk.collection] =
        (failedCollections[chunk.collection] || 0) + chunk.docIds.length;
      chunkOutcomes.push({
        chunkIndex: overallIdx,
        collection: chunk.collection,
        opCount: chunk.opCount,
        docIds: chunk.docIds,
        status: 'failed',
        error: errorMessage,
      });
      return {
        success: false,
        verified: false,
        totalPlanned: plan.totalToRestore,
        totalWritten,
        succeededCollections,
        failedCollections,
        preservedCollections,
        createdCollections,
        singletonResults,
        chunks: chunkOutcomes,
        failedError: `Restore wrote records, but failed to finalize exhausted FIFO batch status at chunk ${overallIdx}/${totalChunks}: ${errorMessage}`,
        warnings,
      };
    }
  }

  // Verify restored documents exist in Firestore before reporting completion
  onProgress?.({
    phase: 'verifying',
    chunkIndex: totalChunks,
    totalChunks,
    collection: 'post-restore verification',
    writtenCount: totalWritten,
    totalToWrite: plan.totalToRestore,
  });

  let verified = true;
  const verificationMissing: string[] = [];
  for (const op of plan.operations) {
    if (op.collection === 'settings') {
      const ok = await singletonDocExists(shopId, 'settings', 'general');
      if (!ok) {
        verified = false;
        verificationMissing.push('settings/general (missing)');
      }
    } else if (op.collection === 'storefrontMeta') {
      const ok = await singletonDocExists(shopId, 'storefront', 'meta');
      if (!ok) {
        verified = false;
        verificationMissing.push('storefront/meta (missing)');
      }
    }
  }
  for (const [col, ids] of idsByCol.entries()) {
    const found = new Set(await fetchExistingDocIdsInCollection(shopId, col, ids));
    const missing = ids.filter((id) => !found.has(id));
    if (missing.length > 0) {
      verified = false;
      verificationMissing.push(`${col} (${missing.length} missing)`);
    }
  }

  if (!verified) {
    return {
      success: false,
      verified: false,
      totalPlanned: plan.totalToRestore,
      totalWritten,
      succeededCollections,
      failedCollections,
      preservedCollections,
      createdCollections,
      singletonResults,
      chunks: chunkOutcomes,
      failedError: `Post-restore verification failed: missing restored documents in ${verificationMissing.join(', ')}.`,
      warnings,
    };
  }

  // Rebuild staff/storefront catalog projections non-blockingly for restored products
  if (plan.restoredProductIds.length > 0) {
    void syncCatalogProjectionsForProducts(shopId, plan.restoredProductIds).catch((err) => {
      console.warn('Background catalog projection sync after restore failed:', err);
      enqueueCatalogProjectionRetry(shopId, plan.restoredProductIds);
    });
  }

  // Recreate missing customerPhones uniqueness locks non-destructively for restored customers
  const restoredCustomersWithPhone = plan.operations.filter(
    (op) =>
      op.collection === 'customers' &&
      typeof op.data.phoneNormalized === 'string' &&
      op.data.phoneNormalized.length >= 7
  );
  if (restoredCustomersWithPhone.length > 0 && typeof runTransaction === 'function') {
    for (const op of restoredCustomersWithPhone) {
      const normalized = String(op.data.phoneNormalized);
      const lockId = toCustomerPhoneLockId(normalized);
      if (!lockId) continue;
      const lockRef = doc(db, 'shops', shopId, 'customerPhones', lockId);
      try {
        await runTransaction(db, async (tx) => {
          const snap = await tx.get(lockRef);
          if (snap.exists()) return;
          tx.set(lockRef, {
            ownerUid: shopId,
            customerId: op.id,
            phoneNormalized: normalized.slice(0, 20),
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        });
      } catch {
        // Non-blocking if offline or mocked without customerPhones support
      }
    }
  }

  // Record audit trail non-blockingly (non-fatal if offline/mocked)
  try {
    await setDoc(doc(collection(db, 'shops', shopId, 'auditLogs')), {
      ownerUid: shopId,
      action: 'RESTORE_BACKUP',
      entityType: 'backup',
      entityId: plan.sourceShopId,
      summary: `Restored ${totalWritten} backup records cleanly (schema v${plan.schemaVersion})`.slice(
        0,
        400
      ),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    warnings.push(
      `Restore succeeded, but audit log entry could not be recorded: ${
        err instanceof Error ? err.message : String(err)
      }`
    );
  }

  return {
    success: true,
    verified: true,
    totalPlanned: plan.totalToRestore,
    totalWritten,
    succeededCollections,
    failedCollections,
    preservedCollections,
    createdCollections,
    singletonResults,
    chunks: chunkOutcomes,
    failedError: null,
    warnings,
  };
}
