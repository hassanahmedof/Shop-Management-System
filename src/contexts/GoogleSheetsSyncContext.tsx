import { collection, doc, limit, onSnapshot, query, type Timestamp, where } from 'firebase/firestore';
import type { ReactNode } from 'react';
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import {
  SHEET_TABS,
  SUMMARY_SHEET_TABS,
  type SheetDeletedIdsMap,
  type SheetSyncPayload,
  type SheetTabName,
  type SheetsSyncExecutionMode,
} from '../../shared/googleSheetsSchema';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import {
  type BackgroundEntityType,
  type BackgroundSheetsTask,
  collectPendingDeltaMetadata,
  getDueSheetsTasks,
  getNextSheetsRetryAt,
  getSheetsQueueTasks,
  markSheetsTasksCompleted,
  markSheetsTasksRetryOrFailed,
  retryFailedSheetsTasks,
  subscribeSheetsQueue,
} from '../services/backgroundTaskQueue';
import {
  buildDeltaDailySummaryRows,
  buildDeltaMonthlySummaryRows,
  buildDeltaStaffPerformanceRows,
  buildSheetSyncPayload,
  countSheetSyncRecords,
  getNextMonthKey,
  mapCategoriesAndBrandsRows,
  mapCustomerPaymentsRows,
  mapCustomersRows,
  mapExpensesRows,
  mapInventoryRows,
  mapProductsRows,
  mapPurchaseDetailsRows,
  mapPurchasesRows,
  mapSalesDetailsRows,
  mapSalesRows,
  mapStockAdjustmentsRows,
  mapStockMovementsRows,
  mapSuppliersRows,
  type ShopSnapshotData,
} from '../services/googleSheetsMapper';
import {
  mergeByIdKeepingPrimary,
} from '../services/historyPaginationService';
import {
  ENABLE_GROUP2_SHEETS_DELTA,
  EXPORT_PAGINATION_SIZE,
  fetchAllDocsPaginated,
  fetchDateRangeCollection,
  fetchDocsByIds,
  fetchFullShopSnapshotPaginated,
  fetchMonthTotalsUnfiltered,
  fetchPurchaseItemsByPurchaseId,
  fetchSaleItemsBySaleId,
  mergeLedgerCollections,
  type FiscalPeriodServerTotals,
} from '../services/ledgerQueryService';
import { isNetworkOrOfflineError } from '../services/offlineSyncService';
import {
  deleteSyncJob,
  ensureIntegrationDoc,
  enqueueOrUpdateSyncJob,
} from '../services/sheetsQueueService';
import type {
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  GoogleSheetsIntegration,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  SaleReturn,
  SheetsSyncJob,
  StockAdjustment,
  StockMovement,
} from '../types/shop';
import { getKarachiDateIso, getMonthKey, getPreviousMonthKey } from '../utils/formatters';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import { getSafeUserErrorMessage, isQuotaExhaustedError } from '../utils/userErrorMessage';
import {
  buildPolicyEnforcedResolution,
  classifySheetsSyncError,
  type SheetsErrorResolution,
  SheetsOAuthError,
} from '../utils/sheetsErrorHandling';
import { exportAllTabsWorkbook } from '../utils/sheetsWorkbookExport';
import { useAuth } from './AuthContext';
import { useShopData } from './ShopDataContext';
import { useToast } from './ToastContext';

const ALL_SHEET_NAMES: SheetTabName[] = SHEET_TABS.map((t) => t.name);
const QUEUED_BATCH_JOB_ID = 'pending_auto_batch';
export const SHEETS_CHUNK_MAX_ROWS = 500;

function tsKey(ts?: Timestamp): string {
  if (!ts) return '0';
  return `${ts.seconds || 0}.${ts.nanoseconds || 0}`;
}

export interface ModuleSignatures {
  products: string;
  sales: string;
  saleItems: string;
  salesReturns: string;
  purchases: string;
  purchaseItems: string;
  expenses: string;
  stockMovements: string;
  stockAdjustments: string;
  suppliers: string;
  customers: string;
  customerPayments: string;
  categoriesBrands: string;
  staffMembers: string;
}

export interface SheetsSyncProgress {
  phase: string;
  current: number;
  total: number;
}

export interface SheetsDeltaTrackerState {
  entityIdsByType: Partial<Record<BackgroundEntityType, string[]>>;
  affectedDates: string[];
  deletedIds: SheetDeletedIdsMap;
}

export interface ChunkedSyncBatch {
  sheets: SheetSyncPayload;
  partialTabs: SheetTabName[];
  chunkIndex: number;
  totalChunks: number;
  rowCount: number;
}

export function filterSnapshotForHotSignatures(
  data: ShopSnapshotData,
  hotCutoffIso: string
): ShopSnapshotData {
  if (!hotCutoffIso) return data;
  return {
    products: data.products,
    sales: data.sales.filter((s) => !s.saleDate || s.saleDate >= hotCutoffIso),
    saleItems: data.saleItems.filter((i) => !i.saleDate || i.saleDate >= hotCutoffIso),
    salesReturns: (data.salesReturns || []).filter(
      (r) => !r.returnDate || r.returnDate >= hotCutoffIso
    ),
    purchases: data.purchases.filter(
      (p) => !p.purchaseDate || p.purchaseDate >= hotCutoffIso || (Number(p.balanceDue) || 0) > 0
    ),
    purchaseItems: data.purchaseItems.filter(
      (i) => !i.purchaseDate || i.purchaseDate >= hotCutoffIso
    ),
    expenses: data.expenses.filter((e) => !e.expenseDate || e.expenseDate >= hotCutoffIso),
    stockMovements: data.stockMovements.filter(
      (m) => !m.movementDate || m.movementDate >= hotCutoffIso
    ),
    stockAdjustments: data.stockAdjustments.filter(
      (a) => !a.adjustmentDate || a.adjustmentDate >= hotCutoffIso
    ),
    suppliers: data.suppliers,
    customers: data.customers || [],
    customerPayments: (data.customerPayments || []).filter(
      (cp) => !cp.paymentDate || cp.paymentDate >= hotCutoffIso
    ),
    categories: data.categories,
    brands: data.brands,
    staffMembers: data.staffMembers,
  };
}

export function computeSignaturesIncremental(
  data: ShopSnapshotData,
  prevData: ShopSnapshotData | null,
  prevSigs: ModuleSignatures | null
): ModuleSignatures {
  const customers = data.customers || [];
  const prevCustomers = prevData?.customers || [];
  const customerPayments = data.customerPayments || [];
  const prevCustomerPayments = prevData?.customerPayments || [];
  const salesReturns = data.salesReturns || [];
  const prevSalesReturns = prevData?.salesReturns || [];

  return {
    products:
      prevData && prevSigs && prevData.products === data.products
        ? prevSigs.products
        : data.products
            .map(
              (p) =>
                `${p.id}:${p.name}:${p.currentStock}:${p.damagedStock ?? 0}:${p.purchasePrice}:${p.salePrice}:${p.wholesalePrice}:${p.isActive}:${tsKey(p.updatedAt)}`
            )
            .join('|'),
    sales:
      prevData && prevSigs && prevData.sales === data.sales
        ? prevSigs.sales
        : data.sales
            .map(
              (s) =>
                `${s.id}:${s.saleDate}:${s.saleType || 'retail'}:${s.customerId || ''}:${s.totalAmount}:${s.amountPaid ?? ''}:${s.balanceDue ?? ''}:${s.paymentStatus || ''}:${s.returnedAmount ?? 0}:${s.returnedDueReduced ?? 0}:${s.cashRefunded ?? 0}:${s.creditIssued ?? 0}:${s.creditApplied ?? 0}:${s.paymentMethod}:${s.status}:${s.customerWhatsapp || ''}:${s.customerWhatsappNormalized || ''}:${s.notes}:${tsKey(s.updatedAt)}`
            )
            .join('|'),
    saleItems:
      prevData && prevSigs && prevData.saleItems === data.saleItems
        ? prevSigs.saleItems
        : data.saleItems
            .map(
              (i) =>
                `${i.id}:${i.saleId}:${i.saleType || 'retail'}:${i.quantity}:${i.lineTotal}:${i.purchasePriceAtSale}:${i.returnedBaseQty ?? 0}:${i.returnedAmount ?? 0}:${i.status}:${tsKey(i.updatedAt)}`
            )
            .join('|'),
    salesReturns:
      prevData && prevSigs && prevSalesReturns === salesReturns
        ? prevSigs.salesReturns
        : salesReturns
            .map(
              (r) =>
                `${r.id}:${r.returnDate}:${r.saleId}:${r.totalReturnAmount}:${r.totalDamagedCost}:${r.status}`
            )
            .join('|'),
    purchases:
      prevData && prevSigs && prevData.purchases === data.purchases
        ? prevSigs.purchases
        : data.purchases
            .map(
              (p) =>
                `${p.id}:${p.purchaseDate}:${p.totalAmount}:${p.amountPaid}:${p.balanceDue}:${p.status}:${tsKey(p.updatedAt)}`
            )
            .join('|'),
    purchaseItems:
      prevData && prevSigs && prevData.purchaseItems === data.purchaseItems
        ? prevSigs.purchaseItems
        : data.purchaseItems
            .map(
              (i) =>
                `${i.id}:${i.purchaseId}:${i.quantity}:${i.lineTotal}:${i.status}:${tsKey(i.updatedAt)}`
            )
            .join('|'),
    expenses:
      prevData && prevSigs && prevData.expenses === data.expenses
        ? prevSigs.expenses
        : data.expenses
            .map(
              (e) =>
                `${e.id}:${e.title}:${e.amount}:${e.expenseDate}:${e.categoryName}:${e.paymentMethod}:${tsKey(e.updatedAt)}`
            )
            .join('|'),
    stockMovements:
      prevData && prevSigs && prevData.stockMovements === data.stockMovements
        ? prevSigs.stockMovements
        : data.stockMovements
            .map((m) => `${m.id}:${m.productId}:${m.quantityChange}:${m.newStock}`)
            .join('|'),
    stockAdjustments:
      prevData && prevSigs && prevData.stockAdjustments === data.stockAdjustments
        ? prevSigs.stockAdjustments
        : data.stockAdjustments
            .map((a) => `${a.id}:${a.productId}:${a.adjustmentType}:${a.quantity}`)
            .join('|'),
    suppliers:
      prevData && prevSigs && prevData.suppliers === data.suppliers
        ? prevSigs.suppliers
        : data.suppliers
            .map(
              (s) =>
                `${s.id}:${s.name}:${s.phone}:${s.totalPurchased}:${s.totalPaid}:${s.outstandingBalance}:${tsKey(s.updatedAt)}`
            )
            .join('|'),
    customers:
      prevData && prevSigs && prevCustomers === customers
        ? prevSigs.customers
        : customers
            .map(
              (c) =>
                `${c.id}:${c.name}:${c.phone}:${c.phoneNormalized || ''}:${c.creditLimit ?? ''}:${c.totalBilled}:${c.totalPaid}:${c.outstandingBalance}:${c.creditBalance ?? 0}:${c.totalReturned ?? 0}:${c.isActive !== false}:${tsKey(c.updatedAt)}`
            )
            .join('|'),
    customerPayments:
      prevData && prevSigs && prevCustomerPayments === customerPayments
        ? prevSigs.customerPayments
        : customerPayments
            .map(
              (cp) =>
                `${cp.id}:${cp.paymentDate}:${cp.customerId}:${cp.amount}:${cp.paymentMethod}`
            )
            .join('|'),
    categoriesBrands:
      prevData &&
      prevSigs &&
      prevData.categories === data.categories &&
      prevData.brands === data.brands
        ? prevSigs.categoriesBrands
        : [
            ...data.categories.map((c) => `c:${c.id}:${c.name}:${tsKey(c.updatedAt)}`),
            ...data.brands.map((b) => `b:${b.id}:${b.name}:${tsKey(b.updatedAt)}`),
          ].join('|'),
    staffMembers:
      prevData && prevSigs && prevData.staffMembers === data.staffMembers
        ? prevSigs.staffMembers
        : data.staffMembers
            .map((st) => `${st.id}:${st.name}:${st.isActive}:${tsKey(st.updatedAt)}`)
            .join('|'),
  };
}

export function getDirtyTabsFromSigDiff(
  prev: ModuleSignatures,
  next: ModuleSignatures
): SheetTabName[] {
  const dirty = new Set<SheetTabName>();
  if (prev.products !== next.products) {
    dirty.add('Products');
    dirty.add('Inventory');
    dirty.add('Daily Summary');
  }
  if (prev.sales !== next.sales || prev.saleItems !== next.saleItems) {
    dirty.add('Sales');
    dirty.add('Sales Details');
    dirty.add('Daily Summary');
    dirty.add('Monthly Summary');
    dirty.add('Staff Performance');
  }
  if (prev.salesReturns !== next.salesReturns) {
    dirty.add('Sales');
    dirty.add('Sales Details');
    dirty.add('Daily Summary');
    dirty.add('Monthly Summary');
    dirty.add('Staff Performance');
    dirty.add('Customers');
    dirty.add('Products');
    dirty.add('Inventory');
  }
  if (prev.purchases !== next.purchases || prev.purchaseItems !== next.purchaseItems) {
    dirty.add('Purchases');
    dirty.add('Purchase Details');
    dirty.add('Daily Summary');
    dirty.add('Monthly Summary');
  }
  if (prev.expenses !== next.expenses) {
    dirty.add('Expenses');
    dirty.add('Daily Summary');
    dirty.add('Monthly Summary');
  }
  if (prev.stockMovements !== next.stockMovements) {
    dirty.add('Stock Movements');
    dirty.add('Daily Summary');
  }
  if (prev.stockAdjustments !== next.stockAdjustments) {
    dirty.add('Stock Adjustments');
  }
  if (prev.suppliers !== next.suppliers) {
    dirty.add('Suppliers');
  }
  if (prev.customers !== next.customers) {
    dirty.add('Customers');
  }
  if (prev.customerPayments !== next.customerPayments) {
    dirty.add('Customer Payments');
    dirty.add('Customers');
    dirty.add('Sales');
  }
  if (prev.categoriesBrands !== next.categoriesBrands) {
    dirty.add('Categories & Brands');
  }
  if (prev.staffMembers !== next.staffMembers) {
    dirty.add('Staff Performance');
  }
  return Array.from(dirty);
}

function mergeDeltaTrackers(
  a: SheetsDeltaTrackerState,
  b: SheetsDeltaTrackerState
): SheetsDeltaTrackerState {
  const entityIdsByType: Partial<Record<BackgroundEntityType, string[]>> = {};
  const allTypes = new Set<BackgroundEntityType>([
    ...(Object.keys(a.entityIdsByType) as BackgroundEntityType[]),
    ...(Object.keys(b.entityIdsByType) as BackgroundEntityType[]),
  ]);
  for (const t of allTypes) {
    const merged = Array.from(
      new Set([...(a.entityIdsByType[t] || []), ...(b.entityIdsByType[t] || [])].filter(Boolean))
    );
    if (merged.length > 0) entityIdsByType[t] = merged;
  }

  const deletedIds: SheetDeletedIdsMap = {};
  const delTabs = new Set<SheetTabName>([
    ...(Object.keys(a.deletedIds) as SheetTabName[]),
    ...(Object.keys(b.deletedIds) as SheetTabName[]),
  ]);
  for (const tab of delTabs) {
    const merged = Array.from(
      new Set([...(a.deletedIds[tab] || []), ...(b.deletedIds[tab] || [])].filter(Boolean))
    );
    if (merged.length > 0) deletedIds[tab] = merged;
  }

  const affectedDates = Array.from(
    new Set([...a.affectedDates, ...b.affectedDates].filter(Boolean))
  ).sort();

  return { entityIdsByType, affectedDates, deletedIds };
}

export function detectHotWindowDelta(
  prevHot: ShopSnapshotData,
  nextHot: ShopSnapshotData,
  hotCutoffIso: string
): SheetsDeltaTrackerState {
  const entitySets: Partial<Record<BackgroundEntityType, Set<string>>> = {};
  const dates = new Set<string>();
  const deletedSets: Partial<Record<SheetTabName, Set<string>>> = {};

  const addId = (type: BackgroundEntityType, id: string) => {
    if (!id) return;
    if (!entitySets[type]) entitySets[type] = new Set();
    entitySets[type]!.add(id);
  };
  const addDel = (tab: SheetTabName, id: string) => {
    if (!id) return;
    if (!deletedSets[tab]) deletedSets[tab] = new Set();
    deletedSets[tab]!.add(id);
  };

  const diffCollection = <T extends { id: string }>(
    prevList: T[],
    nextList: T[],
    sigFn: (item: T) => string,
    onChanged: (item: T, prevItem?: T) => void,
    onRemoved: (prevItem: T) => void
  ) => {
    const prevMap = new Map(prevList.map((i) => [i.id, i]));
    const nextMap = new Map(nextList.map((i) => [i.id, i]));
    for (const item of nextList) {
      const prev = prevMap.get(item.id);
      if (!prev || sigFn(prev) !== sigFn(item)) {
        onChanged(item, prev);
      }
    }
    for (const prev of prevList) {
      if (!nextMap.has(prev.id)) {
        onRemoved(prev);
      }
    }
  };

  diffCollection(
    prevHot.products,
    nextHot.products,
    (p) =>
      `${p.name}:${p.currentStock}:${p.damagedStock ?? 0}:${p.purchasePrice}:${p.salePrice}:${p.wholesalePrice}:${p.isActive}:${tsKey(p.updatedAt)}`,
    (p) => addId('product', p.id),
    (p) => {
      addDel('Products', p.id);
      addDel('Inventory', p.id);
    }
  );

  diffCollection(
    prevHot.sales,
    nextHot.sales,
    (s) =>
      `${s.saleDate}:${s.saleType || 'retail'}:${s.customerId || ''}:${s.totalAmount}:${s.amountPaid ?? ''}:${s.balanceDue ?? ''}:${s.paymentStatus || ''}:${s.returnedAmount ?? 0}:${s.returnedDueReduced ?? 0}:${s.cashRefunded ?? 0}:${s.creditIssued ?? 0}:${s.creditApplied ?? 0}:${s.paymentMethod}:${s.status}:${s.customerWhatsapp || ''}:${s.customerWhatsappNormalized || ''}:${s.notes}:${tsKey(s.updatedAt)}`,
    (s, prev) => {
      addId('sale', s.id);
      if (s.saleDate) dates.add(s.saleDate);
      if (prev?.saleDate && (!hotCutoffIso || prev.saleDate >= hotCutoffIso)) {
        dates.add(prev.saleDate);
      }
    },
    (prev) => {
      if (!hotCutoffIso || prev.saleDate >= hotCutoffIso) {
        addDel('Sales', prev.id);
        if (prev.saleDate) dates.add(prev.saleDate);
      }
    }
  );

  diffCollection(
    prevHot.saleItems,
    nextHot.saleItems,
    (i) =>
      `${i.saleId}:${i.saleDate}:${i.saleType || 'retail'}:${i.quantity}:${i.lineTotal}:${i.purchasePriceAtSale}:${i.returnedBaseQty ?? 0}:${i.returnedAmount ?? 0}:${i.status}:${tsKey(i.updatedAt)}`,
    (i, prev) => {
      if (i.saleId) addId('sale', i.saleId);
      if (i.saleDate) dates.add(i.saleDate);
      if (prev?.saleDate && (!hotCutoffIso || prev.saleDate >= hotCutoffIso)) {
        dates.add(prev.saleDate);
      }
    },
    (prev) => {
      if (!hotCutoffIso || prev.saleDate >= hotCutoffIso) {
        addDel('Sales Details', prev.id);
        if (prev.saleDate) dates.add(prev.saleDate);
      }
    }
  );

  diffCollection(
    prevHot.salesReturns || [],
    nextHot.salesReturns || [],
    (r) => `${r.returnDate}:${r.saleId}:${r.totalReturnAmount}:${r.totalDamagedCost}:${r.status}`,
    (r) => {
      if (r.saleId) addId('sale', r.saleId);
      if (r.customerId) addId('customer', r.customerId);
      if (r.returnDate) dates.add(r.returnDate);
      if (r.saleDate && (!hotCutoffIso || r.saleDate >= hotCutoffIso)) dates.add(r.saleDate);
    },
    (prev) => {
      if (prev.returnDate) dates.add(prev.returnDate);
    }
  );

  diffCollection(
    prevHot.purchases,
    nextHot.purchases,
    (p) =>
      `${p.purchaseDate}:${p.totalAmount}:${p.amountPaid}:${p.balanceDue}:${p.status}:${tsKey(p.updatedAt)}`,
    (p, prev) => {
      addId('purchase', p.id);
      if (p.purchaseDate) dates.add(p.purchaseDate);
      if (prev?.purchaseDate && (!hotCutoffIso || prev.purchaseDate >= hotCutoffIso)) {
        dates.add(prev.purchaseDate);
      }
    },
    (prev) => {
      if (!hotCutoffIso || prev.purchaseDate >= hotCutoffIso) {
        addDel('Purchases', prev.id);
        if (prev.purchaseDate) dates.add(prev.purchaseDate);
      }
    }
  );

  diffCollection(
    prevHot.purchaseItems,
    nextHot.purchaseItems,
    (i) =>
      `${i.purchaseId}:${i.purchaseDate}:${i.quantity}:${i.lineTotal}:${i.status}:${tsKey(i.updatedAt)}`,
    (i, prev) => {
      if (i.purchaseId) addId('purchase', i.purchaseId);
      if (i.purchaseDate) dates.add(i.purchaseDate);
      if (prev?.purchaseDate && (!hotCutoffIso || prev.purchaseDate >= hotCutoffIso)) {
        dates.add(prev.purchaseDate);
      }
    },
    (prev) => {
      if (!hotCutoffIso || prev.purchaseDate >= hotCutoffIso) {
        addDel('Purchase Details', prev.id);
        if (prev.purchaseDate) dates.add(prev.purchaseDate);
      }
    }
  );

  diffCollection(
    prevHot.expenses,
    nextHot.expenses,
    (e) =>
      `${e.title}:${e.amount}:${e.expenseDate}:${e.categoryName}:${e.paymentMethod}:${tsKey(e.updatedAt)}`,
    (e, prev) => {
      addId('expense', e.id);
      if (e.expenseDate) dates.add(e.expenseDate);
      if (prev?.expenseDate && (!hotCutoffIso || prev.expenseDate >= hotCutoffIso)) {
        dates.add(prev.expenseDate);
      }
    },
    (prev) => {
      if (!hotCutoffIso || prev.expenseDate >= hotCutoffIso) {
        addDel('Expenses', prev.id);
        if (prev.expenseDate) dates.add(prev.expenseDate);
      }
    }
  );

  diffCollection(
    prevHot.stockMovements,
    nextHot.stockMovements,
    (m) => `${m.productId}:${m.quantityChange}:${m.newStock}`,
    (m) => {
      if (m.movementDate) dates.add(m.movementDate);
    },
    (prev) => {
      if (!hotCutoffIso || prev.movementDate >= hotCutoffIso) {
        if (prev.movementDate) dates.add(prev.movementDate);
      }
    }
  );

  diffCollection(
    prevHot.stockAdjustments,
    nextHot.stockAdjustments,
    (a) => `${a.productId}:${a.adjustmentType}:${a.quantity}`,
    (a) => {
      addId('stock_adjustment', a.id);
      if (a.adjustmentDate) dates.add(a.adjustmentDate);
    },
    (prev) => {
      if (!hotCutoffIso || prev.adjustmentDate >= hotCutoffIso) {
        addDel('Stock Adjustments', prev.id);
      }
    }
  );

  diffCollection(
    prevHot.suppliers,
    nextHot.suppliers,
    (s) =>
      `${s.name}:${s.phone}:${s.totalPurchased}:${s.totalPaid}:${s.outstandingBalance}:${tsKey(s.updatedAt)}`,
    (s) => addId('supplier', s.id),
    (prev) => addDel('Suppliers', prev.id)
  );

  diffCollection(
    prevHot.customers || [],
    nextHot.customers || [],
    (c) =>
      `${c.name}:${c.phone}:${c.phoneNormalized || ''}:${c.creditLimit ?? ''}:${c.totalBilled}:${c.totalPaid}:${c.outstandingBalance}:${c.creditBalance ?? 0}:${c.totalReturned ?? 0}:${c.isActive !== false}:${tsKey(c.updatedAt)}`,
    (c) => addId('customer', c.id),
    (prev) => addDel('Customers', prev.id)
  );

  diffCollection(
    prevHot.customerPayments || [],
    nextHot.customerPayments || [],
    (cp) => `${cp.paymentDate}:${cp.customerId}:${cp.amount}:${cp.paymentMethod}`,
    (cp) => {
      addId('customer_payment', cp.id);
      if (cp.customerId) addId('customer', cp.customerId);
    },
    (prev) => {
      if (!hotCutoffIso || prev.paymentDate >= hotCutoffIso) {
        addDel('Customer Payments', prev.id);
      }
    }
  );

  diffCollection(
    prevHot.categories,
    nextHot.categories,
    (c) => `${c.name}:${tsKey(c.updatedAt)}`,
    (c) => addId('category_brand', `cat_${c.id}`),
    (prev) => addDel('Categories & Brands', `cat_${prev.id}`)
  );

  diffCollection(
    prevHot.brands,
    nextHot.brands,
    (b) => `${b.name}:${tsKey(b.updatedAt)}`,
    (b) => addId('category_brand', `brand_${b.id}`),
    (prev) => addDel('Categories & Brands', `brand_${prev.id}`)
  );

  const entityIdsByType: Partial<Record<BackgroundEntityType, string[]>> = {};
  for (const [k, s] of Object.entries(entitySets)) {
    if (s && s.size > 0) {
      entityIdsByType[k as BackgroundEntityType] = Array.from(s);
    }
  }

  const deletedIds: SheetDeletedIdsMap = {};
  for (const [k, s] of Object.entries(deletedSets)) {
    if (s && s.size > 0) {
      deletedIds[k as SheetTabName] = Array.from(s);
    }
  }

  return {
    entityIdsByType,
    affectedDates: Array.from(dates).sort(),
    deletedIds,
  };
}

export function chunkFullSheetSyncPayload(
  payload: SheetSyncPayload,
  maxRowsPerChunk = SHEETS_CHUNK_MAX_ROWS
): ChunkedSyncBatch[] {
  const safeMax = Math.max(50, Math.floor(maxRowsPerChunk));
  const rawEntries: Array<{
    tab: SheetTabName;
    rows: NonNullable<SheetSyncPayload[SheetTabName]>;
    isPartial: boolean;
  }> = [];

  const summaryTabSet = new Set<SheetTabName>(SUMMARY_SHEET_TABS);

  for (const tabDef of SHEET_TABS) {
    const tabName = tabDef.name;
    if (!(tabName in payload)) continue;
    const rows = payload[tabName] || [];
    if (rows.length === 0) {
      rawEntries.push({ tab: tabName, rows: [], isPartial: false });
      continue;
    }

    const totalSlices = Math.ceil(rows.length / safeMax);
    for (let i = 0; i < totalSlices; i += 1) {
      const slice = rows.slice(i * safeMax, (i + 1) * safeMax);
      const isSummary = summaryTabSet.has(tabName);
      // For summary tabs: slice 0 does a clean top replacement (not partial); overflow slices
      // append/upsert by key cleanly as partial. For upsert tabs: earlier slices mark partial so
      // omitted-entry delete sweep runs only once on the final slice.
      const isPartial = isSummary ? i > 0 : totalSlices > 1 && i < totalSlices - 1;
      rawEntries.push({ tab: tabName, rows: slice, isPartial });
    }
  }

  if (rawEntries.length === 0) return [];

  const batches: Array<{
    sheets: SheetSyncPayload;
    partialTabs: Set<SheetTabName>;
    rowCount: number;
  }> = [];

  let currentSheets: SheetSyncPayload = {};
  let currentPartial = new Set<SheetTabName>();
  let currentRows = 0;

  const flushBatch = () => {
    if (Object.keys(currentSheets).length === 0) return;
    batches.push({
      sheets: currentSheets,
      partialTabs: currentPartial,
      rowCount: currentRows,
    });
    currentSheets = {};
    currentPartial = new Set<SheetTabName>();
    currentRows = 0;
  };

  for (const entry of rawEntries) {
    const tabAlreadyInCurrent = entry.tab in currentSheets;
    const wouldExceedRows =
      Object.keys(currentSheets).length > 0 && currentRows + entry.rows.length > safeMax;

    if (tabAlreadyInCurrent || wouldExceedRows) {
      flushBatch();
    }

    currentSheets[entry.tab] = entry.rows;
    if (entry.isPartial) {
      currentPartial.add(entry.tab);
    }
    currentRows += entry.rows.length;
  }
  flushBatch();

  const totalChunks = batches.length;
  return batches.map((b, idx) => ({
    sheets: b.sheets,
    partialTabs: Array.from(b.partialTabs),
    chunkIndex: idx,
    totalChunks,
    rowCount: b.rowCount,
  }));
}

interface SheetsCapabilities {
  loaded: boolean;
  serviceAccountConfigured: boolean;
  serviceAccountSource: 'vault' | 'env' | 'none';
  serviceAccountEmail: string | null;
  serviceAccountProjectId: string | null;
  serviceAccountStatus: 'active' | 'not_configured' | 'invalid_format';
  serviceAccountDiagnostic: string | null;
  defaultSpreadsheetId: string | null;
}

export interface SaveServiceAccountResult {
  serviceAccountEmail: string | null;
  serviceAccountProjectId: string | null;
  serviceAccountSource: 'vault' | 'env' | 'none';
}

export interface GoogleSheetsSyncContextValue {
  integration: GoogleSheetsIntegration | null;
  queueJobs: SheetsSyncJob[];
  firebaseConnected: boolean;
  sheetsAuthorized: boolean;
  serviceAccountConfigured: boolean;
  serviceAccountSource: 'vault' | 'env' | 'none';
  serviceAccountEmail: string | null;
  serviceAccountProjectId: string | null;
  serviceAccountStatus: 'active' | 'not_configured' | 'invalid_format';
  serviceAccountDiagnostic: string | null;
  isSyncing: boolean;
  syncProgress: SheetsSyncProgress | null;
  pendingCount: number;
  completedCount: number;
  failedCount: number;
  sheetsQueueTasks: BackgroundSheetsTask[];
  consecutiveFailures: number;
  lastError: string | null;
  lastErrorResolution: SheetsErrorResolution | null;
  connectAndInitializeSheets: () => Promise<void>;
  linkSpreadsheet: (urlOrId: string) => Promise<void>;
  syncNow: (
    tabs?: SheetTabName[],
    explicitToken?: string,
    options?: { fullResync?: boolean }
  ) => Promise<void>;
  cancelSync: () => void;
  retryQueuedJobs: () => Promise<void>;
  refreshCapabilities: () => Promise<void>;
  saveServiceAccountJson: (rawJson: string) => Promise<SaveServiceAccountResult>;
  removeServiceAccount: () => Promise<void>;
  setAutoSyncEnabled: (enabled: boolean) => Promise<void>;
  clearSyncError: () => void;
  markPolicyEnforcedEncountered: () => void;
  exportWorkbook: (options?: {
    onProgress?: (progress: {
      step: number;
      totalSteps: number;
      collection: string;
      loaded: number;
      total: number | null;
    }) => void;
  }) => Promise<{ filename: string; totalRows: number; tabCount: number }>;
}

const GoogleSheetsSyncContext = createContext<GoogleSheetsSyncContextValue | null>(null);

export function GoogleSheetsSyncProvider({
  children,
  onNavigateToSettings,
}: {
  children: ReactNode;
  onNavigateToSettings?: () => void;
}) {
  const {
    user,
    sessionRole,
    shopId,
    shopReady,
    googleSheetsAccessToken,
    authorizeGoogleSheets,
    clearGoogleSheetsToken,
  } = useAuth();
  const shopData = useShopData();
  const { showToast } = useToast();

  const [integration, setIntegration] = useState<GoogleSheetsIntegration | null>(null);
  const [queueJobs, setQueueJobs] = useState<SheetsSyncJob[]>([]);
  const [bgTasks, setBgTasks] = useState<BackgroundSheetsTask[]>([]);
  const [integrationLoaded, setIntegrationLoaded] = useState(false);
  const [isSyncing, setIsSyncing] = useState(false);
  const [syncProgress, setSyncProgress] = useState<SheetsSyncProgress | null>(null);
  const [consecutiveFailures, setConsecutiveFailures] = useState(0);
  const [isOnline, setIsOnline] = useState(() =>
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [localError, setLocalError] = useState<string | null>(null);
  const [localErrorResolution, setLocalErrorResolution] =
    useState<SheetsErrorResolution | null>(null);
  const [capabilities, setCapabilities] = useState<SheetsCapabilities>({
    loaded: false,
    serviceAccountConfigured: false,
    serviceAccountSource: 'none',
    serviceAccountEmail: null,
    serviceAccountProjectId: null,
    serviceAccountStatus: 'not_configured',
    serviceAccountDiagnostic: null,
    defaultSpreadsheetId: null,
  });

  const latestDataRef = useRef<ShopSnapshotData>({
    products: [],
    sales: [],
    saleItems: [],
    salesReturns: [],
    customerCredits: [],
    purchases: [],
    purchaseItems: [],
    expenses: [],
    stockMovements: [],
    stockAdjustments: [],
    suppliers: [],
    customers: [],
    customerPayments: [],
    categories: [],
    brands: [],
    staffMembers: [],
  });
  latestDataRef.current = {
    products: shopData.products,
    sales: shopData.sales,
    saleItems: shopData.saleItems,
    salesReturns: shopData.salesReturns,
    customerCredits: shopData.customerCredits,
    purchases: shopData.purchases,
    purchaseItems: shopData.purchaseItems,
    expenses: shopData.expenses,
    stockMovements: shopData.stockMovements,
    stockAdjustments: shopData.stockAdjustments,
    suppliers: shopData.suppliers,
    customers: shopData.customers,
    customerPayments: shopData.customerPayments,
    categories: shopData.categories,
    brands: shopData.brands,
    staffMembers: shopData.staffMembers,
  };

  const hotWindowCutoffIsoRef = useRef(shopData.hotWindowCutoffIso);
  hotWindowCutoffIsoRef.current = shopData.hotWindowCutoffIso;

  const integrationRef = useRef<GoogleSheetsIntegration | null>(null);
  integrationRef.current = integration;

  const integrationLoadedRef = useRef(false);
  integrationLoadedRef.current = integrationLoaded;

  const queueJobsRef = useRef<SheetsSyncJob[]>([]);
  queueJobsRef.current = queueJobs;

  const tokenRef = useRef<string | null>(null);
  tokenRef.current = googleSheetsAccessToken;

  const capabilitiesRef = useRef<SheetsCapabilities>(capabilities);
  capabilitiesRef.current = capabilities;

  const userRef = useRef(user);
  userRef.current = user;

  const prevSigRef = useRef<ModuleSignatures | null>(null);
  const prevSigDataRef = useRef<ShopSnapshotData | null>(null);
  const pendingAutoDeltaRef = useRef<SheetsDeltaTrackerState>({
    entityIdsByType: {},
    affectedDates: [],
    deletedIds: {},
  });
  const dirtyTabsRef = useRef<Set<SheetTabName>>(new Set());
  const debounceTimerRef = useRef<number | null>(null);
  const retryTimerRef = useRef<number | null>(null);
  const syncInFlightRef = useRef(false);
  const syncAbortControllerRef = useRef<AbortController | null>(null);
  const syncCancelledRef = useRef(false);
  const initialEnsureTriggeredRef = useRef<string>('');
  const initialQueueDrainRef = useRef<string>('');
  const consecutiveFailuresRef = useRef(0);
  const threeFailureToastFiredRef = useRef(false);

  const recordSyncFailure = useCallback(() => {
    const next = consecutiveFailuresRef.current + 1;
    consecutiveFailuresRef.current = next;
    setConsecutiveFailures(next);
  }, []);

  const resetSyncFailures = useCallback(() => {
    consecutiveFailuresRef.current = 0;
    threeFailureToastFiredRef.current = false;
    setConsecutiveFailures(0);
  }, []);

  useEffect(() => {
    if (sessionRole !== 'owner') return;
    if (consecutiveFailures >= 3 && !threeFailureToastFiredRef.current) {
      threeFailureToastFiredRef.current = true;
      showToast({
        id: 'sheets-consecutive-fail',
        title: 'Sync Failed',
        tone: 'error',
        message:
          'Google Sheets synchronization failed 3 consecutive times. Check your integration status in Settings.',
        actionLabel: onNavigateToSettings ? 'Go to Settings' : undefined,
        onAction: onNavigateToSettings,
        durationMs: 16000,
      });
    }
  }, [sessionRole, consecutiveFailures, showToast, onNavigateToSettings]);

  useEffect(() => {
    const onOnline = () => setIsOnline(true);
    const onOffline = () => setIsOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  // Subscribe to Owner-only Firestore integration metadata & sync queue
  useEffect(() => {
    if (!user || sessionRole !== 'owner' || !shopId || !shopReady) {
      setIntegration(null);
      setQueueJobs([]);
      setIntegrationLoaded(false);
      prevSigRef.current = null;
      return;
    }

    const intPath = `shops/${shopId}/integrations/googleSheets`;
    const intRef = doc(db, 'shops', shopId, 'integrations', 'googleSheets');
    const unsubInt = onSnapshot(
      intRef,
      (snap) => {
        if (snap.exists()) {
          setIntegration({
            id: snap.id,
            ...(snap.data() as Omit<GoogleSheetsIntegration, 'id'>),
          });
        } else {
          setIntegration(null);
        }
        setIntegrationLoaded(true);
      },
      (err) => {
        setIntegrationLoaded(true);
        if (isNetworkOrOfflineError(err)) return;
        handleFirestoreError(err, OperationType.GET, intPath);
      }
    );

    const queuePath = `shops/${shopId}/sheetsSyncQueue`;
    const queueQ = query(
      collection(db, 'shops', shopId, 'sheetsSyncQueue'),
      where('ownerUid', '==', shopId),
      limit(50)
    );
    const unsubQueue = onSnapshot(
      queueQ,
      (snap) => {
        setQueueJobs(
          snap.docs.map((d) => ({
            id: d.id,
            ...(d.data() as Omit<SheetsSyncJob, 'id'>),
          }))
        );
      },
      (err) => {
        if (isNetworkOrOfflineError(err)) return;
        handleFirestoreError(err, OperationType.LIST, queuePath);
      }
    );

    return () => {
      unsubInt();
      unsubQueue();
    };
  }, [user, sessionRole, shopId, shopReady]);

  // Subscribe to persistent localStorage Google Sheets background task queue
  useEffect(() => {
    if (!user || sessionRole !== 'owner' || !shopId || !shopReady) {
      setBgTasks([]);
      return;
    }
    setBgTasks(getSheetsQueueTasks(shopId));
    return subscribeSheetsQueue(() => {
      setBgTasks(getSheetsQueueTasks(shopId));
    });
  }, [user, sessionRole, shopId, shopReady]);

  const fetchCapabilities = useCallback(async () => {
    const currentUser = userRef.current;
    if (!currentUser || sessionRole !== 'owner' || !shopId || !shopReady) {
      setCapabilities({
        loaded: false,
        serviceAccountConfigured: false,
        serviceAccountSource: 'none',
        serviceAccountEmail: null,
        serviceAccountProjectId: null,
        serviceAccountStatus: 'not_configured',
        serviceAccountDiagnostic: null,
        defaultSpreadsheetId: null,
      });
      return;
    }

    try {
      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/admin/sheets/capabilities', {
        headers: { Authorization: `Bearer ${idToken}` },
      });
      if (!res.ok) {
        throw new Error(`HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        serviceAccountConfigured?: boolean;
        serviceAccountSource?: 'vault' | 'env' | 'none';
        serviceAccountEmail?: string | null;
        serviceAccountProjectId?: string | null;
        serviceAccountStatus?: 'active' | 'not_configured' | 'invalid_format';
        serviceAccountDiagnostic?: string | null;
        defaultSpreadsheetId?: string | null;
      };
      setCapabilities({
        loaded: true,
        serviceAccountConfigured: Boolean(data.serviceAccountConfigured),
        serviceAccountSource:
          data.serviceAccountSource || (data.serviceAccountConfigured ? 'env' : 'none'),
        serviceAccountEmail: data.serviceAccountEmail || null,
        serviceAccountProjectId: data.serviceAccountProjectId || null,
        serviceAccountStatus:
          data.serviceAccountStatus ||
          (data.serviceAccountConfigured ? 'active' : 'not_configured'),
        serviceAccountDiagnostic: data.serviceAccountDiagnostic || null,
        defaultSpreadsheetId: data.defaultSpreadsheetId || null,
      });
    } catch {
      setCapabilities((prev) => ({ ...prev, loaded: true }));
    }
  }, [sessionRole, shopId, shopReady]);

  // Query server-side Google Sheets capabilities (Service Account / default Spreadsheet ID)
  useEffect(() => {
    if (!user || sessionRole !== 'owner' || !shopId || !shopReady) {
      setCapabilities({
        loaded: false,
        serviceAccountConfigured: false,
        serviceAccountSource: 'none',
        serviceAccountEmail: null,
        serviceAccountProjectId: null,
        serviceAccountStatus: 'not_configured',
        serviceAccountDiagnostic: null,
        defaultSpreadsheetId: null,
      });
      return;
    }

    void fetchCapabilities();
  }, [user, sessionRole, shopId, shopReady, fetchCapabilities]);

  const clearScheduledRetry = () => {
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
  };

  const countRecordsForTabs = (tabs: SheetTabName[], data: ShopSnapshotData): number =>
    countSheetSyncRecords(data, tabs);

  const persistPendingJob = useCallback(
    async (
      tabs: SheetTabName[],
      status: 'pending' | 'failed',
      errorMessage: string,
      retryCount: number
    ) => {
      if (!shopId || sessionRole !== 'owner') return;
      const existing = queueJobsRef.current.find((j) => j.id === QUEUED_BATCH_JOB_ID);
      const mergedTabs = Array.from(
        new Set<SheetTabName>([
          ...((existing?.targetSheets || []) as SheetTabName[]),
          ...tabs,
        ])
      );
      const recordCount = countRecordsForTabs(mergedTabs, latestDataRef.current);
      await enqueueOrUpdateSyncJob(
        shopId,
        {
          id: QUEUED_BATCH_JOB_ID,
          jobType: mergedTabs.length >= ALL_SHEET_NAMES.length ? 'full' : 'incremental',
          targetSheets: mergedTabs,
          recordCount,
          status,
          retryCount,
          lastError: errorMessage,
          summary: `${mergedTabs.length} worksheet(s) queued for synchronization`,
        },
        integrationLoadedRef.current ? { knownExisting: existing ?? null } : undefined
      ).catch((err) => {
        console.error('Failed to persist sync queue job:', err);
      });
    },
    [shopId, sessionRole]
  );

  const executeSync = useCallback(
    async (
      tabsToSync: SheetTabName[],
      options?: {
        explicitToken?: string;
        throwOnError?: boolean;
        retryAttempt?: number;
        forceFullChunked?: boolean;
      }
    ) => {
      const currentUser = userRef.current;
      if (!currentUser || !shopId || sessionRole !== 'owner') return;
      if (tabsToSync.length === 0) return;

      const accessToken = options?.explicitToken || tokenRef.current;
      const hasServerServiceAccount = capabilitiesRef.current.serviceAccountConfigured;
      const attempt = options?.retryAttempt ?? 0;
      const syncStartedAt = Date.now();
      const syncedTabSet = new Set<SheetTabName>(tabsToSync);
      const coveredBgTaskIds = getSheetsQueueTasks(shopId)
        .filter(
          (t) =>
            t.status === 'pending' &&
            t.createdAtMs <= syncStartedAt &&
            (tabsToSync.length >= ALL_SHEET_NAMES.length ||
              t.targetSheets.some((tab) => syncedTabSet.has(tab)))
        )
        .map((t) => t.id);

      if (typeof navigator !== 'undefined' && !navigator.onLine) {
        const resolution = classifySheetsSyncError({
          message: 'Device is offline.',
          serviceAccountConfigured: capabilitiesRef.current.serviceAccountConfigured,
          serviceAccountEmail: capabilitiesRef.current.serviceAccountEmail,
          serviceAccountStatus: capabilitiesRef.current.serviceAccountStatus,
          serviceAccountDiagnostic: capabilitiesRef.current.serviceAccountDiagnostic,
        });
        setLocalError(resolution.summary);
        setLocalErrorResolution(resolution);
        markSheetsTasksRetryOrFailed(shopId, coveredBgTaskIds, resolution.summary, {
          deferWithoutPenalty: true,
        });
        await persistPendingJob(tabsToSync, 'pending', resolution.summary, attempt);
        if (options?.throwOnError) throw new SheetsOAuthError(resolution);
        return;
      }

      if (!accessToken && !hasServerServiceAccount) {
        const resolution = classifySheetsSyncError({
          code: 'GOOGLE_TOKEN_MISSING',
          status: 401,
          message:
            capabilitiesRef.current.serviceAccountDiagnostic ||
            'Google Sheets authorization needed.',
          serviceAccountConfigured: false,
          serviceAccountEmail: null,
          serviceAccountStatus: capabilitiesRef.current.serviceAccountStatus,
          serviceAccountDiagnostic: capabilitiesRef.current.serviceAccountDiagnostic,
        });
        setLocalError(resolution.summary);
        setLocalErrorResolution(resolution);
        recordSyncFailure();
        markSheetsTasksRetryOrFailed(shopId, coveredBgTaskIds, resolution.summary, {
          deferWithoutPenalty: true,
        });
        await persistPendingJob(tabsToSync, 'pending', resolution.summary, attempt);
        await ensureIntegrationDoc(
          shopId,
          {
            connectionState: integrationRef.current?.spreadsheetId ? 'error' : 'disconnected',
            lastSyncStatus: 'error',
            lastError: resolution.summary,
          },
          integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
        ).catch(() => undefined);
        if (options?.throwOnError) throw new SheetsOAuthError(resolution);
        return;
      }

      if (syncInFlightRef.current) {
        tabsToSync.forEach((t) => dirtyTabsRef.current.add(t));
        return;
      }

      const abortController = new AbortController();
      syncAbortControllerRef.current = abortController;
      syncCancelledRef.current = false;
      syncInFlightRef.current = true;
      setIsSyncing(true);
      setLocalError(null);
      setLocalErrorResolution(null);
      clearScheduledRetry();
      const stopSyncTimer = startPerfTimer();

      const bgMeta = collectPendingDeltaMetadata(shopId, coveredBgTaskIds);
      const capturedAutoDelta = pendingAutoDeltaRef.current;
      pendingAutoDeltaRef.current = {
        entityIdsByType: {},
        affectedDates: [],
        deletedIds: {},
      };
      const mergedDeltaMeta = mergeDeltaTrackers(bgMeta, capturedAutoDelta);

      const hasDeltaHints =
        mergedDeltaMeta.affectedDates.length > 0 ||
        Object.keys(mergedDeltaMeta.entityIdsByType).length > 0 ||
        Object.keys(mergedDeltaMeta.deletedIds).length > 0;

      const hasExistingSyncBaseline =
        Boolean(integrationRef.current?.spreadsheetId) &&
        Boolean(integrationRef.current?.lastSyncAt);

      const useDeltaMode: boolean =
        ENABLE_GROUP2_SHEETS_DELTA &&
        !options?.forceFullChunked &&
        hasExistingSyncBaseline &&
        (hasDeltaHints || tabsToSync.length < ALL_SHEET_NAMES.length);

      try {
        const idToken = await currentUser.getIdToken();
        const reqHeaders: Record<string, string> = {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        };
        if (accessToken) {
          reqHeaders['X-Google-Access-Token'] = accessToken;
        }
        const targetSpreadsheetId =
          integrationRef.current?.spreadsheetId ||
          capabilitiesRef.current.defaultSpreadsheetId ||
          undefined;

        let lastBody: {
          spreadsheetId?: string;
          spreadsheetUrl?: string;
          syncedTabs?: SheetTabName[];
          updatedRowCount?: number;
          appendedRowCount?: number;
          code?: string;
          error?: string;
        } = {};
        let totalRowsSynced = 0;

        if (useDeltaMode) {
          const snapshot = latestDataRef.current;
          const hotCutoffIso = hotWindowCutoffIsoRef.current;
          const todayIso = getKarachiDateIso();

          const deletedSalesSet = new Set(mergedDeltaMeta.deletedIds['Sales'] || []);
          const deletedSaleItemsSet = new Set(mergedDeltaMeta.deletedIds['Sales Details'] || []);
          const deletedPurchasesSet = new Set(mergedDeltaMeta.deletedIds['Purchases'] || []);
          const deletedPurchaseItemsSet = new Set(
            mergedDeltaMeta.deletedIds['Purchase Details'] || []
          );
          const deletedExpensesSet = new Set(mergedDeltaMeta.deletedIds['Expenses'] || []);
          const deletedProductsSet = new Set(mergedDeltaMeta.deletedIds['Products'] || []);
          const deletedSuppliersSet = new Set(mergedDeltaMeta.deletedIds['Suppliers'] || []);
          const deletedCustomersSet = new Set(mergedDeltaMeta.deletedIds['Customers'] || []);
          const deletedCustomerPaymentsSet = new Set(
            mergedDeltaMeta.deletedIds['Customer Payments'] || []
          );
          const deletedAdjustmentsSet = new Set(
            mergedDeltaMeta.deletedIds['Stock Adjustments'] || []
          );

          const dirtySaleIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.sale || [])
          ).filter((id) => !deletedSalesSet.has(id));
          const dirtyPurchaseIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.purchase || [])
          ).filter((id) => !deletedPurchasesSet.has(id));
          const dirtyExpenseIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.expense || [])
          ).filter((id) => !deletedExpensesSet.has(id));
          const dirtyProductIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.product || [])
          ).filter((id) => !deletedProductsSet.has(id));
          const dirtySupplierIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.supplier || [])
          ).filter((id) => !deletedSuppliersSet.has(id));
          const dirtyCustomerIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.customer || [])
          ).filter((id) => !deletedCustomersSet.has(id));
          const dirtyCustomerPaymentIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.customer_payment || [])
          ).filter((id) => !deletedCustomerPaymentsSet.has(id));
          const dirtyAdjustmentIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.stock_adjustment || [])
          ).filter((id) => !deletedAdjustmentsSet.has(id));
          const dirtyCatBrandIds = Array.from(
            new Set(mergedDeltaMeta.entityIdsByType.category_brand || [])
          );

          let mergedSales = snapshot.sales;
          let mergedSaleItems = snapshot.saleItems;
          let mergedSalesReturns = snapshot.salesReturns || [];
          let mergedPurchases = snapshot.purchases;
          let mergedPurchaseItems = snapshot.purchaseItems;
          let mergedExpenses = snapshot.expenses;
          let mergedMovements = snapshot.stockMovements;
          let mergedAdjustments = snapshot.stockAdjustments;
          let mergedCustomers = snapshot.customers || [];
          let mergedCustomerPayments = snapshot.customerPayments || [];

          const missingSaleIds = dirtySaleIds.filter(
            (id) => !mergedSales.some((s) => s.id === id)
          );
          if (missingSaleIds.length > 0) {
            const [fetchedSales, fetchedItemsGroups] = await Promise.all([
              fetchDocsByIds<Sale>(shopId, 'sales', missingSaleIds).catch(() => []),
              Promise.all(
                missingSaleIds.map((sid) =>
                  fetchSaleItemsBySaleId(shopId, sid).catch(() => [] as SaleItem[])
                )
              ),
            ]);
            mergedSales = mergeByIdKeepingPrimary(mergedSales, fetchedSales);
            mergedSaleItems = mergeByIdKeepingPrimary(
              mergedSaleItems,
              fetchedItemsGroups.flat()
            );
          }

          const missingPurchaseIds = dirtyPurchaseIds.filter(
            (id) => !mergedPurchases.some((p) => p.id === id)
          );
          if (missingPurchaseIds.length > 0) {
            const [fetchedPurchases, fetchedItemsGroups] = await Promise.all([
              fetchDocsByIds<Purchase>(shopId, 'purchases', missingPurchaseIds).catch(() => []),
              Promise.all(
                missingPurchaseIds.map((pid) =>
                  fetchPurchaseItemsByPurchaseId(shopId, pid).catch(() => [] as PurchaseItem[])
                )
              ),
            ]);
            mergedPurchases = mergeByIdKeepingPrimary(mergedPurchases, fetchedPurchases);
            mergedPurchaseItems = mergeByIdKeepingPrimary(
              mergedPurchaseItems,
              fetchedItemsGroups.flat()
            );
          }

          const missingExpenseIds = dirtyExpenseIds.filter(
            (id) => !mergedExpenses.some((e) => e.id === id)
          );
          if (missingExpenseIds.length > 0) {
            const fetchedExpenses = await fetchDocsByIds<Expense>(
              shopId,
              'expenses',
              missingExpenseIds
            ).catch(() => []);
            mergedExpenses = mergeByIdKeepingPrimary(mergedExpenses, fetchedExpenses);
          }

          const missingAdjustmentIds = dirtyAdjustmentIds.filter(
            (id) => !mergedAdjustments.some((a) => a.id === id)
          );
          if (missingAdjustmentIds.length > 0) {
            const fetchedAdjustments = await fetchDocsByIds<StockAdjustment>(
              shopId,
              'stockAdjustments',
              missingAdjustmentIds
            ).catch(() => []);
            mergedAdjustments = mergeByIdKeepingPrimary(mergedAdjustments, fetchedAdjustments);
          }

          const missingCustomerIds = dirtyCustomerIds.filter(
            (id) => !mergedCustomers.some((c) => c.id === id)
          );
          if (missingCustomerIds.length > 0) {
            const fetchedCustomers = await fetchDocsByIds<Customer>(
              shopId,
              'customers',
              missingCustomerIds
            ).catch(() => []);
            mergedCustomers = mergeByIdKeepingPrimary(mergedCustomers, fetchedCustomers);
          }

          const missingCustomerPaymentIds = dirtyCustomerPaymentIds.filter(
            (id) => !mergedCustomerPayments.some((cp) => cp.id === id)
          );
          if (missingCustomerPaymentIds.length > 0) {
            const fetchedPayments = await fetchDocsByIds<CustomerPayment>(
              shopId,
              'customerPayments',
              missingCustomerPaymentIds
            ).catch(() => []);
            mergedCustomerPayments = mergeByIdKeepingPrimary(
              mergedCustomerPayments,
              fetchedPayments
            );
          }

          const allAffectedDatesSet = new Set<string>(mergedDeltaMeta.affectedDates);
          for (const id of dirtySaleIds) {
            const s = mergedSales.find((item) => item.id === id);
            if (s?.saleDate) allAffectedDatesSet.add(s.saleDate);
          }
          for (const id of dirtyPurchaseIds) {
            const p = mergedPurchases.find((item) => item.id === id);
            if (p?.purchaseDate) allAffectedDatesSet.add(p.purchaseDate);
          }
          for (const id of dirtyExpenseIds) {
            const e = mergedExpenses.find((item) => item.id === id);
            if (e?.expenseDate) allAffectedDatesSet.add(e.expenseDate);
          }
          for (const id of dirtyAdjustmentIds) {
            const a = mergedAdjustments.find((item) => item.id === id);
            if (a?.adjustmentDate) allAffectedDatesSet.add(a.adjustmentDate);
          }

          const targetDates = Array.from(allAffectedDatesSet)
            .filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
            .sort((a, b) => a.localeCompare(b));
          const summaryTargetDates =
            targetDates.length > 0
              ? targetDates
              : tabsToSync.some((t) => SUMMARY_SHEET_TABS.includes(t))
              ? [todayIso]
              : [];

          // If any affected date precedes hotWindowCutoffIso, fetch that date range so
          // Daily Summary closing stock backward walk and Staff Performance have 100% parity.
          const minTargetDate = summaryTargetDates[0];
          if (
            minTargetDate &&
            hotCutoffIso &&
            minTargetDate < hotCutoffIso &&
            (syncedTabSet.has('Daily Summary') ||
              syncedTabSet.has('Staff Performance') ||
              syncedTabSet.has('Stock Movements'))
          ) {
            const rangeTo = hotCutoffIso > todayIso ? hotCutoffIso : todayIso;
            const [rSales, rReturns, rPurchases, rExpenses, rMovements] = await Promise.all([
              fetchDateRangeCollection<Sale>(shopId, 'sales', 'saleDate', minTargetDate, rangeTo).catch(
                () => []
              ),
              fetchDateRangeCollection<SaleReturn>(
                shopId,
                'salesReturns',
                'returnDate',
                minTargetDate,
                rangeTo
              ).catch(() => []),
              fetchDateRangeCollection<Purchase>(
                shopId,
                'purchases',
                'purchaseDate',
                minTargetDate,
                rangeTo
              ).catch(() => []),
              fetchDateRangeCollection<Expense>(
                shopId,
                'expenses',
                'expenseDate',
                minTargetDate,
                rangeTo
              ).catch(() => []),
              fetchDateRangeCollection<StockMovement>(
                shopId,
                'stockMovements',
                'movementDate',
                minTargetDate,
                rangeTo
              ).catch(() => []),
            ]);
            mergedSales = mergeLedgerCollections(mergedSales, rSales);
            mergedSalesReturns = mergeLedgerCollections(mergedSalesReturns, rReturns);
            mergedPurchases = mergeLedgerCollections(mergedPurchases, rPurchases);
            mergedExpenses = mergeLedgerCollections(mergedExpenses, rExpenses);
            mergedMovements = mergeLedgerCollections(mergedMovements, rMovements);
          }

          const targetDateSet = new Set(summaryTargetDates);
          const dirtySaleSet = new Set(dirtySaleIds);
          const dirtyPurchaseSet = new Set(dirtyPurchaseIds);
          const dirtyExpenseSet = new Set(dirtyExpenseIds);
          const dirtyRefIdSet = new Set([...dirtySaleIds, ...dirtyPurchaseIds, ...dirtyAdjustmentIds]);

          const deltaPayload: SheetSyncPayload = {};
          const hotSnap = filterSnapshotForHotSignatures(snapshot, hotCutoffIso);

          if (syncedTabSet.has('Products')) {
            const rows =
              dirtyProductIds.length > 0
                ? snapshot.products.filter((p) => dirtyProductIds.includes(p.id))
                : deletedProductsSet.size > 0
                ? []
                : snapshot.products;
            deltaPayload['Products'] = mapProductsRows(rows);
          }
          if (syncedTabSet.has('Inventory')) {
            const rows =
              dirtyProductIds.length > 0
                ? snapshot.products.filter((p) => dirtyProductIds.includes(p.id))
                : deletedProductsSet.size > 0
                ? []
                : snapshot.products;
            deltaPayload['Inventory'] = mapInventoryRows(rows);
          }
          if (syncedTabSet.has('Sales')) {
            const rows =
              dirtySaleSet.size > 0 || targetDateSet.size > 0
                ? mergedSales.filter(
                    (s) =>
                      !deletedSalesSet.has(s.id) &&
                      (dirtySaleSet.has(s.id) || targetDateSet.has(s.saleDate))
                  )
                : hotSnap.sales;
            deltaPayload['Sales'] = mapSalesRows(rows);
          }
          if (syncedTabSet.has('Sales Details')) {
            const rows =
              dirtySaleSet.size > 0 || targetDateSet.size > 0
                ? mergedSaleItems.filter(
                    (i) =>
                      !deletedSaleItemsSet.has(i.id) &&
                      (dirtySaleSet.has(i.saleId) ||
                        (dirtySaleSet.size === 0 && targetDateSet.has(i.saleDate)))
                  )
                : hotSnap.saleItems;
            deltaPayload['Sales Details'] = mapSalesDetailsRows(rows, mergedSales);
          }
          if (syncedTabSet.has('Purchases')) {
            const rows =
              dirtyPurchaseSet.size > 0 || targetDateSet.size > 0
                ? mergedPurchases.filter(
                    (p) =>
                      !deletedPurchasesSet.has(p.id) &&
                      (dirtyPurchaseSet.has(p.id) || targetDateSet.has(p.purchaseDate))
                  )
                : hotSnap.purchases;
            deltaPayload['Purchases'] = mapPurchasesRows(rows);
          }
          if (syncedTabSet.has('Purchase Details')) {
            const rows =
              dirtyPurchaseSet.size > 0 || targetDateSet.size > 0
                ? mergedPurchaseItems.filter(
                    (i) =>
                      !deletedPurchaseItemsSet.has(i.id) &&
                      (dirtyPurchaseSet.has(i.purchaseId) ||
                        (dirtyPurchaseSet.size === 0 && targetDateSet.has(i.purchaseDate)))
                  )
                : hotSnap.purchaseItems;
            deltaPayload['Purchase Details'] = mapPurchaseDetailsRows(rows);
          }
          if (syncedTabSet.has('Expenses')) {
            const rows =
              dirtyExpenseSet.size > 0 || targetDateSet.size > 0
                ? mergedExpenses.filter(
                    (e) =>
                      !deletedExpensesSet.has(e.id) &&
                      (dirtyExpenseSet.has(e.id) || targetDateSet.has(e.expenseDate))
                  )
                : deletedExpensesSet.size > 0
                ? []
                : hotSnap.expenses;
            deltaPayload['Expenses'] = mapExpensesRows(rows);
          }
          if (syncedTabSet.has('Stock Movements')) {
            const rows =
              dirtyRefIdSet.size > 0 || targetDateSet.size > 0
                ? mergedMovements.filter(
                    (m) =>
                      (m.referenceId && dirtyRefIdSet.has(m.referenceId)) ||
                      targetDateSet.has(m.movementDate)
                  )
                : hotSnap.stockMovements;
            deltaPayload['Stock Movements'] = mapStockMovementsRows(rows);
          }
          if (syncedTabSet.has('Stock Adjustments')) {
            const rows =
              dirtyAdjustmentIds.length > 0 || targetDateSet.size > 0
                ? mergedAdjustments.filter(
                    (a) =>
                      !deletedAdjustmentsSet.has(a.id) &&
                      (dirtyAdjustmentIds.includes(a.id) || targetDateSet.has(a.adjustmentDate))
                  )
                : hotSnap.stockAdjustments;
            deltaPayload['Stock Adjustments'] = mapStockAdjustmentsRows(rows);
          }
          if (syncedTabSet.has('Suppliers')) {
            const rows =
              dirtySupplierIds.length > 0
                ? snapshot.suppliers.filter((s) => dirtySupplierIds.includes(s.id))
                : deletedSuppliersSet.size > 0
                ? []
                : snapshot.suppliers;
            deltaPayload['Suppliers'] = mapSuppliersRows(rows);
          }
          if (syncedTabSet.has('Customers')) {
            const affectedCustIds = new Set<string>(dirtyCustomerIds);
            for (const cp of mergedCustomerPayments) {
              if (dirtyCustomerPaymentIds.includes(cp.id) && cp.customerId) {
                affectedCustIds.add(cp.customerId);
              }
            }
            const rows =
              affectedCustIds.size > 0
                ? mergedCustomers.filter(
                    (c) => !deletedCustomersSet.has(c.id) && affectedCustIds.has(c.id)
                  )
                : deletedCustomersSet.size > 0
                ? []
                : mergedCustomers;
            deltaPayload['Customers'] = mapCustomersRows(rows, mergedSales, mergedCustomerPayments);
          }
          if (syncedTabSet.has('Customer Payments')) {
            const rows =
              dirtyCustomerPaymentIds.length > 0
                ? mergedCustomerPayments.filter(
                    (cp) =>
                      !deletedCustomerPaymentsSet.has(cp.id) &&
                      dirtyCustomerPaymentIds.includes(cp.id)
                  )
                : deletedCustomerPaymentsSet.size > 0
                ? []
                : (hotSnap.customerPayments || []);
            deltaPayload['Customer Payments'] = mapCustomerPaymentsRows(rows);
          }
          if (syncedTabSet.has('Categories & Brands')) {
            if (dirtyCatBrandIds.length > 0) {
              const dirtySet = new Set(dirtyCatBrandIds);
              deltaPayload['Categories & Brands'] = mapCategoriesAndBrandsRows(
                snapshot.categories.filter((c) => dirtySet.has(c.id) || dirtySet.has(`cat_${c.id}`)),
                snapshot.brands.filter((b) => dirtySet.has(b.id) || dirtySet.has(`brand_${b.id}`))
              );
            } else if ((mergedDeltaMeta.deletedIds['Categories & Brands'] || []).length > 0) {
              deltaPayload['Categories & Brands'] = [];
            } else {
              deltaPayload['Categories & Brands'] = mapCategoriesAndBrandsRows(
                snapshot.categories,
                snapshot.brands
              );
            }
          }
          if (syncedTabSet.has('Daily Summary')) {
            deltaPayload['Daily Summary'] = buildDeltaDailySummaryRows({
              products: snapshot.products,
              sales: mergedSales,
              salesReturns: mergedSalesReturns,
              purchases: mergedPurchases,
              expenses: mergedExpenses,
              stockMovements: mergedMovements,
              stockAdjustments: mergedAdjustments,
              targetDates: summaryTargetDates,
              todayIso,
            });
          }
          if (syncedTabSet.has('Staff Performance')) {
            deltaPayload['Staff Performance'] = buildDeltaStaffPerformanceRows({
              sales: mergedSales,
              staffMembers: snapshot.staffMembers,
              targetDates: summaryTargetDates,
            });
          }
          if (syncedTabSet.has('Monthly Summary')) {
            const directMonths = Array.from(
              new Set(
                (summaryTargetDates.length > 0 ? summaryTargetDates : [todayIso]).map((d) =>
                  getMonthKey(d)
                )
              )
            ).sort();
            const nextMonths = Array.from(new Set(directMonths.map((mk) => getNextMonthKey(mk))));
            const allCandidateTarget = Array.from(new Set([...directMonths, ...nextMonths]));
            const monthsToFetch = Array.from(
              new Set([
                ...allCandidateTarget,
                ...allCandidateTarget.map((mk) => getPreviousMonthKey(mk)),
              ])
            );

            const periodTotals = await fetchMonthTotalsUnfiltered(shopId, monthsToFetch);
            const totalsMap = new Map<string, FiscalPeriodServerTotals>(
              periodTotals.map((t) => [t.period, t])
            );
            const directSet = new Set(directMonths);
            const finalTargetMonths = allCandidateTarget.filter((mk) => {
              if (directSet.has(mk)) return true;
              const tot = totalsMap.get(mk);
              return Boolean(
                tot &&
                  (tot.sales > 0 ||
                    tot.purchases > 0 ||
                    tot.expenses > 0 ||
                    (tot.writeOffs ?? 0) > 0 ||
                    tot.units > 0)
              );
            });

            deltaPayload['Monthly Summary'] = buildDeltaMonthlySummaryRows({
              targetMonthKeys: finalTargetMonths,
              totalsByMonth: totalsMap,
            });
          }

          totalRowsSynced = Object.values(deltaPayload).reduce(
            (sum, rows) => sum + (rows?.length ?? 0),
            0
          );

          const res = await fetch('/api/admin/sheets/sync', {
            method: 'POST',
            headers: reqHeaders,
            signal: abortController.signal,
            body: JSON.stringify({
              spreadsheetId: targetSpreadsheetId,
              syncMode: 'delta' satisfies SheetsSyncExecutionMode,
              deletedIds:
                Object.keys(mergedDeltaMeta.deletedIds).length > 0
                  ? mergedDeltaMeta.deletedIds
                  : undefined,
              sheets: deltaPayload,
            }),
          });

          lastBody = (await res.json().catch(() => ({}))) as typeof lastBody;
          if (!res.ok) {
            throw { httpStatus: res.status, body: lastBody };
          }
        } else {
          // Chunked full resync across cursor-paginated full shop history
          const baseSnapshot = latestDataRef.current;
          let fullSnapshot: ShopSnapshotData = baseSnapshot;

          const needsHistoricalLedger = tabsToSync.some(
            (t) =>
              t === 'Sales' ||
              t === 'Sales Details' ||
              t === 'Purchases' ||
              t === 'Purchase Details' ||
              t === 'Expenses' ||
              t === 'Stock Movements' ||
              t === 'Stock Adjustments' ||
              t === 'Daily Summary' ||
              t === 'Monthly Summary' ||
              t === 'Staff Performance'
          );

          if (needsHistoricalLedger) {
            try {
              const fullLedger = await fetchFullShopSnapshotPaginated(
                shopId,
                {
                  sales: baseSnapshot.sales,
                  saleItems: baseSnapshot.saleItems,
                  purchases: baseSnapshot.purchases,
                  purchaseItems: baseSnapshot.purchaseItems,
                  expenses: baseSnapshot.expenses,
                  stockMovements: baseSnapshot.stockMovements,
                  stockAdjustments: baseSnapshot.stockAdjustments,
                },
                {
                  pageSize: EXPORT_PAGINATION_SIZE,
                  onProgress: (p) => {
                    if (syncCancelledRef.current || abortController.signal.aborted) return;
                    setSyncProgress({
                      phase: `Loading ${p.collection}`,
                      current: p.step,
                      total: p.totalSteps,
                    });
                  },
                }
              );
              fullSnapshot = {
                ...baseSnapshot,
                sales: fullLedger.collections.sales,
                saleItems: fullLedger.collections.saleItems,
                purchases: fullLedger.collections.purchases,
                purchaseItems: fullLedger.collections.purchaseItems,
                expenses: fullLedger.collections.expenses,
                stockMovements: fullLedger.collections.stockMovements,
                stockAdjustments: fullLedger.collections.stockAdjustments,
              };
            } catch {
              // Fall back cleanly to loaded window if offline or unavailable
            }
          }

          if (
            tabsToSync.some(
              (t) =>
                t === 'Customers' ||
                t === 'Customer Payments' ||
                t === 'Sales' ||
                t === 'Daily Summary' ||
                t === 'Monthly Summary'
            )
          ) {
            try {
              const [custRes, payRes, retRes, creditRes] = await Promise.all([
                fetchAllDocsPaginated<Customer>(shopId, 'customers', undefined, {
                  pageSize: EXPORT_PAGINATION_SIZE,
                  verifyCount: false,
                }),
                fetchAllDocsPaginated<CustomerPayment>(shopId, 'customerPayments', undefined, {
                  pageSize: EXPORT_PAGINATION_SIZE,
                  verifyCount: false,
                }),
                fetchAllDocsPaginated<SaleReturn>(shopId, 'salesReturns', undefined, {
                  pageSize: EXPORT_PAGINATION_SIZE,
                  verifyCount: false,
                }),
                fetchAllDocsPaginated<CustomerCredit>(shopId, 'customerCredits', undefined, {
                  pageSize: EXPORT_PAGINATION_SIZE,
                  verifyCount: false,
                }),
              ]);
              fullSnapshot = {
                ...fullSnapshot,
                customers: mergeByIdKeepingPrimary(baseSnapshot.customers || [], custRes.items),
                customerPayments: mergeByIdKeepingPrimary(
                  baseSnapshot.customerPayments || [],
                  payRes.items
                ),
                salesReturns: mergeByIdKeepingPrimary(
                  baseSnapshot.salesReturns || [],
                  retRes.items
                ),
                customerCredits: mergeByIdKeepingPrimary(
                  baseSnapshot.customerCredits || [],
                  creditRes.items
                ),
              };
            } catch {
              // Fall back cleanly to loaded window if offline or unavailable
            }
          }

          const fullPayload = buildSheetSyncPayload(fullSnapshot, tabsToSync);
          totalRowsSynced = Object.values(fullPayload).reduce(
            (sum, rows) => sum + (rows?.length ?? 0),
            0
          );
          const chunks = chunkFullSheetSyncPayload(fullPayload, SHEETS_CHUNK_MAX_ROWS);

          for (const chunk of chunks) {
            if (syncCancelledRef.current || abortController.signal.aborted) {
              throw new DOMException('Sync cancelled', 'AbortError');
            }
            setSyncProgress({
              phase: `Uploading chunk ${chunk.chunkIndex + 1} of ${chunk.totalChunks}`,
              current: chunk.chunkIndex + 1,
              total: chunk.totalChunks,
            });
            const res = await fetch('/api/admin/sheets/sync', {
              method: 'POST',
              headers: reqHeaders,
              signal: abortController.signal,
              body: JSON.stringify({
                spreadsheetId: lastBody.spreadsheetId || targetSpreadsheetId,
                syncMode: 'full_chunked' satisfies SheetsSyncExecutionMode,
                chunkIndex: chunk.chunkIndex,
                totalChunks: chunk.totalChunks,
                partialTabs: chunk.partialTabs.length > 0 ? chunk.partialTabs : undefined,
                deletedIds:
                  chunk.chunkIndex === 0 && Object.keys(mergedDeltaMeta.deletedIds).length > 0
                    ? mergedDeltaMeta.deletedIds
                    : undefined,
                sheets: chunk.sheets,
              }),
            });

            lastBody = (await res.json().catch(() => ({}))) as typeof lastBody;
            if (!res.ok) {
              throw { httpStatus: res.status, body: lastBody };
            }
          }
        }

        if (syncCancelledRef.current || abortController.signal.aborted) {
          throw new DOMException('Sync cancelled', 'AbortError');
        }

        // Sync succeeded — mark covered persisted background tasks completed & clear Firestore queue
        const fullyCoveredBgIds = getSheetsQueueTasks(shopId)
          .filter(
            (t) =>
              t.status !== 'completed' &&
              t.createdAtMs <= syncStartedAt &&
              (tabsToSync.length >= ALL_SHEET_NAMES.length ||
                t.targetSheets.every((tab) => syncedTabSet.has(tab)))
          )
          .map((t) => t.id);

        markSheetsTasksCompleted(
          shopId,
          fullyCoveredBgIds,
          tabsToSync.length >= ALL_SHEET_NAMES.length ? syncStartedAt : undefined
        );

        const syncedAtIso = new Date().toISOString();
        const existingQueued = queueJobsRef.current;
        if (existingQueued.length > 0) {
          await Promise.all(
            existingQueued.map((job) => deleteSyncJob(shopId, job.id).catch(() => undefined))
          );
        }

        setLocalError(null);
        setLocalErrorResolution(null);
        resetSyncFailures();

        recordPerfMetric('sheets_sync', useDeltaMode ? 'sync_delta' : 'sync_full_chunked', stopSyncTimer(), {
          tabCount: tabsToSync.length,
          rowCount: totalRowsSynced,
        });

        await ensureIntegrationDoc(
          shopId,
          {
            spreadsheetId: lastBody.spreadsheetId || integrationRef.current?.spreadsheetId || '',
            spreadsheetUrl: lastBody.spreadsheetUrl || integrationRef.current?.spreadsheetUrl || '',
            spreadsheetTitle: 'CareMart Shop Manager – Business Records',
            connectionState: 'connected',
            lastSyncAt: syncedAtIso,
            lastSyncStatus: 'synced',
            lastError: '',
            syncedRecordCount: useDeltaMode
              ? Math.max(integrationRef.current?.syncedRecordCount || 0, totalRowsSynced)
              : totalRowsSynced,
          },
          integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
        ).catch(() => undefined);
      } catch (err) {
        // Preserve un-synced delta hints on failure/cancel so the next retry doesn't lose dirty IDs/dates
        pendingAutoDeltaRef.current = mergeDeltaTrackers(
          pendingAutoDeltaRef.current,
          capturedAutoDelta
        );

        const isCancelled =
          syncCancelledRef.current ||
          abortController.signal.aborted ||
          (err instanceof Error && err.name === 'AbortError');
        if (isCancelled) {
          // Leave pending background queue untouched so the user can cleanly re-sync later.
          setLocalError(null);
          setLocalErrorResolution(null);
          return;
        }

        if (err instanceof SheetsOAuthError) {
          recordSyncFailure();
          if (options?.throwOnError) throw err;
          return;
        }

        const httpErr = err as {
          httpStatus?: number;
          body?: { code?: string; error?: string };
        };
        if (typeof httpErr?.httpStatus === 'number' && httpErr.body) {
          const status = httpErr.httpStatus;
          const body = httpErr.body;
          if (body.code === 'GOOGLE_TOKEN_EXPIRED' || status === 401) {
            clearGoogleSheetsToken();
          }
          const errMsg = body.error || `Google Sheets sync failed (HTTP ${status}).`;
          const resolution = classifySheetsSyncError({
            code: body.code,
            status,
            message: errMsg,
            serviceAccountConfigured: capabilitiesRef.current.serviceAccountConfigured,
            serviceAccountEmail: capabilitiesRef.current.serviceAccountEmail,
            serviceAccountStatus: capabilitiesRef.current.serviceAccountStatus,
            serviceAccountDiagnostic: capabilitiesRef.current.serviceAccountDiagnostic,
          });
          const isAuthMissing =
            body.code === 'GOOGLE_TOKEN_EXPIRED' ||
            body.code === 'GOOGLE_TOKEN_MISSING' ||
            status === 401;
          const isRetryable =
            status === 429 || status >= 500 || body.code === 'GOOGLE_RATE_LIMIT';

          const nextRetryAt = markSheetsTasksRetryOrFailed(
            shopId,
            coveredBgTaskIds,
            resolution.summary,
            {
              deferWithoutPenalty: isAuthMissing,
              forcePermanentFail: !isRetryable && !isAuthMissing,
            }
          );

          await persistPendingJob(
            tabsToSync,
            isAuthMissing ? 'pending' : 'failed',
            resolution.summary,
            attempt + 1
          );
          await ensureIntegrationDoc(
            shopId,
            {
              connectionState: 'error',
              lastSyncStatus: 'error',
              lastError: resolution.summary,
            },
            integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
          ).catch(() => undefined);
          setLocalError(resolution.summary);
          setLocalErrorResolution(resolution);
          recordSyncFailure();

          if (isRetryable && nextRetryAt !== null) {
            const delayMs = Math.max(1500, nextRetryAt - Date.now());
            retryTimerRef.current = window.setTimeout(() => {
              void executeSync(tabsToSync, {
                retryAttempt: attempt + 1,
                forceFullChunked: options?.forceFullChunked,
              });
            }, delayMs);
          } else if (isRetryable && attempt < 3) {
            const delayMs = [5000, 15000, 45000][attempt] || 45000;
            retryTimerRef.current = window.setTimeout(() => {
              void executeSync(tabsToSync, {
                retryAttempt: attempt + 1,
                forceFullChunked: options?.forceFullChunked,
              });
            }, delayMs);
          }

          if (options?.throwOnError) {
            throw new SheetsOAuthError(resolution);
          }
          return;
        }

        const msg = err instanceof Error ? err.message : 'Google Sheets background sync failed.';
        const isDbQuotaExhausted = isQuotaExhaustedError(err);
        const safeSummary = isDbQuotaExhausted
          ? getSafeUserErrorMessage(err, 'Database daily quota is full.')
          : undefined;
        const resolution = classifySheetsSyncError({
          message: safeSummary || msg,
          serviceAccountConfigured: capabilitiesRef.current.serviceAccountConfigured,
          serviceAccountEmail: capabilitiesRef.current.serviceAccountEmail,
          serviceAccountStatus: capabilitiesRef.current.serviceAccountStatus,
          serviceAccountDiagnostic: capabilitiesRef.current.serviceAccountDiagnostic,
        });
        if (safeSummary) {
          resolution.summary = safeSummary;
          resolution.retryable = false;
        }
        const isAuthErr =
          resolution.code === 'token_expired' ||
          resolution.code === 'token_missing' ||
          resolution.code === 'policy_enforced' ||
          resolution.code === 'permission_denied';

        const nextRetryAt = markSheetsTasksRetryOrFailed(
          shopId,
          coveredBgTaskIds,
          resolution.summary,
          {
            deferWithoutPenalty: isAuthErr && !isDbQuotaExhausted,
            forcePermanentFail: isDbQuotaExhausted,
          }
        );

        await persistPendingJob(
          tabsToSync,
          isAuthErr && !isDbQuotaExhausted ? 'pending' : 'failed',
          resolution.summary,
          attempt + 1
        );
        await ensureIntegrationDoc(
          shopId,
          {
            connectionState: 'error',
            lastSyncStatus: 'error',
            lastError: resolution.summary,
          },
          integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
        ).catch(() => undefined);
        setLocalError(resolution.summary);
        setLocalErrorResolution(resolution);
        recordSyncFailure();

        if (!isDbQuotaExhausted && !isAuthErr && nextRetryAt !== null) {
          const delayMs = Math.max(1500, nextRetryAt - Date.now());
          retryTimerRef.current = window.setTimeout(() => {
            void executeSync(tabsToSync, {
              retryAttempt: attempt + 1,
              forceFullChunked: options?.forceFullChunked,
            });
          }, delayMs);
        } else if (!isDbQuotaExhausted && !isAuthErr && attempt < 3) {
          const delayMs = [5000, 15000, 45000][attempt] || 45000;
          retryTimerRef.current = window.setTimeout(() => {
            void executeSync(tabsToSync, {
              retryAttempt: attempt + 1,
              forceFullChunked: options?.forceFullChunked,
            });
          }, delayMs);
        }

        if (options?.throwOnError) {
          throw new SheetsOAuthError(resolution);
        }
      } finally {
        const wasCancelled = syncCancelledRef.current || abortController.signal.aborted;
        if (syncAbortControllerRef.current === abortController) {
          syncAbortControllerRef.current = null;
        }
        syncCancelledRef.current = false;
        syncInFlightRef.current = false;
        setIsSyncing(false);
        setSyncProgress(null);

        // Drain any changes that accumulated while this sync was in flight (unless cancelled)
        if (
          !wasCancelled &&
          dirtyTabsRef.current.size > 0 &&
          (tokenRef.current || capabilitiesRef.current.serviceAccountConfigured) &&
          navigator.onLine
        ) {
          const nextDirty = Array.from(dirtyTabsRef.current);
          dirtyTabsRef.current.clear();
          if (integrationRef.current?.autoSyncEnabled !== false) {
            void executeSync(nextDirty);
          }
        }
      }
    },
    [shopId, sessionRole, clearGoogleSheetsToken, persistPendingJob, recordSyncFailure, resetSyncFailures]
  );

  const ensureAndSaveSpreadsheet = useCallback(
    async (
      targetSpreadsheetId: string | undefined,
      oauthToken: string | null,
      requireExisting = false
    ) => {
      if (!user || !shopId || sessionRole !== 'owner') {
        throw new Error('Only the Owner/Admin account can authorize Google Sheets.');
      }

      const idToken = await user.getIdToken();
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${idToken}`,
      };
      if (oauthToken) {
        headers['X-Google-Access-Token'] = oauthToken;
      }

      const res = await fetch('/api/admin/sheets/ensure', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          spreadsheetId: targetSpreadsheetId || undefined,
          requireExisting,
        }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        spreadsheetId?: string;
        spreadsheetUrl?: string;
        spreadsheetTitle?: string;
        created?: boolean;
        code?: string;
        error?: string;
      };

      if (!res.ok || !data.spreadsheetId) {
        const resolution = classifySheetsSyncError({
          code: data.code,
          status: res.status,
          message: data.error || 'Could not initialize Google Spreadsheet.',
          serviceAccountConfigured: capabilitiesRef.current.serviceAccountConfigured,
          serviceAccountEmail: capabilitiesRef.current.serviceAccountEmail,
          serviceAccountStatus: capabilitiesRef.current.serviceAccountStatus,
          serviceAccountDiagnostic: capabilitiesRef.current.serviceAccountDiagnostic,
        });
        setLocalError(resolution.summary);
        setLocalErrorResolution(resolution);
        throw new SheetsOAuthError(resolution);
      }

      setLocalError(null);
      setLocalErrorResolution(null);

      await ensureIntegrationDoc(
        shopId,
        {
          spreadsheetId: data.spreadsheetId,
          spreadsheetUrl: data.spreadsheetUrl || '',
          spreadsheetTitle: data.spreadsheetTitle || 'CareMart Shop Manager – Business Records',
          connectionState: 'connected',
          lastError: '',
        },
        integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
      );

      await executeSync(ALL_SHEET_NAMES, {
        explicitToken: oauthToken || undefined,
        throwOnError: true,
        forceFullChunked: true,
      });
    },
    [user, shopId, sessionRole, executeSync]
  );

  const connectAndInitializeSheets = useCallback(async () => {
    if (!user || !shopId || sessionRole !== 'owner') {
      throw new Error('Only the Owner/Admin account can authorize Google Sheets.');
    }

    let token: string | null = tokenRef.current;
    if (!token && !capabilitiesRef.current.serviceAccountConfigured) {
      try {
        token = await authorizeGoogleSheets();
      } catch (err) {
        if (err instanceof SheetsOAuthError) {
          setLocalError(err.resolution.summary);
          setLocalErrorResolution(err.resolution);
          await ensureIntegrationDoc(
            shopId,
            {
              connectionState: 'error',
              lastSyncStatus: 'error',
              lastError: err.resolution.summary,
            },
            integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
          ).catch(() => undefined);
        }
        throw err;
      }
      if (!token) {
        throw new Error('Failed to acquire Google Sheets authorization.');
      }
    }

    const targetId =
      integrationRef.current?.spreadsheetId ||
      capabilitiesRef.current.defaultSpreadsheetId ||
      undefined;
    await ensureAndSaveSpreadsheet(targetId, token, false);
  }, [user, shopId, sessionRole, authorizeGoogleSheets, ensureAndSaveSpreadsheet]);

  const linkSpreadsheet = useCallback(
    async (urlOrId: string) => {
      if (!user || !shopId || sessionRole !== 'owner') {
        throw new Error('Only the Owner/Admin account can link a Google Spreadsheet.');
      }
      const trimmed = urlOrId.trim();
      if (!trimmed) {
        throw new Error('Enter a Google Spreadsheet URL or Spreadsheet ID.');
      }

      let token: string | null = tokenRef.current;
      if (!token && !capabilitiesRef.current.serviceAccountConfigured) {
        try {
          token = await authorizeGoogleSheets();
        } catch (err) {
          if (err instanceof SheetsOAuthError) {
            setLocalError(err.resolution.summary);
            setLocalErrorResolution(err.resolution);
            await ensureIntegrationDoc(
              shopId,
              {
                connectionState: 'error',
                lastSyncStatus: 'error',
                lastError: err.resolution.summary,
              },
              integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
            ).catch(() => undefined);
          }
          throw err;
        }
      }

      await ensureAndSaveSpreadsheet(trimmed, token, true);
    },
    [user, shopId, sessionRole, authorizeGoogleSheets, ensureAndSaveSpreadsheet]
  );

  const syncNow = useCallback(
    async (
      tabs?: SheetTabName[],
      explicitToken?: string,
      options?: { fullResync?: boolean }
    ) => {
      const hasExplicitTabs = Boolean(tabs && tabs.length > 0);
      const targetTabs = hasExplicitTabs ? tabs! : ALL_SHEET_NAMES;
      const forceFullChunked = options?.fullResync ?? !hasExplicitTabs;
      await executeSync(targetTabs, {
        explicitToken,
        throwOnError: true,
        forceFullChunked,
      });
    },
    [executeSync]
  );

  const cancelSync = useCallback(() => {
    if (!syncInFlightRef.current && !syncAbortControllerRef.current) return;
    syncCancelledRef.current = true;
    syncAbortControllerRef.current?.abort();
    syncAbortControllerRef.current = null;
    if (retryTimerRef.current !== null) {
      window.clearTimeout(retryTimerRef.current);
      retryTimerRef.current = null;
    }
    setSyncProgress(null);
    setIsSyncing(false);
    setLocalError(null);
    setLocalErrorResolution(null);
    showToast({
      id: 'sheets-sync-cancelled',
      title: 'Sync cancelled',
      message: 'Sync cancelled. Pending items remain queued to re-sync later.',
      tone: 'info',
      durationMs: 4500,
    });
  }, [showToast]);

  const retryQueuedJobs = useCallback(async () => {
    if (shopId) {
      retryFailedSheetsTasks(shopId);
    }
    const localTabs = shopId
      ? getSheetsQueueTasks(shopId)
          .filter((t) => t.status === 'pending' || t.status === 'failed')
          .flatMap((t) => t.targetSheets)
      : [];
    const queuedTabs = Array.from(
      new Set<SheetTabName>([
        ...queueJobsRef.current.flatMap((j) => j.targetSheets as SheetTabName[]),
        ...localTabs,
      ])
    );
    const tabsToRun = queuedTabs.length > 0 ? queuedTabs : ALL_SHEET_NAMES;
    await executeSync(tabsToRun, { throwOnError: true });
  }, [shopId, executeSync]);

  const saveServiceAccountJson = useCallback(
    async (rawJson: string): Promise<SaveServiceAccountResult> => {
      const currentUser = userRef.current;
      if (!currentUser || !shopId || sessionRole !== 'owner') {
        throw new Error('Only the Owner/Admin account can configure a Google Service Account.');
      }

      const idToken = await currentUser.getIdToken();
      const res = await fetch('/api/admin/sheets/service-account', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${idToken}`,
        },
        body: JSON.stringify({ serviceAccountJson: rawJson }),
      });

      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        serviceAccountConfigured?: boolean;
        serviceAccountSource?: 'vault' | 'env' | 'none';
        serviceAccountEmail?: string | null;
        serviceAccountProjectId?: string | null;
        serviceAccountStatus?: 'active' | 'not_configured' | 'invalid_format';
        serviceAccountDiagnostic?: string | null;
        defaultSpreadsheetId?: string | null;
      };

      if (!res.ok || !data.serviceAccountConfigured) {
        throw new Error(
          data.error ||
            'Failed to verify and store Google Service Account JSON. Ensure the JSON key is valid and unrevoked.'
        );
      }

      setCapabilities({
        loaded: true,
        serviceAccountConfigured: Boolean(data.serviceAccountConfigured),
        serviceAccountSource: data.serviceAccountSource || 'vault',
        serviceAccountEmail: data.serviceAccountEmail || null,
        serviceAccountProjectId: data.serviceAccountProjectId || null,
        serviceAccountStatus: data.serviceAccountStatus || 'active',
        serviceAccountDiagnostic: data.serviceAccountDiagnostic || null,
        defaultSpreadsheetId: data.defaultSpreadsheetId ?? capabilitiesRef.current.defaultSpreadsheetId,
      });

      // Clear previous OAuth/policy errors so sync immediately switches over cleanly
      setLocalError(null);
      setLocalErrorResolution(null);
      resetSyncFailures();
      initialEnsureTriggeredRef.current = '';
      initialQueueDrainRef.current = '';

      await ensureIntegrationDoc(
        shopId,
        {
          connectionState: integrationRef.current?.spreadsheetId ? 'connected' : 'disconnected',
          lastError: '',
        },
        integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
      ).catch(() => undefined);

      return {
        serviceAccountEmail: data.serviceAccountEmail || null,
        serviceAccountProjectId: data.serviceAccountProjectId || null,
        serviceAccountSource: data.serviceAccountSource || 'vault',
      };
    },
    [shopId, sessionRole]
  );

  const removeServiceAccount = useCallback(async () => {
    const currentUser = userRef.current;
    if (!currentUser || !shopId || sessionRole !== 'owner') {
      throw new Error('Only the Owner/Admin account can manage Google Service Account credentials.');
    }

    const idToken = await currentUser.getIdToken();
    const res = await fetch('/api/admin/sheets/service-account', {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${idToken}` },
    });

    const data = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      error?: string;
      serviceAccountConfigured?: boolean;
      serviceAccountSource?: 'vault' | 'env' | 'none';
      serviceAccountEmail?: string | null;
      serviceAccountProjectId?: string | null;
      serviceAccountStatus?: 'active' | 'not_configured' | 'invalid_format';
      serviceAccountDiagnostic?: string | null;
      defaultSpreadsheetId?: string | null;
    };

    if (!res.ok) {
      throw new Error(data.error || 'Failed to remove saved Google Service Account credentials.');
    }

    const configured = Boolean(data.serviceAccountConfigured);
    setCapabilities({
      loaded: true,
      serviceAccountConfigured: configured,
      serviceAccountSource: data.serviceAccountSource || (configured ? 'env' : 'none'),
      serviceAccountEmail: data.serviceAccountEmail || null,
      serviceAccountProjectId: data.serviceAccountProjectId || null,
      serviceAccountStatus:
        data.serviceAccountStatus || (configured ? 'active' : 'not_configured'),
      serviceAccountDiagnostic: data.serviceAccountDiagnostic || null,
      defaultSpreadsheetId: data.defaultSpreadsheetId ?? capabilitiesRef.current.defaultSpreadsheetId,
    });

    if (!configured && !tokenRef.current) {
      setLocalError(null);
      setLocalErrorResolution(null);
      await ensureIntegrationDoc(
        shopId,
        {
          connectionState: 'disconnected',
          lastError: '',
        },
        integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
      ).catch(() => undefined);
    }
  }, [shopId, sessionRole]);

  const setAutoSyncEnabled = useCallback(
    async (enabled: boolean) => {
      if (!shopId || sessionRole !== 'owner') return;
      await ensureIntegrationDoc(
        shopId,
        { autoSyncEnabled: enabled },
        integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
      );
    },
    [shopId, sessionRole]
  );

  const clearSyncError = useCallback(() => {
    setLocalError(null);
    setLocalErrorResolution(null);
  }, []);

  const markPolicyEnforcedEncountered = useCallback(() => {
    const resolution = buildPolicyEnforcedResolution('sheets_oauth');
    setLocalError(resolution.summary);
    setLocalErrorResolution(resolution);
    if (shopId && sessionRole === 'owner') {
      void ensureIntegrationDoc(
        shopId,
        {
          connectionState: 'error',
          lastSyncStatus: 'error',
          lastError: resolution.summary,
        },
        integrationLoadedRef.current ? { knownIntegration: integrationRef.current } : undefined
      ).catch(() => undefined);
    }
  }, [shopId, sessionRole]);

  const exportWorkbook = useCallback(
    async (options?: {
      onProgress?: (progress: {
        step: number;
        totalSteps: number;
        collection: string;
        loaded: number;
        total: number | null;
      }) => void;
    }) => {
      let snapshot = latestDataRef.current;
      if (shopId) {
        const fullLedger = await fetchFullShopSnapshotPaginated(
          shopId,
          {
            sales: snapshot.sales,
            saleItems: snapshot.saleItems,
            purchases: snapshot.purchases,
            purchaseItems: snapshot.purchaseItems,
            expenses: snapshot.expenses,
            stockMovements: snapshot.stockMovements,
            stockAdjustments: snapshot.stockAdjustments,
          },
          {
            pageSize: EXPORT_PAGINATION_SIZE,
            onProgress: options?.onProgress,
          }
        );
        if (!fullLedger.allMatched) {
          throw new Error(
            'Export verification failed because some historical records were modified or unreachable while paginating. Please try again.'
          );
        }
        let allCustomers = snapshot.customers || [];
        let allCustomerPayments = snapshot.customerPayments || [];
        let allSalesReturns = snapshot.salesReturns || [];
        let allCustomerCredits = snapshot.customerCredits || [];
        try {
          const [custRes, payRes, retRes, creditRes] = await Promise.all([
            fetchAllDocsPaginated<Customer>(shopId, 'customers', undefined, {
              pageSize: EXPORT_PAGINATION_SIZE,
              verifyCount: false,
            }),
            fetchAllDocsPaginated<CustomerPayment>(shopId, 'customerPayments', undefined, {
              pageSize: EXPORT_PAGINATION_SIZE,
              verifyCount: false,
            }),
            fetchAllDocsPaginated<SaleReturn>(shopId, 'salesReturns', undefined, {
              pageSize: EXPORT_PAGINATION_SIZE,
              verifyCount: false,
            }),
            fetchAllDocsPaginated<CustomerCredit>(shopId, 'customerCredits', undefined, {
              pageSize: EXPORT_PAGINATION_SIZE,
              verifyCount: false,
            }),
          ]);
          allCustomers = mergeByIdKeepingPrimary(allCustomers, custRes.items);
          allCustomerPayments = mergeByIdKeepingPrimary(allCustomerPayments, payRes.items);
          allSalesReturns = mergeByIdKeepingPrimary(allSalesReturns, retRes.items);
          allCustomerCredits = mergeByIdKeepingPrimary(allCustomerCredits, creditRes.items);
        } catch {
          // Keep live loaded records if paginated fetch unavailable
        }
        snapshot = {
          ...snapshot,
          sales: fullLedger.collections.sales,
          saleItems: fullLedger.collections.saleItems,
          salesReturns: allSalesReturns,
          customerCredits: allCustomerCredits,
          purchases: fullLedger.collections.purchases,
          purchaseItems: fullLedger.collections.purchaseItems,
          expenses: fullLedger.collections.expenses,
          stockMovements: fullLedger.collections.stockMovements,
          stockAdjustments: fullLedger.collections.stockAdjustments,
          customers: allCustomers,
          customerPayments: allCustomerPayments,
        };
      }
      return exportAllTabsWorkbook(snapshot);
    },
    [shopId]
  );

  // Automatic initial spreadsheet creation & sync right after Owner signs in (Service Account or OAuth)
  useEffect(() => {
    const hasAuth = Boolean(googleSheetsAccessToken || capabilities.serviceAccountConfigured);
    if (
      sessionRole !== 'owner' ||
      !user ||
      !shopId ||
      !shopReady ||
      shopData.loading ||
      !integrationLoaded ||
      !capabilities.loaded ||
      !hasAuth ||
      !isOnline
    ) {
      return;
    }

    if (integration?.autoSyncEnabled === false) return;

    const alreadyInitializedSpreadsheet = Boolean(integration?.spreadsheetId);
    const pendingQueueJobs = queueJobs.filter((j) => j.status === 'pending');
    const dueBgTasks = getDueSheetsTasks(shopId);
    const neverSynced = !integration?.lastSyncAt;
    const authSuffix = googleSheetsAccessToken
      ? googleSheetsAccessToken.slice(-8)
      : 'sa';

    if (!alreadyInitializedSpreadsheet || neverSynced) {
      const runKey = `${shopId}:${integration?.spreadsheetId || 'new'}:${authSuffix}`;
      if (initialEnsureTriggeredRef.current === runKey) return;
      initialEnsureTriggeredRef.current = runKey;
      void executeSync(ALL_SHEET_NAMES, {
        explicitToken: googleSheetsAccessToken || undefined,
        forceFullChunked: true,
      });
      return;
    }

    const drainKey = `${shopId}:${authSuffix}:${isOnline ? '1' : '0'}`;
    const shouldDrainPendingJobs =
      pendingQueueJobs.length > 0 && initialQueueDrainRef.current !== drainKey;
    const shouldRunDueBgTasks = dueBgTasks.length > 0;

    if ((shouldDrainPendingJobs || shouldRunDueBgTasks) && !syncInFlightRef.current && retryTimerRef.current === null) {
      if (shouldDrainPendingJobs) {
        initialQueueDrainRef.current = drainKey;
      }
      const queuedTabs = Array.from(
        new Set<SheetTabName>([
          ...(shouldDrainPendingJobs
            ? pendingQueueJobs.flatMap((j) => j.targetSheets as SheetTabName[])
            : []),
          ...dueBgTasks.flatMap((t) => t.targetSheets),
        ])
      );
      if (queuedTabs.length > 0) {
        void executeSync(queuedTabs, {
          explicitToken: googleSheetsAccessToken || undefined,
        });
      }
      return;
    }

    // Ensure future backoff-scheduled background tasks wake up even after reloads
    const nextRetryAt = getNextSheetsRetryAt(shopId);
    if (nextRetryAt !== null && retryTimerRef.current === null) {
      const delayMs = Math.max(500, nextRetryAt - Date.now());
      retryTimerRef.current = window.setTimeout(() => {
        retryTimerRef.current = null;
        const readyTabs = Array.from(
          new Set<SheetTabName>(getDueSheetsTasks(shopId).flatMap((t) => t.targetSheets))
        );
        if (readyTabs.length > 0) {
          void executeSync(readyTabs, {
            explicitToken: googleSheetsAccessToken || undefined,
          });
        }
      }, delayMs);
    }
  }, [
    sessionRole,
    user,
    shopId,
    shopReady,
    shopData.loading,
    integrationLoaded,
    integration?.spreadsheetId,
    integration?.lastSyncAt,
    integration?.autoSyncEnabled,
    capabilities.loaded,
    capabilities.serviceAccountConfigured,
    googleSheetsAccessToken,
    isOnline,
    queueJobs,
    bgTasks,
    executeSync,
  ]);

  // Real-time background change detection across hot-window Firebase collections only
  // (historical lazy-loading & pagination < hotWindowCutoffIso never trigger false-dirty syncs)
  useEffect(() => {
    if (sessionRole !== 'owner' || !user || !shopId || !shopReady || shopData.loading) {
      return;
    }

    const detectTimer = window.setTimeout(() => {
      const hotCutoffIso = hotWindowCutoffIsoRef.current;
      const hotData = filterSnapshotForHotSignatures(latestDataRef.current, hotCutoffIso);
      const prevHotData = prevSigDataRef.current;
      const nextSigs = computeSignaturesIncremental(
        hotData,
        prevHotData,
        prevSigRef.current
      );
      prevSigDataRef.current = hotData;

      if (!prevSigRef.current || !prevHotData) {
        prevSigRef.current = nextSigs;
        return;
      }

      const dirtyTabs = getDirtyTabsFromSigDiff(prevSigRef.current, nextSigs);
      prevSigRef.current = nextSigs;

      if (dirtyTabs.length === 0) return;

      const hotDelta = detectHotWindowDelta(prevHotData, hotData, hotCutoffIso);
      const hasAnyHotDelta =
        hotDelta.affectedDates.length > 0 ||
        Object.keys(hotDelta.entityIdsByType).length > 0 ||
        Object.keys(hotDelta.deletedIds).length > 0;
      if (hasAnyHotDelta) {
        pendingAutoDeltaRef.current = mergeDeltaTrackers(
          pendingAutoDeltaRef.current,
          hotDelta
        );
      }

      if (integration?.autoSyncEnabled === false) return;

      dirtyTabs.forEach((t) => dirtyTabsRef.current.add(t));

      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }

      debounceTimerRef.current = window.setTimeout(() => {
        debounceTimerRef.current = null;
        const batchTabs = Array.from(dirtyTabsRef.current);
        dirtyTabsRef.current.clear();
        if (batchTabs.length > 0) {
          void executeSync(batchTabs);
        }
      }, 1800);
    }, 0);

    return () => window.clearTimeout(detectTimer);
  }, [
    sessionRole,
    user,
    shopId,
    shopReady,
    shopData.loading,
    shopData.hotWindowCutoffIso,
    shopData.products,
    shopData.sales,
    shopData.saleItems,
    shopData.salesReturns,
    shopData.purchases,
    shopData.purchaseItems,
    shopData.expenses,
    shopData.stockMovements,
    shopData.stockAdjustments,
    shopData.suppliers,
    shopData.customers,
    shopData.customerPayments,
    shopData.categories,
    shopData.brands,
    shopData.staffMembers,
    integration?.autoSyncEnabled,
    executeSync,
  ]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
      if (retryTimerRef.current !== null) {
        window.clearTimeout(retryTimerRef.current);
      }
    };
  }, []);

  const pendingCount = useMemo(() => {
    const bgPending = bgTasks.filter((t) => t.status === 'pending').length;
    if (bgPending > 0) return bgPending;
    return queueJobs
      .filter((j) => j.status === 'pending')
      .reduce((sum, j) => sum + (j.recordCount || j.targetSheets.length), 0);
  }, [bgTasks, queueJobs]);

  const completedCount = useMemo(
    () => bgTasks.filter((t) => t.status === 'completed').length,
    [bgTasks]
  );

  const failedCount = useMemo(() => {
    const bgFailed = bgTasks.filter((t) => t.status === 'failed').length;
    if (bgFailed > 0) return bgFailed;
    return queueJobs
      .filter((j) => j.status === 'failed')
      .reduce((sum, j) => sum + (j.recordCount || j.targetSheets.length), 0);
  }, [bgTasks, queueJobs]);

  const derivedErrorResolution = useMemo<SheetsErrorResolution | null>(() => {
    if (localErrorResolution) return localErrorResolution;
    if (capabilities.serviceAccountStatus === 'invalid_format') {
      return classifySheetsSyncError({
        message: capabilities.serviceAccountDiagnostic || 'Invalid Service Account JSON.',
        serviceAccountConfigured: capabilities.serviceAccountConfigured,
        serviceAccountEmail: capabilities.serviceAccountEmail,
        serviceAccountStatus: capabilities.serviceAccountStatus,
        serviceAccountDiagnostic: capabilities.serviceAccountDiagnostic,
      });
    }
    const persistedErr = localError || integration?.lastError;
    if (!persistedErr) return null;
    return classifySheetsSyncError({
      message: persistedErr,
      serviceAccountConfigured: capabilities.serviceAccountConfigured,
      serviceAccountEmail: capabilities.serviceAccountEmail,
      serviceAccountStatus: capabilities.serviceAccountStatus,
      serviceAccountDiagnostic: capabilities.serviceAccountDiagnostic,
    });
  }, [
    localErrorResolution,
    localError,
    integration?.lastError,
    capabilities.serviceAccountConfigured,
    capabilities.serviceAccountEmail,
    capabilities.serviceAccountStatus,
    capabilities.serviceAccountDiagnostic,
  ]);

  const value = useMemo<GoogleSheetsSyncContextValue>(
    () => ({
      integration,
      queueJobs,
      firebaseConnected: isOnline && shopReady,
      sheetsAuthorized: Boolean(googleSheetsAccessToken || capabilities.serviceAccountConfigured),
      serviceAccountConfigured: capabilities.serviceAccountConfigured,
      serviceAccountSource: capabilities.serviceAccountSource,
      serviceAccountEmail: capabilities.serviceAccountEmail,
      serviceAccountProjectId: capabilities.serviceAccountProjectId,
      serviceAccountStatus: capabilities.serviceAccountStatus,
      serviceAccountDiagnostic: capabilities.serviceAccountDiagnostic,
      isSyncing,
      syncProgress,
      pendingCount,
      completedCount,
      failedCount,
      sheetsQueueTasks: bgTasks,
      consecutiveFailures,
      lastError: localError || integration?.lastError || capabilities.serviceAccountDiagnostic || null,
      lastErrorResolution: derivedErrorResolution,
      connectAndInitializeSheets,
      linkSpreadsheet,
      syncNow,
      cancelSync,
      retryQueuedJobs,
      refreshCapabilities: fetchCapabilities,
      saveServiceAccountJson,
      removeServiceAccount,
      setAutoSyncEnabled,
      clearSyncError,
      markPolicyEnforcedEncountered,
      exportWorkbook,
    }),
    [
      integration,
      queueJobs,
      isOnline,
      shopReady,
      googleSheetsAccessToken,
      capabilities.serviceAccountConfigured,
      capabilities.serviceAccountSource,
      capabilities.serviceAccountEmail,
      capabilities.serviceAccountProjectId,
      capabilities.serviceAccountStatus,
      capabilities.serviceAccountDiagnostic,
      isSyncing,
      syncProgress,
      pendingCount,
      completedCount,
      failedCount,
      bgTasks,
      consecutiveFailures,
      localError,
      derivedErrorResolution,
      connectAndInitializeSheets,
      linkSpreadsheet,
      syncNow,
      cancelSync,
      retryQueuedJobs,
      fetchCapabilities,
      saveServiceAccountJson,
      removeServiceAccount,
      setAutoSyncEnabled,
      clearSyncError,
      markPolicyEnforcedEncountered,
      exportWorkbook,
    ]
  );

  return (
    <GoogleSheetsSyncContext.Provider value={value}>
      {children}
    </GoogleSheetsSyncContext.Provider>
  );
}

export function useGoogleSheetsSync() {
  return useContext(GoogleSheetsSyncContext);
}
