import { Ban, CheckCircle2, Download, Edit3, Filter, Grid3X3, Plus, Search, Trash2, UserPlus, Wallet, X } from 'lucide-react';
import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import {
  CompactSaleItemsList,
  type CompactSaleRowItem,
  useIsDesktopViewport,
} from '../components/CompactSaleItemsList';
import { CompactExpandableRow, CompactSection } from '../components/CompactSection';
import { NumericKeypadOverlay } from '../components/NumericKeypadOverlay';
import { SearchableProductSelector } from '../components/SearchableProductSelector';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { SalesUpsellAssistant } from '../components/SalesUpsellAssistant';
import { useAuth } from '../contexts/AuthContext';
import { useGoogleSheetsSync } from '../contexts/GoogleSheetsSyncContext';
import { useShopData } from '../contexts/ShopDataContext';
import { useToast } from '../contexts/ToastContext';
import { useSalesAssistant } from '../hooks/useSalesAssistant';
import {
  createCustomer,
  deleteCustomer,
  recordCustomerPayment,
  updateCustomer,
} from '../services/customerService';
import {
  haveSameProductSearchMetadata,
  queryProductsFromDatabase,
  reconcileSearchableProducts,
  type SearchableProductItem,
  type SearchableProductsReconcileState,
} from '../services/productSearchService';
import { computeTopActivityValues } from '../services/recordSearchService';
import { selectMinimalFifoBatchPrefix } from '../services/inventoryBatchService';
import { fetchSaleItemsBySaleId } from '../services/ledgerQueryService';
import {
  cancelSale,
  createSale,
  editSale,
  type SaleLineDraft,
} from '../services/salesService';
import type {
  Customer,
  InventoryBatch,
  PaymentMethod,
  Product,
  Sale,
  SaleItem,
  SalePaymentStatus,
  SaleType,
} from '../types/shop';
import {
  csvSafe,
  formatDateDDMMYYYY,
  formatNumber,
  formatPKR,
  getKarachiDateIso,
  getMonthKey,
  roundMoney,
  roundMoneyUp,
  validateOptionalCustomerWhatsapp,
  validateRequiredCustomerPhone,
} from '../utils/formatters';
import {
  formatStockBreakdown,
  getAllowedSaleUnits,
  getDefaultSaleUnit,
  getEffectiveBaseUnit,
  getEffectiveSaleType,
  getSaleUnitRuleMeta,
  isFractionalUnit,
  roundStockQty,
  validateSaleLineForSaleType,
} from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import {
  buildSellerFilterOptions,
  formatSaleSellerLabel,
  getSaleSellerKey,
  matchesSellerFilter,
  resolveCurrentAdminSeller,
} from '../utils/sellerAttribution';

interface LineFormRow {
  key: string;
  productId: string;
  unitName: string;
  conversionFactor: number;
  quantity: string;
  salePricePerUnit: string;
}

const SALES_HISTORY_PAGE_SIZE = 30;

function createRequestToken(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID()}`;
  }
  return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

function resolveSaleDue(sale: Sale): { paid: number; due: number; status: SalePaymentStatus } {
  const total = roundMoneyUp(Math.max(0, sale.totalAmount || 0));
  const paid =
    sale.amountPaid !== undefined
      ? roundMoneyUp(Math.min(total, Math.max(0, sale.amountPaid)))
      : total;
  const due =
    sale.balanceDue !== undefined
      ? roundMoneyUp(Math.max(0, sale.balanceDue))
      : roundMoneyUp(Math.max(0, total - paid));
  const status: SalePaymentStatus =
    sale.paymentStatus || (due === 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid');
  return { paid, due, status };
}

export function SalesPage() {
  const { user, shopId } = useAuth();
  const activeShopId = shopId || user?.uid || '';
  const {
    products,
    categories,
    productTemplates,
    sales,
    saleItems,
    customers = [],
    customerPayments = [],
    staffMembers,
    adminMembers,
    settings,
    inventoryBatches,
    hotWindowCutoffIso,
    lifetimeKPIs,
    ensureDateRangeLoaded,
    loadOlderSales,
    hasOlderSales,
    loadingOlderSales,
    loadOlderCustomerPayments,
    hasOlderCustomerPayments,
    loadingOlderCustomerPayments,
    syncHistoricalSaleRecord,
  } = useShopData();
  const { showToast } = useToast();
  const sheetsSync = useGoogleSheetsSync();
  const todayIso = getKarachiDateIso();
  const isHistoryDesktop = useIsDesktopViewport('(min-width: 768px)');
  const [extraSaleItemsBySaleId, setExtraSaleItemsBySaleId] = useState<
    Record<string, SaleItem[]>
  >({});

  // New Sale Form State
  const [saleDate, setSaleDate] = useState(todayIso);
  const [saleType, setSaleType] = useState<SaleType>('retail');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('Cash');
  const [customerId, setCustomerId] = useState('');
  const [paymentMode, setPaymentMode] = useState<SalePaymentStatus>('paid');
  const [amountPaidInput, setAmountPaidInput] = useState('');
  const [customerWhatsapp, setCustomerWhatsapp] = useState('');
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<LineFormRow[]>([]);
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [lastHighlightedKey, setLastHighlightedKey] = useState<string | null>(null);
  const [quickAddFeedback, setQuickAddFeedback] = useState<string | null>(null);
  const quickFeedbackTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const submitLockRef = useRef(false);
  const saleRequestIdRef = useRef<string | null>(null);
  const [allowStockOverride, setAllowStockOverride] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [cancellingSaleId, setCancellingSaleId] = useState<string | null>(null);
  const cancellingSaleIdRef = useRef<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [formSuccess, setFormSuccess] = useState<string | null>(null);

  // Quick Add Customer inline form (used inside Sales form)
  const [showQuickCustomer, setShowQuickCustomer] = useState(false);
  const [quickCustName, setQuickCustName] = useState('');
  const [quickCustPhone, setQuickCustPhone] = useState('');
  const [quickCustAddress, setQuickCustAddress] = useState('');
  const [quickCustLimit, setQuickCustLimit] = useState('');
  const [savingQuickCust, setSavingQuickCust] = useState(false);

  // Numeric Keypad Overlay Target (supports both New Sale & Edit Sale rows)
  const [keypadTarget, setKeypadTarget] = useState<{
    scope: 'create' | 'edit';
    rowKey: string;
  } | null>(null);

  // Direct Database Fallback Cache if needed
  const [dbFallbackItems, setDbFallbackItems] = useState<SearchableProductItem[] | null>(null);

  // Filters & History Window
  const [searchTerm, setSearchTerm] = useState('');
  const deferredSearchTerm = useDeferredValue(searchTerm);
  const [filterFrom, setFilterFrom] = useState('');
  const [filterTo, setFilterTo] = useState('');
  const [filterProductId, setFilterProductId] = useState('');
  const [filterSaleType, setFilterSaleType] = useState<'' | SaleType>('');
  const [filterPaymentStatus, setFilterPaymentStatus] = useState<'' | SalePaymentStatus>('');
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [filterPayment, setFilterPayment] = useState<'' | PaymentMethod>('');
  const [filterStaffId, setFilterStaffId] = useState('');
  const [filterWhatsappOnly, setFilterWhatsappOnly] = useState(false);
  const [historyRenderLimit, setHistoryRenderLimit] = useState(SALES_HISTORY_PAGE_SIZE);

  // Edit Modal State
  const [editingSale, setEditingSale] = useState<Sale | null>(null);
  const [editDate, setEditDate] = useState('');
  const [editSaleType, setEditSaleType] = useState<SaleType>('retail');
  const [editPayment, setEditPayment] = useState<PaymentMethod>('Cash');
  const [editCustomerId, setEditCustomerId] = useState('');
  const [editPaymentMode, setEditPaymentMode] = useState<SalePaymentStatus>('paid');
  const [editAmountPaid, setEditAmountPaid] = useState('');
  const [editWhatsapp, setEditWhatsapp] = useState('');
  const [editNotes, setEditNotes] = useState('');
  const [editRows, setEditRows] = useState<LineFormRow[]>([]);
  const [editError, setEditError] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const savingEditLockRef = useRef(false);

  // Customers & Receivables Management State
  const [customerSearch, setCustomerSearch] = useState('');
  const [expandedCustomerId, setExpandedCustomerId] = useState<string | null>(null);
  const [customerModal, setCustomerModal] = useState<{ open: boolean; editing: Customer | null }>({
    open: false,
    editing: null,
  });
  const [custNameInput, setCustNameInput] = useState('');
  const [custPhoneInput, setCustPhoneInput] = useState('');
  const [custAddressInput, setCustAddressInput] = useState('');
  const [custCreditLimitInput, setCustCreditLimitInput] = useState('');
  const [custNotesInput, setCustNotesInput] = useState('');
  const [custIsActiveInput, setCustIsActiveInput] = useState(true);
  const [savingCustModal, setSavingCustModal] = useState(false);
  const [custModalError, setCustModalError] = useState<string | null>(null);
  const [deletingCustId, setDeletingCustId] = useState<string | null>(null);

  // Collect Receivable Payment Modal State
  const [collectModal, setCollectModal] = useState<{
    customer: Customer;
    preselectedSaleId?: string;
  } | null>(null);
  const [collectSaleId, setCollectSaleId] = useState('');
  const [collectDate, setCollectDate] = useState(todayIso);
  const [collectMethod, setCollectMethod] = useState<PaymentMethod>('Cash');
  const [collectAmount, setCollectAmount] = useState('');
  const [collectNotes, setCollectNotes] = useState('');
  const [collectError, setCollectError] = useState<string | null>(null);
  const [savingCollect, setSavingCollect] = useState(false);
  const collectLockRef = useRef(false);
  const collectRequestIdRef = useRef<string | null>(null);

  const prevHistoryOptionsRef = useRef<Map<string, { prod: Product; opt: SearchableSelectOption }>>(
    new Map()
  );
  const historyProductOptions = useMemo<SearchableSelectOption[]>(() => {
    const prevMap = prevHistoryOptionsRef.current;
    return products.map((p) => {
      const cached = prevMap.get(p.id);
      if (
        cached &&
        cached.prod.name === p.name &&
        cached.prod.brandName === p.brandName &&
        cached.prod.categoryName === p.categoryName &&
        cached.prod.currentStock === p.currentStock &&
        (cached.prod.isActive !== false) === (p.isActive !== false) &&
        (cached.prod.baseUnit || cached.prod.unit) === (p.baseUnit || p.unit)
      ) {
        return cached.opt;
      }
      const bd = formatStockBreakdown(p.currentStock, p);
      const statusTag = p.isActive === false ? ' · Inactive' : '';
      return {
        value: p.id,
        label: p.name,
        subtitle: `${p.brandName || 'Unbranded'} · ${p.categoryName || 'Uncategorized'}${statusTag}`,
        meta: `Stock: ${bd.summaryText}`,
        keywords: [p.name, p.brandName, p.categoryName],
      };
    });
  }, [products]);
  useEffect(() => {
    const next = new Map<string, { prod: Product; opt: SearchableSelectOption }>();
    for (let i = 0; i < products.length; i += 1) {
      next.set(products[i].id, { prod: products[i], opt: historyProductOptions[i] });
    }
    prevHistoryOptionsRef.current = next;
  }, [products, historyProductOptions]);

  const historyPaymentOptions = useMemo<SearchableSelectOption[]>(
    () => [
      { value: 'Cash', label: 'Cash', subtitle: 'Cash sales' },
      { value: 'Online', label: 'Online', subtitle: 'Bank / wallet sales' },
    ],
    []
  );

  const historyStaffOptions = useMemo<SearchableSelectOption[]>(
    () =>
      buildSellerFilterOptions({
        sales,
        staffMembers,
        adminMembers,
        settings,
        user,
        shopId: activeShopId,
        includeAllOwnersOption: true,
      }),
    [sales, staffMembers, adminMembers, settings, user, activeShopId]
  );

  const frequentHistoryProductIds = useMemo(
    () => computeTopActivityValues(saleItems, (i) => i.productId, 5),
    [saleItems]
  );
  const frequentHistoryStaffIds = useMemo(
    () => computeTopActivityValues(sales, (s) => getSaleSellerKey(s), 5),
    [sales]
  );

  const customerMap = useMemo(() => new Map(customers.map((c) => [c.id, c])), [customers]);

  const customerSelectOptions = useMemo<SearchableSelectOption[]>(() => {
    return customers
      .filter((c) => c.isActive !== false)
      .map((c) => ({
        value: c.id,
        label: c.name,
        subtitle: [
          c.phone || '',
          c.creditLimit && c.creditLimit > 0 ? `Limit ${formatPKR(c.creditLimit)}` : '',
        ]
          .filter(Boolean)
          .join(' · ') || 'Active Customer',
        meta:
          roundMoneyUp(c.outstandingBalance || 0) > 0
            ? `Due: ${formatPKR(roundMoneyUp(c.outstandingBalance))}`
            : undefined,
        keywords: [c.name, c.phone || '', c.address || ''].filter(Boolean),
      }));
  }, [customers]);

  const frequentCustomerIds = useMemo(
    () => computeTopActivityValues(sales, (s) => s.customerId || '', 5),
    [sales]
  );

  const collectedPaymentSaleIds = useMemo(() => {
    const set = new Set<string>();
    for (const p of customerPayments) {
      if (p.saleId) set.add(p.saleId);
      if (Array.isArray(p.allocations)) {
        for (const a of p.allocations) {
          if (a?.saleId) set.add(a.saleId);
        }
      }
    }
    return set;
  }, [customerPayments]);

  const productMap = useMemo(() => new Map(products.map((p) => [p.id, p])), [products]);

  const activeBatchesByProductId = useMemo(() => {
    const map = new Map<string, InventoryBatch[]>();
    for (const b of inventoryBatches) {
      if (b.status !== 'active' || roundStockQty(b.remainingBaseQty) <= 0) continue;
      let list = map.get(b.productId);
      if (!list) {
        list = [];
        map.set(b.productId, list);
      }
      list.push(b);
    }
    return map;
  }, [inventoryBatches]);

  const prevAllowedUnitsRef = useRef<
    Map<string, { prod: Product; units: ReturnType<typeof getAllowedSaleUnits> }>
  >(new Map());
  const prevAllowedUnitsMapRef = useRef<Map<string, ReturnType<typeof getAllowedSaleUnits>> | null>(
    null
  );
  const allowedUnitsByProductId = useMemo(() => {
    const prevMap = prevAllowedUnitsRef.current;
    const prevUnitsMap = prevAllowedUnitsMapRef.current;
    const map = new Map<string, ReturnType<typeof getAllowedSaleUnits>>();
    let anyChanged = !prevUnitsMap || prevUnitsMap.size !== products.length;
    for (const p of products) {
      const cached = prevMap.get(p.id);
      if (cached && haveSameProductSearchMetadata(cached.prod, p)) {
        map.set(p.id, cached.units);
      } else {
        map.set(p.id, getAllowedSaleUnits(p));
        anyChanged = true;
      }
    }
    if (!anyChanged && prevUnitsMap) {
      return prevUnitsMap;
    }
    return map;
  }, [products]);
  useEffect(() => {
    prevAllowedUnitsMapRef.current = allowedUnitsByProductId;
    const next = new Map<string, { prod: Product; units: ReturnType<typeof getAllowedSaleUnits> }>();
    for (const p of products) {
      const units = allowedUnitsByProductId.get(p.id);
      if (units) next.set(p.id, { prod: p, units });
    }
    prevAllowedUnitsRef.current = next;
  }, [products, allowedUnitsByProductId]);

  const prevSearchableStateRef = useRef<SearchableProductsReconcileState | null>(null);
  const searchableProductsState = useMemo(
    () =>
      reconcileSearchableProducts(
        products,
        { categories, productTemplates },
        prevSearchableStateRef.current,
        { includeInactive: false }
      ),
    [products, categories, productTemplates]
  );

  useEffect(() => {
    prevSearchableStateRef.current = searchableProductsState;
  }, [searchableProductsState]);

  const searchableItems = useMemo(() => {
    if (products.length > 0) {
      return searchableProductsState.items;
    }
    return (dbFallbackItems || []).filter((i) => i.isActive !== false);
  }, [products.length, searchableProductsState.items, dbFallbackItems]);

  const {
    suggestion: upsellSuggestion,
    dismissSuggestion,
    onSuggestionAccepted,
    onProductAdded: notifyAssistantProductAdded,
    onCartCleared: notifyAssistantCartCleared,
    onSaleSaved: notifyAssistantSaleSaved,
  } = useSalesAssistant({
    cart: rows,
    catalog: searchableItems,
  });

  const handleRefreshCatalog = async () => {
    if (!activeShopId) return;
    const fetched = await queryProductsFromDatabase({
      shopId: activeShopId,
      role: 'owner',
      maxDocs: 1000,
    });
    setDbFallbackItems(fetched);
  };

  const saleItemsBySaleId = useMemo(() => {
    const map = new Map<string, SaleItem[]>();
    const seenBySale = new Map<string, Set<string>>();
    const pushItem = (item: SaleItem) => {
      let seen = seenBySale.get(item.saleId);
      if (!seen) {
        seen = new Set<string>();
        seenBySale.set(item.saleId, seen);
      }
      if (seen.has(item.id)) return;
      seen.add(item.id);
      const list = map.get(item.saleId) || [];
      list.push(item);
      map.set(item.saleId, list);
    };
    for (const item of saleItems) {
      pushItem(item);
    }
    for (const extraList of Object.values(extraSaleItemsBySaleId)) {
      for (const item of extraList) {
        pushItem(item);
      }
    }
    return map;
  }, [saleItems, extraSaleItemsBySaleId]);

  useEffect(() => {
    if (filterFrom && filterFrom < hotWindowCutoffIso) {
      void ensureDateRangeLoaded(filterFrom, filterTo || todayIso, ['sales', 'saleItems']);
    }
  }, [filterFrom, filterTo, todayIso, hotWindowCutoffIso, ensureDateRangeLoaded]);

  const ensureSaleItemsLoaded = useCallback(
    async (sale: Sale): Promise<SaleItem[]> => {
      const existing = saleItemsBySaleId.get(sale.id) || [];
      if (!activeShopId || sale.itemCount <= 0 || existing.length >= sale.itemCount) {
        return existing;
      }
      try {
        const fetched = await fetchSaleItemsBySaleId(activeShopId, sale.id);
        if (fetched.length > 0) {
          setExtraSaleItemsBySaleId((prev) => ({
            ...prev,
            [sale.id]: fetched,
          }));
          return fetched;
        }
      } catch (err) {
        console.warn('Failed to load historical sale items:', err);
      }
      return existing;
    },
    [activeShopId, saleItemsBySaleId]
  );

  // Daily, Monthly, Yearly totals
  const salesTotals = useMemo(() => {
    const currentMonth = getMonthKey(todayIso);
    const currentYear = todayIso.slice(0, 4);
    let daily = 0;
    let monthly = 0;
    let yearly = 0;
    for (const s of sales) {
      if (s.status === 'cancelled') continue;
      if (s.saleDate === todayIso) daily = roundMoney(daily + s.totalAmount);
      if (getMonthKey(s.saleDate) === currentMonth) monthly = roundMoney(monthly + s.totalAmount);
      if (s.saleDate.slice(0, 4) === currentYear) yearly = roundMoney(yearly + s.totalAmount);
    }
    if (lifetimeKPIs && lifetimeKPIs.yearStr === currentYear) {
      yearly = lifetimeKPIs.yearlySales;
    }
    return { daily, monthly, yearly };
  }, [sales, todayIso, lifetimeKPIs]);

  const triggerAddedConfirmation = (
    rowKey: string,
    name: string,
    qty: number,
    unitName: string,
    unitPrice: number
  ) => {
    const label = `${name} (${formatNumber(qty)} ${unitName} · ${formatPKR(roundMoneyUp(qty * roundMoneyUp(unitPrice)))})`;
    showToast({
      id: 'sale-product-added',
      title: 'Product added successfully',
      message: label,
      tone: 'success',
      durationMs: 2200,
    });
    setQuickAddFeedback(`Product added successfully · ${label}`);
    setLastHighlightedKey(rowKey);

    if (quickFeedbackTimerRef.current !== null) {
      window.clearTimeout(quickFeedbackTimerRef.current);
    }
    quickFeedbackTimerRef.current = window.setTimeout(() => {
      setQuickAddFeedback(null);
    }, 2600);

    if (highlightTimerRef.current !== null) {
      window.clearTimeout(highlightTimerRef.current);
    }
    highlightTimerRef.current = window.setTimeout(() => {
      setLastHighlightedKey(null);
    }, 1600);
  };

  const removeRow = useCallback((key: string) => {
    setRows((prev) => prev.filter((r) => r.key !== key));
    setExpandedRowKey((cur) => (cur === key ? null : cur));
  }, []);

  const getProductUsedBaseExcludingRow = (
    targetRows: LineFormRow[],
    productId: string,
    excludeKey?: string
  ) => {
    let total = 0;
    for (const r of targetRows) {
      if (r.productId !== productId || (excludeKey && r.key === excludeKey)) continue;
      const qty = Math.max(0, Number(r.quantity) || 0);
      const conv = roundStockQty(r.conversionFactor) || 1;
      total = roundStockQty(total + qty * conv);
    }
    return total;
  };

  const handleSaleTypeChange = (nextType: SaleType) => {
    if (nextType === saleType) return;
    saleRequestIdRef.current = null;
    setFormError(null);
    setSaleType(nextType);
    setRows((prev) =>
      prev.map((r) => {
        const prod = productMap.get(r.productId);
        if (!prod) return r;
        const meta = getSaleUnitRuleMeta(prod, r.unitName || getEffectiveBaseUnit(prod), nextType);
        return {
          ...r,
          salePricePerUnit: String(meta.unitPrice),
        };
      })
    );
  };

  const handleQuickAddProduct = (item: SearchableProductItem) => {
    saleRequestIdRef.current = null;
    setFormError(null);
    setFormSuccess(null);
    notifyAssistantProductAdded();

    const prod = productMap.get(item.id);
    if ((prod && prod.isActive === false) || item.isActive === false) {
      setFormError(`Selected product "${item.name}" is inactive and cannot be sold.`);
      return;
    }
    const source = prod || item;
    const baseUnit = getEffectiveBaseUnit(source);
    const defUnit = getDefaultSaleUnit(source);
    const unitMeta = getSaleUnitRuleMeta(source, defUnit.unitName, saleType);
    const missingCatalogWholesale = saleType === 'wholesale' && !unitMeta.hasValidWholesalePrice;

    const existing = rows.find(
      (r) =>
        r.productId === item.id &&
        r.unitName.trim().toLowerCase() === unitMeta.unitName.trim().toLowerCase()
    );

    if (existing) {
      const fractional = isFractionalUnit(unitMeta.unitName);
      const currentQty = Math.max(0, roundStockQty(Number(existing.quantity) || 0));
      const nextQty = fractional
        ? roundStockQty(currentQty + 1)
        : Math.max(1, Math.floor(currentQty) + 1);
      const otherBase = getProductUsedBaseExcludingRow(rows, item.id, existing.key);
      const totalBaseRequested = roundStockQty(otherBase + nextQty * existing.conversionFactor);

      if (!allowStockOverride && totalBaseRequested > item.currentStock) {
        setFormError(
          `Cannot exceed available stock for "${item.name}" (${formatNumber(item.currentStock)} ${baseUnit}).`
        );
        return;
      }
      const unitPrice = roundMoneyUp(Number(existing.salePricePerUnit) || unitMeta.unitPrice);
      setRows((prev) => {
        const updated = { ...existing, quantity: String(nextQty) };
        return [updated, ...prev.filter((r) => r.key !== existing.key)];
      });
      if (missingCatalogWholesale && unitPrice <= 0) {
        setExpandedRowKey(existing.key);
        showToast({
          id: 'sale-product-added',
          title: 'Enter custom wholesale price',
          message: `${item.name} (${unitMeta.unitName}) has no catalog wholesale price. Enter a custom price before saving.`,
          tone: 'warning',
          durationMs: 3600,
        });
      } else {
        triggerAddedConfirmation(existing.key, item.name, nextQty, unitMeta.unitName, unitPrice);
      }
      return;
    }

    const initialQty =
      saleType === 'wholesale'
        ? unitMeta.minQty || unitMeta.multipleQty || 1
        : 1;
    const otherBase = getProductUsedBaseExcludingRow(rows, item.id);
    const neededBase = roundStockQty(otherBase + initialQty * unitMeta.conversionQty);
    if (!allowStockOverride && neededBase > item.currentStock) {
      setFormError(
        `Cannot exceed available stock for "${item.name}" (${formatNumber(item.currentStock)} ${baseUnit}).`
      );
      return;
    }

    const defaultSalePrice = roundMoneyUp(unitMeta.unitPrice);
    const newKey = `row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setRows((prev) => [
      {
        key: newKey,
        productId: item.id,
        unitName: unitMeta.unitName,
        conversionFactor: unitMeta.conversionQty,
        quantity: String(initialQty),
        salePricePerUnit: String(defaultSalePrice),
      },
      ...prev.filter((r) => Boolean(r.productId)),
    ]);
    if (missingCatalogWholesale) {
      setExpandedRowKey(newKey);
      showToast({
        id: 'sale-product-added',
        title: 'Enter custom wholesale price',
        message: `${item.name} (${unitMeta.unitName}) has no catalog wholesale price. Enter a custom price before saving.`,
        tone: 'warning',
        durationMs: 3600,
      });
    } else {
      triggerAddedConfirmation(
        newKey,
        item.name,
        initialQty,
        unitMeta.unitName,
        defaultSalePrice
      );
    }
  };

  const stepCreateRowQuantity = useCallback(
    (key: string, delta: number) => {
      saleRequestIdRef.current = null;
      setRows((prev) => {
        const row = prev.find((r) => r.key === key);
        if (!row) return prev;
        const prod = productMap.get(row.productId);
        const fractional = isFractionalUnit(row.unitName);
        const cur = Math.max(0, roundStockQty(Number(row.quantity) || 0));
        const next = fractional
          ? Math.max(0.25, roundStockQty((cur || 1) + delta))
          : Math.max(1, Math.floor(cur || 1) + delta);

        if (prod && !allowStockOverride) {
          let otherBase = 0;
          for (const r of prev) {
            if (r.productId !== prod.id || r.key === row.key) continue;
            const q = Math.max(0, Number(r.quantity) || 0);
            otherBase = roundStockQty(otherBase + q * (roundStockQty(r.conversionFactor) || 1));
          }
          const totalBaseRequested = roundStockQty(otherBase + next * row.conversionFactor);
          if (totalBaseRequested > prod.currentStock) {
            setFormError(
              `Cannot exceed available stock for "${prod.name}" (${formatNumber(prod.currentStock)} ${getEffectiveBaseUnit(prod)}).`
            );
            return prev;
          }
        }
        setFormError(null);
        return prev.map((r) => (r.key === key ? { ...r, quantity: String(next) } : r));
      });
    },
    [productMap, allowStockOverride]
  );

  const updateRowField = useCallback((key: string, field: 'quantity' | 'salePricePerUnit', value: string) => {
    saleRequestIdRef.current = null;
    setFormError(null);
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, [field]: value } : r)));
  }, []);

  const handleToggleCreateExpand = useCallback((key: string) => {
    setExpandedRowKey((cur) => (cur === key ? null : key));
  }, []);

  const handleChangeCreateQuantity = useCallback(
    (key: string, val: string) => updateRowField(key, 'quantity', val),
    [updateRowField]
  );

  const handleChangeCreatePrice = useCallback(
    (key: string, val: string) => updateRowField(key, 'salePricePerUnit', val),
    [updateRowField]
  );

  const handleOpenCreateKeypad = useCallback((key: string) => {
    setKeypadTarget({ scope: 'create', rowKey: key });
  }, []);

  const handleChangeRowUnit = useCallback(
    (scope: 'create' | 'edit', key: string, nextUnitName: string) => {
      const setter = scope === 'create' ? setRows : setEditRows;
      if (scope === 'create') {
        saleRequestIdRef.current = null;
        setFormError(null);
      } else {
        setEditError(null);
      }
      const targetSaleType = scope === 'create' ? saleType : editSaleType;

      setter((prev) =>
        prev.map((r) => {
          if (r.key !== key) return r;
          const prod = productMap.get(r.productId);
          if (!prod) return { ...r, unitName: nextUnitName };
          const meta = getSaleUnitRuleMeta(prod, nextUnitName, targetSaleType);
          return {
            ...r,
            unitName: meta.unitName,
            conversionFactor: meta.conversionQty || 1,
            salePricePerUnit: String(roundMoneyUp(meta.unitPrice)),
          };
        })
      );
    },
    [productMap, saleType, editSaleType]
  );

  const handleChangeCreateUnit = useCallback(
    (key: string, unitName: string) => handleChangeRowUnit('create', key, unitName),
    [handleChangeRowUnit]
  );

  const draftTotals = useMemo(() => {
    let totalAmount = 0;
    let totalCost = 0;
    let itemCount = 0;
    let totalBaseUnits = 0;
    for (const r of rows) {
      const prod = productMap.get(r.productId);
      const qty = Math.max(0, roundStockQty(Number(r.quantity) || 0));
      const price = roundMoneyUp(Number(r.salePricePerUnit) || 0);
      const baseQty = roundStockQty(qty * (r.conversionFactor || 1));
      if (prod) {
        itemCount += 1;
        totalBaseUnits = roundStockQty(totalBaseUnits + baseQty);
        if (qty > 0) {
          totalAmount = roundMoneyUp(totalAmount + roundMoneyUp(qty * price));
          totalCost = roundMoney(totalCost + baseQty * prod.purchasePrice);
        }
      }
    }
    let amountPaid = totalAmount;
    if (paymentMode === 'unpaid') {
      amountPaid = 0;
    } else if (paymentMode === 'partial') {
      amountPaid = roundMoneyUp(Math.max(0, Number(amountPaidInput) || 0));
    }
    const balanceDue = roundMoneyUp(Math.max(0, totalAmount - amountPaid));
    return {
      totalAmount,
      totalCost,
      estimatedProfit: roundMoney(totalAmount - totalCost),
      itemCount,
      totalUnits: totalBaseUnits,
      amountPaid,
      balanceDue,
    };
  }, [rows, productMap, paymentMode, amountPaidInput]);

  const compactSaleItems = useMemo<CompactSaleRowItem[]>(() => {
    return rows.reduce<CompactSaleRowItem[]>((acc, r) => {
      const prod = productMap.get(r.productId);
      if (prod) {
        const baseUnit = getEffectiveBaseUnit(prod);
        const unitLabel = r.unitName || baseUnit;
        const qtyNum = Math.max(0, roundStockQty(Number(r.quantity) || 0));
        const priceNum = roundMoneyUp(Number(r.salePricePerUnit) || 0);
        const validation = validateSaleLineForSaleType(prod, unitLabel, qtyNum, saleType, {
          allowCustomPrice: true,
          customUnitPrice: priceNum,
        });
        let ruleError = validation.valid ? undefined : validation.error;
        if (!ruleError && saleType === 'wholesale' && priceNum <= 0) {
          ruleError = `Wholesale selling price is missing or zero for "${prod.name}" (${unitLabel}).`;
        }
        acc.push({
          key: r.key,
          productId: r.productId,
          name: prod.name,
          brandName: prod.brandName,
          unit: baseUnit,
          unitName: unitLabel,
          conversionFactor: r.conversionFactor || 1,
          allowedUnits: allowedUnitsByProductId.get(prod.id) || getAllowedSaleUnits(prod),
          currentStock: prod.currentStock,
          quantity: r.quantity,
          salePricePerUnit: r.salePricePerUnit,
          wholesalePrice: validation.meta.wholesalePrice,
          wholesaleMinQty: validation.meta.minQty,
          wholesaleMultipleQty: validation.meta.multipleQty,
          ruleError,
          purchasePrice: prod.purchasePrice,
        });
      }
      return acc;
    }, []);
  }, [rows, productMap, allowedUnitsByProductId, saleType]);

  const selectedCustomer = useMemo(
    () => (customerId ? customerMap.get(customerId) || null : null),
    [customerId, customerMap]
  );

  const selectedCustomerCreditStatus = useMemo(() => {
    if (!selectedCustomer || draftTotals.balanceDue <= 0) {
      return { projected: 0, limit: 0, exceeded: false };
    }
    const current = roundMoneyUp(Math.max(0, selectedCustomer.outstandingBalance || 0));
    const projected = roundMoneyUp(current + draftTotals.balanceDue);
    const limit = roundMoneyUp(Math.max(0, selectedCustomer.creditLimit || 0));
    return {
      projected,
      limit,
      exceeded: limit > 0 && projected > limit,
    };
  }, [selectedCustomer, draftTotals.balanceDue]);

  const editSelectedCustomer = useMemo(
    () => (editCustomerId ? customerMap.get(editCustomerId) || null : null),
    [editCustomerId, customerMap]
  );

  const editDraftBalanceDue = useMemo(() => {
    const editTotal = editRows.reduce((sum, r) => {
      const qty = Math.max(0, roundStockQty(Number(r.quantity) || 0));
      const price = roundMoneyUp(Number(r.salePricePerUnit) || 0);
      return r.productId && qty > 0 ? roundMoneyUp(sum + roundMoneyUp(qty * price)) : sum;
    }, 0);
    if (editPaymentMode === 'paid') return 0;
    if (editPaymentMode === 'unpaid') return editTotal;
    const paid = roundMoneyUp(Math.max(0, Number(editAmountPaid) || 0));
    return roundMoneyUp(Math.max(0, editTotal - paid));
  }, [editRows, editPaymentMode, editAmountPaid]);

  const handleSaveSale = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || submitLockRef.current) return;
    const stopClientPrep = startPerfTimer();
    setFormError(null);
    setFormSuccess(null);

    const activeRows = rows.filter((r) => r.productId);
    if (activeRows.length === 0) {
      setFormError('Search and select at least one product to record a sale.');
      return;
    }

    const optPhoneError = validateOptionalCustomerWhatsapp(customerWhatsapp);
    if (optPhoneError) {
      setFormError(optPhoneError);
      return;
    }

    const baseQtyByProduct = new Map<string, number>();
    const expectedStockByProduct: Record<string, number> = {};
    const items: SaleLineDraft[] = [];
    for (const r of activeRows) {
      const prod = productMap.get(r.productId);
      if (!prod) {
        setFormError('Selected product was not found.');
        return;
      }
      if (prod.isActive === false) {
        setFormError(`Selected product "${prod.name}" is inactive and cannot be sold.`);
        return;
      }
      expectedStockByProduct[prod.id] = roundStockQty(prod.currentStock);
      const baseUnit = getEffectiveBaseUnit(prod);
      const unitLabel = r.unitName || baseUnit;
      const conv = roundStockQty(r.conversionFactor || 1) || 1;
      const rawQty = Number(r.quantity);
      const qty = isFractionalUnit(unitLabel) ? roundStockQty(rawQty) : Math.floor(rawQty);
      const price = roundMoneyUp(Number(r.salePricePerUnit));

      if (!Number.isFinite(qty) || qty <= 0) {
        setFormError(`Quantity for "${prod.name}" must be greater than zero.`);
        return;
      }
      if (!Number.isFinite(price) || price < 0) {
        setFormError(`Selling price for "${prod.name}" cannot be negative.`);
        return;
      }

      const ruleCheck = validateSaleLineForSaleType(prod, unitLabel, qty, saleType, {
        allowCustomPrice: true,
        customUnitPrice: price,
      });
      if (!ruleCheck.valid) {
        setFormError(ruleCheck.error);
        return;
      }
      if (saleType === 'wholesale' && price <= 0) {
        setFormError(
          `Wholesale selling price is missing or zero for "${prod.name}" (${unitLabel}).`
        );
        return;
      }

      const lineBaseQty = roundStockQty(qty * conv);
      const cumulativeBase = roundStockQty((baseQtyByProduct.get(r.productId) || 0) + lineBaseQty);
      baseQtyByProduct.set(r.productId, cumulativeBase);
      if (!allowStockOverride && cumulativeBase > prod.currentStock) {
        setFormError(
          `Insufficient stock for "${prod.name}". Available: ${formatNumber(prod.currentStock)} ${baseUnit}, Requested: ${formatNumber(cumulativeBase)} ${baseUnit}.`
        );
        return;
      }

      items.push({
        productId: r.productId,
        unitName: unitLabel,
        conversionFactor: conv,
        quantity: qty,
        salePricePerUnit: price,
      });
    }

    if ((paymentMode === 'partial' || paymentMode === 'unpaid') && !customerId) {
      setFormError('Please select a customer for partial or unpaid credit sales.');
      return;
    }

    let resolvedAmountPaid: number | undefined;
    if (paymentMode === 'partial') {
      const rawPaid = Number(amountPaidInput);
      if (!Number.isFinite(rawPaid) || rawPaid < 0) {
        setFormError('Amount paid cannot be negative.');
        return;
      }
      const roundedPaid = roundMoneyUp(rawPaid);
      if (roundedPaid > draftTotals.totalAmount) {
        setFormError(
          `Amount paid (${formatPKR(roundedPaid)}) cannot exceed sale total (${formatPKR(draftTotals.totalAmount)}).`
        );
        return;
      }
      resolvedAmountPaid = roundedPaid;
    } else if (paymentMode === 'unpaid') {
      resolvedAmountPaid = 0;
    } else {
      resolvedAmountPaid = draftTotals.totalAmount;
    }

    if (selectedCustomerCreditStatus.exceeded && selectedCustomer) {
      setFormError(
        `Credit limit exceeded for "${selectedCustomer.name}". Projected balance ${formatPKR(selectedCustomerCreditStatus.projected)} exceeds limit ${formatPKR(selectedCustomerCreditStatus.limit)}.`
      );
      return;
    }

    const computedBalanceDue = roundMoneyUp(
      Math.max(0, draftTotals.totalAmount - (resolvedAmountPaid ?? draftTotals.totalAmount))
    );
    if (computedBalanceDue > 0) {
      const reqPhoneError = validateRequiredCustomerPhone(
        customerWhatsapp,
        selectedCustomer?.phone
      );
      if (reqPhoneError) {
        setFormError(reqPhoneError);
        return;
      }
    }

    const candidateBatches: InventoryBatch[] = [];
    for (const pid of baseQtyByProduct.keys()) {
      const list = activeBatchesByProductId.get(pid);
      if (list && list.length > 0) {
        for (const b of list) candidateBatches.push(b);
      }
    }
    const { prefixBatchIds, hasMoreActiveBatchesByProduct } = selectMinimalFifoBatchPrefix(
      candidateBatches,
      baseQtyByProduct
    );

    const currentSeller = resolveCurrentAdminSeller(
      user,
      activeShopId,
      adminMembers,
      settings,
      sales
    );

    recordPerfMetric(
      'sales_save',
      'client_validate_prep',
      stopClientPrep(),
      {
        lines: items.length,
        products: baseQtyByProduct.size,
        prefixBatches: prefixBatchIds.length,
        totalActiveBatches: candidateBatches.length,
      },
      { docsRead: 0 }
    );

    const reqToken = saleRequestIdRef.current || createRequestToken('sale');
    saleRequestIdRef.current = reqToken;

    submitLockRef.current = true;
    setSubmitting(true);
    const stopSave = startPerfTimer();
    try {
      await createSale(
        activeShopId,
        {
          saleDate,
          saleType,
          paymentMethod,
          customerId: customerId || undefined,
          paymentMode,
          amountPaid: resolvedAmountPaid,
          customerWhatsapp,
          notes,
          items,
          clientRequestId: reqToken,
        },
        {
          allowStockOverride,
          activeBatchIds: prefixBatchIds,
          expectedStockByProduct,
          hasMoreActiveBatchesByProduct,
          recordedBy: currentSeller,
        }
      );
      recordPerfMetric('sales_save', 'owner_checkout_commit', stopSave(), {
        lines: items.length,
        batches: prefixBatchIds.length,
      });
      const stopUiRaf = startPerfTimer();
      saleRequestIdRef.current = null;
      setCustomerWhatsapp('');
      setNotes('');
      setRows([]);
      setPaymentMode('paid');
      setAmountPaidInput('');
      setExpandedRowKey(null);
      setQuickAddFeedback(null);
      notifyAssistantSaleSaved();
      setFormSuccess(
        `${saleType === 'wholesale' ? 'Wholesale' : 'Retail'} sale saved and inventory updated.`
      );
      window.requestAnimationFrame(() => {
        recordPerfMetric('sales_save', 'ui_response_raf', stopUiRaf(), {
          lines: items.length,
        });
        const searchEl = document.getElementById('quick-add-product-search') as HTMLInputElement | null;
        if (searchEl && window.innerWidth >= 768) {
          searchEl.focus();
        }
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to save sale.');
    } finally {
      submitLockRef.current = false;
      setSubmitting(false);
    }
  };

  const mapSaleItemsToFormRows = useCallback(
    (items: SaleItem[]): LineFormRow[] =>
      items.map((item) => {
        const prod = productMap.get(item.productId);
        const fallbackUnit = prod ? getEffectiveBaseUnit(prod) : 'Piece';
        return {
          key: item.id,
          productId: item.productId,
          unitName: item.unitName || fallbackUnit,
          conversionFactor: item.conversionFactor || 1,
          quantity: String(item.unitQuantity ?? item.quantity),
          salePricePerUnit: String(item.salePricePerUnit),
        };
      }),
    [productMap]
  );

  const handleQuickCreateCustomer = async () => {
    if (!activeShopId || savingQuickCust) return;
    setFormError(null);
    const trimmed = quickCustName.trim();
    if (!trimmed) {
      setFormError('Customer name is required.');
      return;
    }
    const parsedLimit = quickCustLimit.trim() !== '' ? Number(quickCustLimit) : 0;
    if (!Number.isFinite(parsedLimit) || parsedLimit < 0) {
      setFormError('Credit limit cannot be negative.');
      return;
    }
    setSavingQuickCust(true);
    try {
      const id = await createCustomer(
        activeShopId,
        {
          name: trimmed,
          phone: quickCustPhone.trim(),
          address: quickCustAddress.trim(),
          creditLimit: parsedLimit > 0 ? parsedLimit : undefined,
        },
        { existingCustomers: customers }
      );
      setCustomerId(id);
      if (!customerWhatsapp.trim() && quickCustPhone.trim()) {
        setCustomerWhatsapp(quickCustPhone.trim());
      }
      setQuickCustName('');
      setQuickCustPhone('');
      setQuickCustAddress('');
      setQuickCustLimit('');
      setShowQuickCustomer(false);
      showToast({
        title: 'Customer added',
        message: trimmed,
        tone: 'success',
      });
    } catch (err) {
      setFormError(err instanceof Error ? err.message : 'Failed to add customer.');
    } finally {
      setSavingQuickCust(false);
    }
  };

  const openEditModal = async (sale: Sale) => {
    const initialItems = saleItemsBySaleId.get(sale.id) || [];
    const resolvedPay = resolveSaleDue(sale);
    setEditingSale(sale);
    setEditDate(sale.saleDate);
    setEditSaleType(getEffectiveSaleType(sale.saleType));
    setEditPayment(sale.paymentMethod);
    setEditCustomerId(sale.customerId || '');
    setEditPaymentMode(resolvedPay.status);
    setEditAmountPaid(String(resolvedPay.paid));
    setEditWhatsapp(sale.customerWhatsapp || '');
    setEditNotes(sale.notes);
    setEditRows(mapSaleItemsToFormRows(initialItems));
    setEditError(null);
    if (sale.itemCount > 0 && initialItems.length < sale.itemCount) {
      const fullItems = await ensureSaleItemsLoaded(sale);
      setEditingSale((current) => {
        if (current?.id === sale.id) {
          setEditRows(mapSaleItemsToFormRows(fullItems));
        }
        return current;
      });
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || !editingSale || savingEditLockRef.current) return;
    setEditError(null);

    const items: SaleLineDraft[] = [];
    for (const r of editRows) {
      if (!r.productId) {
        setEditError('Please select a product for every row.');
        return;
      }
      const qty = roundStockQty(Number(r.quantity));
      const price = roundMoneyUp(Number(r.salePricePerUnit));
      if (!Number.isFinite(qty) || qty <= 0 || !Number.isFinite(price) || price < 0) {
        setEditError('Enter valid positive quantities and non-negative prices.');
        return;
      }
      const prod = productMap.get(r.productId);
      const unitLabel = r.unitName || (prod ? getEffectiveBaseUnit(prod) : 'Piece');
      if (prod) {
        const ruleCheck = validateSaleLineForSaleType(prod, unitLabel, qty, editSaleType, {
          allowCustomPrice: true,
          customUnitPrice: price,
        });
        if (!ruleCheck.valid) {
          setEditError(ruleCheck.error);
          return;
        }
      }
      if (editSaleType === 'wholesale' && price <= 0) {
        setEditError(
          `Wholesale selling price is missing or zero for "${prod?.name || 'Product'}" (${unitLabel}).`
        );
        return;
      }
      items.push({
        productId: r.productId,
        unitName: unitLabel,
        conversionFactor: roundStockQty(r.conversionFactor || 1) || 1,
        quantity: qty,
        salePricePerUnit: price,
      });
    }

    if ((editPaymentMode === 'partial' || editPaymentMode === 'unpaid') && !editCustomerId) {
      setEditError('Please select a customer for partial or unpaid credit sales.');
      return;
    }

    const editTotalAmount = items.reduce(
      (sum, it) => roundMoneyUp(sum + roundMoneyUp(it.quantity * it.salePricePerUnit)),
      0
    );
    let resolvedEditPaid: number | undefined;
    if (editPaymentMode === 'partial') {
      const parsedPaid = roundMoneyUp(Number(editAmountPaid) || 0);
      if (parsedPaid < 0 || parsedPaid > editTotalAmount) {
        setEditError(
          `Amount paid (${formatPKR(parsedPaid)}) cannot exceed sale total (${formatPKR(editTotalAmount)}).`
        );
        return;
      }
      resolvedEditPaid = parsedPaid;
    } else if (editPaymentMode === 'unpaid') {
      resolvedEditPaid = 0;
    } else {
      resolvedEditPaid = editTotalAmount;
    }

    const existingItems = saleItemsBySaleId.get(editingSale.id) || [];
    const oldBaseByPid = new Map<string, number>();
    for (const oldItem of existingItems) {
      if (oldItem.status === 'cancelled') continue;
      const baseQ = roundStockQty(oldItem.baseQuantity ?? oldItem.quantity * (oldItem.conversionFactor || 1));
      oldBaseByPid.set(oldItem.productId, roundStockQty((oldBaseByPid.get(oldItem.productId) || 0) + baseQ));
    }
    const newBaseByPid = new Map<string, number>();
    for (const line of items) {
      const baseQ = roundStockQty(line.quantity * (line.conversionFactor || 1));
      newBaseByPid.set(line.productId, roundStockQty((newBaseByPid.get(line.productId) || 0) + baseQ));
    }
    for (const [pid, newBase] of newBaseByPid.entries()) {
      const oldBase = oldBaseByPid.get(pid) ?? 0;
      if (newBase > oldBase) {
        const prod = productMap.get(pid);
        if (prod && prod.isActive === false) {
          setEditError(`Selected product "${prod.name}" is inactive and cannot be added to this sale.`);
          return;
        }
      }
    }

    const editBalanceDue = roundMoneyUp(
      Math.max(0, editTotalAmount - (resolvedEditPaid ?? editTotalAmount))
    );
    const editTargetCustomer = editCustomerId ? customerMap.get(editCustomerId) || null : null;
    const editPhoneError =
      editBalanceDue > 0
        ? validateRequiredCustomerPhone(editWhatsapp, editTargetCustomer?.phone)
        : validateOptionalCustomerWhatsapp(editWhatsapp);
    if (editPhoneError) {
      setEditError(editPhoneError);
      return;
    }

    savingEditLockRef.current = true;
    setSavingEdit(true);
    try {
      await editSale(
        activeShopId,
        editingSale,
        existingItems,
        {
          saleDate: editDate,
          saleType: editSaleType,
          paymentMethod: editPayment,
          customerId: editCustomerId,
          paymentMode: editPaymentMode,
          amountPaid: resolvedEditPaid,
          customerWhatsapp: editWhatsapp,
          notes: editNotes,
          items,
        },
        { allowStockOverride }
      );
      if (editingSale.saleDate < hotWindowCutoffIso || editDate < hotWindowCutoffIso) {
        await syncHistoricalSaleRecord(editingSale.id);
      }
      setEditingSale(null);
      showToast({ title: 'Sale updated', message: editingSale.saleNumber, tone: 'success' });
    } catch (err) {
      setEditError(err instanceof Error ? err.message : 'Failed to update sale.');
    } finally {
      savingEditLockRef.current = false;
      setSavingEdit(false);
    }
  };

  const handleCancelSale = async (sale: Sale) => {
    if (!activeShopId || cancellingSaleIdRef.current) return;
    setFormError(null);
    cancellingSaleIdRef.current = sale.id;
    setCancellingSaleId(sale.id);
    try {
      await cancelSale(activeShopId, sale, 'Cancelled from sales history');
      if (sale.saleDate < hotWindowCutoffIso) {
        await syncHistoricalSaleRecord(sale.id);
      }
      const autoSyncOn = sheetsSync?.integration?.autoSyncEnabled !== false;
      if (sheetsSync?.sheetsAuthorized && autoSyncOn) {
        showToast({
          title: 'Sale cancelled',
          tone: 'success',
          message: `${sale.saleNumber} cancelled, stock restored, and Google Sheets update queued.`,
        });
      } else if (sheetsSync?.sheetsAuthorized && !autoSyncOn) {
        showToast({
          title: 'Sale cancelled',
          tone: 'success',
          message: `${sale.saleNumber} cancelled and stock restored. Auto-sync is paused.`,
          actionLabel: 'Sync Sheet Now',
          onAction: () => {
            void sheetsSync
              .syncNow([
                'Products',
                'Inventory',
                'Sales',
                'Sales Details',
                'Stock Movements',
                'Daily Summary',
                'Monthly Summary',
                'Staff Performance',
                ...(sale.customerId ? (['Customers'] as const) : []),
              ])
              .catch(() => undefined);
          },
        });
      } else {
        showToast({
          title: 'Sale cancelled',
          tone: 'success',
          message: `${sale.saleNumber} cancelled and inventory restored.`,
        });
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to cancel sale.';
      setFormError(msg);
      showToast({
        title: 'Cancel failed',
        tone: 'error',
        message: msg,
      });
    } finally {
      cancellingSaleIdRef.current = null;
      setCancellingSaleId(null);
    }
  };

  const filteredSales = useMemo(() => {
    const q = deferredSearchTerm.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    return sales.filter((s) => {
      if (filterFrom && s.saleDate < filterFrom) return false;
      if (filterTo && s.saleDate > filterTo) return false;
      if (filterPayment && s.paymentMethod !== filterPayment) return false;
      if (filterSaleType && getEffectiveSaleType(s.saleType) !== filterSaleType) return false;
      if (filterPaymentStatus && resolveSaleDue(s).status !== filterPaymentStatus) return false;
      if (filterWhatsappOnly && !s.customerWhatsapp) return false;
      if (!matchesSellerFilter(s, filterStaffId)) return false;
      const items = saleItemsBySaleId.get(s.id) || [];
      if (filterProductId && !items.some((i) => i.productId === filterProductId)) return false;
      if (q) {
        const matchNumber = s.saleNumber.toLowerCase().includes(q);
        const matchNotes = s.notes.toLowerCase().includes(q);
        const matchCustomer = (s.customerName || '').toLowerCase().includes(q);
        const matchStaff = formatSaleSellerLabel(s).toLowerCase().includes(q);
        const phone = (s.customerWhatsapp || '').toLowerCase();
        const phoneDigits = phone.replace(/\D/g, '');
        const matchWhatsapp =
          phone.includes(q) || (qDigits.length >= 3 && phoneDigits.includes(qDigits));
        const matchProduct = items.some((i) => i.productName.toLowerCase().includes(q));
        if (
          !matchNumber &&
          !matchNotes &&
          !matchCustomer &&
          !matchProduct &&
          !matchStaff &&
          !matchWhatsapp
        ) {
          return false;
        }
      }
      return true;
    });
  }, [
    sales,
    saleItemsBySaleId,
    deferredSearchTerm,
    filterFrom,
    filterTo,
    filterPayment,
    filterSaleType,
    filterPaymentStatus,
    filterStaffId,
    filterProductId,
    filterWhatsappOnly,
  ]);

  useEffect(() => {
    setHistoryRenderLimit(SALES_HISTORY_PAGE_SIZE);
  }, [
    searchTerm,
    filterFrom,
    filterTo,
    filterPayment,
    filterSaleType,
    filterPaymentStatus,
    filterStaffId,
    filterProductId,
    filterWhatsappOnly,
  ]);

  const visibleHistorySales = useMemo(
    () => filteredSales.slice(0, historyRenderLimit),
    [filteredSales, historyRenderLimit]
  );

  const handleExportCustomerContactsCsv = () => {
    const contacts = filteredSales.filter((s) => Boolean(s.customerWhatsapp?.trim()));
    if (contacts.length === 0) {
      showToast({
        title: 'No WhatsApp contacts to export',
        tone: 'info',
        message: 'No matching sales contain a customer WhatsApp number.',
      });
      return;
    }

    const csvEscape = (val: string | number) => {
      const safe = csvSafe(String(val ?? ''));
      return `"${safe.replace(/"/g, '""')}"`;
    };

    const headers = [
      'Sale Number',
      'Sale Date',
      'Customer WhatsApp Number',
      'Total Amount (PKR)',
      'Payment Method',
      'Recorded By',
      'Status',
    ];
    const lines = [
      headers.map(csvEscape).join(','),
      ...contacts.map((s) =>
        [
          s.saleNumber,
          s.saleDateTime || formatDateDDMMYYYY(s.saleDate),
          s.customerWhatsapp || '',
          roundMoney(s.totalAmount),
          s.paymentMethod,
          formatSaleSellerLabel(s),
          s.status === 'cancelled' ? 'Cancelled' : 'Completed',
        ]
          .map(csvEscape)
          .join(',')
      ),
    ];

    const blob = new Blob([lines.join('\r\n')], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `CareMart_Customer_WhatsApp_Contacts_${todayIso}.csv`;
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);

    showToast({
      title: 'Contacts exported',
      tone: 'success',
      message: `Exported ${formatNumber(contacts.length)} customer WhatsApp contact records.`,
    });
  };

  const formatSaleItemQty = (item: SaleItem) => {
    const qty = item.unitQuantity ?? item.quantity;
    const unit = item.unitName ? ` ${item.unitName}` : '';
    return `${formatNumber(qty)}${unit}`;
  };

  return (
    <div className="space-y-4">
      {/* Daily / Monthly / Yearly Sales Totals */}
      <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
        <div className="cm-surface border rounded-xl p-3">
          <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Daily Sales (Today)</div>
          <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
            {formatPKR(salesTotals.daily)}
          </div>
        </div>
        <div className="cm-surface border rounded-xl p-3">
          <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Monthly Sales</div>
          <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
            {formatPKR(salesTotals.monthly)}
          </div>
        </div>
        <div className="col-span-2 sm:col-span-1 cm-surface border rounded-xl p-3">
          <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Yearly Sales</div>
          <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
            {formatPKR(salesTotals.yearly)}
          </div>
        </div>
      </div>

      {/* Compact Manual Sales Entry Form */}
      <section className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
              Manual Sales Entry
            </h2>
            <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
              Search or speak product names to add quickly; tap any row to edit unit, quantity or price.
            </p>
          </div>
          <div className="flex items-center gap-3">
            <label className="inline-flex items-center gap-2 text-xs text-[var(--cm-text-secondary)] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={allowStockOverride}
                onChange={(e) => setAllowStockOverride(e.target.checked)}
                className="rounded border-[var(--cm-border-strong)] accent-[var(--cm-accent)]"
              />
              <span>Stock override</span>
            </label>
            {draftTotals.itemCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setRows([]);
                  setExpandedRowKey(null);
                  setQuickAddFeedback(null);
                  setFormError(null);
                  notifyAssistantCartCleared();
                }}
                className="text-xs font-medium text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] cursor-pointer"
              >
                Clear All ({formatNumber(draftTotals.itemCount)})
              </button>
            )}
          </div>
        </div>

        {formError && (
          <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
            {formError}
          </div>
        )}
        {formSuccess && (
          <div className="p-3 bg-[var(--cm-success-soft)] border border-[var(--cm-success-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-success)] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{formSuccess}</span>
          </div>
        )}

        <form onSubmit={handleSaveSale} className="space-y-4">
          {/* Sale Type (Retail vs Wholesale) + Compact Sale Metadata */}
          <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5 sm:gap-3">
            <div className="col-span-2 sm:col-span-1">
              <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Sale Type
              </span>
              <div
                role="group"
                aria-label="Sale type"
                className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[42px]"
              >
                {(['retail', 'wholesale'] as SaleType[]).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    aria-pressed={saleType === mode}
                    onClick={() => handleSaleTypeChange(mode)}
                    className={`text-xs font-semibold rounded-md transition-colors cursor-pointer capitalize whitespace-nowrap ${
                      saleType === mode
                        ? 'bg-[var(--cm-bg-surface)] text-[var(--cm-accent-text)] border border-[var(--cm-border)] shadow-2xs'
                        : 'text-[var(--cm-text-secondary)] hover:text-[var(--cm-text-primary)]'
                    }`}
                  >
                    {mode}
                  </button>
                ))}
              </div>
            </div>

            <div>
              <label htmlFor="sale-date" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Sale Date
              </label>
              <input
                id="sale-date"
                type="date"
                required
                value={saleDate}
                onChange={(e) => setSaleDate(e.target.value)}
                className="w-full min-h-[42px] px-2.5 py-1.5 text-xs sm:text-sm border cm-input rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div>
              <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Method
              </span>
              <div className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[42px]">
                {(['Cash', 'Online'] as PaymentMethod[]).map((method) => (
                  <button
                    key={method}
                    type="button"
                    onClick={() => setPaymentMethod(method)}
                    className={`text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      paymentMethod === method
                        ? 'bg-[var(--cm-bg-surface)] text-[var(--cm-accent-text)] border border-[var(--cm-border)] shadow-2xs'
                        : 'text-[var(--cm-text-secondary)] hover:text-[var(--cm-text-primary)]'
                    }`}
                  >
                    {method}
                  </button>
                ))}
              </div>
            </div>

            <div className="col-span-2 sm:col-span-1">
              <label htmlFor="sale-customer-whatsapp" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Customer WhatsApp {draftTotals.balanceDue > 0 && !selectedCustomer?.phone ? '*' : '(Optional)'}
              </label>
              <input
                id="sale-customer-whatsapp"
                type="tel"
                inputMode="tel"
                autoComplete="tel"
                maxLength={32}
                placeholder="+92 3XX XXXXXXX"
                value={customerWhatsapp}
                onChange={(e) => {
                  setFormError(null);
                  setCustomerWhatsapp(e.target.value);
                }}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border cm-input rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div className="col-span-2 sm:col-span-1">
              <label htmlFor="sale-notes" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Notes (Optional)
              </label>
              <input
                id="sale-notes"
                type="text"
                maxLength={500}
                placeholder="Reference note"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full min-h-[42px] px-3 py-1.5 text-sm border cm-input rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>
          </div>

          {/* Customer Account & Credit / Partial Payment Controls */}
          <div className="p-3 cm-subtle border rounded-xl space-y-2.5">
            <div className="grid grid-cols-1 md:grid-cols-12 gap-2.5 items-end">
              <div className="md:col-span-5">
                <div className="flex items-center justify-between mb-1">
                  <label className="text-[11px] font-medium text-[var(--cm-text-secondary)]">
                    Customer Account {paymentMode !== 'paid' ? '*' : '(Optional)'}
                  </label>
                  <button
                    type="button"
                    onClick={() => setShowQuickCustomer((v) => !v)}
                    className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    <UserPlus className="w-3 h-3" />
                    <span>{showQuickCustomer ? 'Close' : '+ New Customer'}</span>
                  </button>
                </div>
                <SearchableSelect
                  ariaLabel="Select customer"
                  suggestionScope="customer"
                  suggestedValues={frequentCustomerIds}
                  options={customerSelectOptions}
                  value={customerId}
                  onChange={(val) => {
                    saleRequestIdRef.current = null;
                    setFormError(null);
                    setCustomerId(val);
                    const picked = customerMap.get(val);
                    if (picked && !customerWhatsapp.trim() && picked.phone) {
                      setCustomerWhatsapp(picked.phone);
                    }
                  }}
                  emptyOptionLabel="Walk-in Customer"
                  placeholder="Walk-in Customer"
                  searchPlaceholder="Search customer name or phone..."
                />
              </div>

              <div className={paymentMode === 'partial' ? 'md:col-span-4' : 'md:col-span-4'}>
                <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                  Payment Status
                </span>
                <div className="grid grid-cols-3 gap-1 p-1 bg-[var(--cm-bg-surface)] rounded-lg border border-[var(--cm-border)] min-h-[42px]">
                  {(['paid', 'partial', 'unpaid'] as SalePaymentStatus[]).map((pm) => (
                    <button
                      key={pm}
                      type="button"
                      onClick={() => {
                        saleRequestIdRef.current = null;
                        setFormError(null);
                        setPaymentMode(pm);
                      }}
                      className={`text-xs font-semibold rounded-md capitalize transition-colors cursor-pointer ${
                        paymentMode === pm
                          ? 'bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)] border border-[var(--cm-accent-border)]'
                          : 'text-[var(--cm-text-secondary)] hover:text-[var(--cm-text-primary)]'
                      }`}
                    >
                      {pm}
                    </button>
                  ))}
                </div>
              </div>

              {paymentMode === 'partial' ? (
                <div className="md:col-span-3">
                  <label htmlFor="sale-amount-paid" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                    Amount Paid Now (PKR)
                  </label>
                  <input
                    id="sale-amount-paid"
                    type="number"
                    min={0}
                    max={Math.max(0, draftTotals.totalAmount)}
                    step="1"
                    placeholder="0"
                    value={amountPaidInput}
                    onChange={(e) => {
                      saleRequestIdRef.current = null;
                      setFormError(null);
                      setAmountPaidInput(e.target.value);
                    }}
                    className="w-full min-h-[42px] px-3 py-1.5 text-sm border cm-input rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                  />
                </div>
              ) : (
                <div className="md:col-span-3 flex items-center justify-between md:justify-end gap-3 px-2 py-1 text-xs font-mono-num">
                  <span className="text-[var(--cm-text-muted)]">Balance Due:</span>
                  <span
                    className={`font-bold ${
                      draftTotals.balanceDue > 0 ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-success)]'
                    }`}
                  >
                    {formatPKR(draftTotals.balanceDue)}
                  </span>
                </div>
              )}
            </div>

            {selectedCustomer && (
              <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--cm-text-secondary)] pt-1 border-t border-[var(--cm-border)] font-mono-num">
                <span>
                  <strong className="font-sans text-[var(--cm-text-primary)]">{selectedCustomer.name}</strong>
                  {' · '}Outstanding: {formatPKR(roundMoneyUp(selectedCustomer.outstandingBalance || 0))}
                  {selectedCustomer.creditLimit && selectedCustomer.creditLimit > 0
                    ? ` · Limit: ${formatPKR(roundMoneyUp(selectedCustomer.creditLimit))}`
                    : ''}
                </span>
                {draftTotals.balanceDue > 0 && (
                  <span
                    className={
                      selectedCustomerCreditStatus.exceeded
                        ? 'font-semibold text-[var(--cm-danger)]'
                        : 'font-semibold text-[var(--cm-warning)]'
                    }
                  >
                    New Balance: {formatPKR(selectedCustomerCreditStatus.projected)}
                    {selectedCustomerCreditStatus.exceeded ? ' (Exceeds Credit Limit!)' : ''}
                  </span>
                )}
              </div>
            )}

            {showQuickCustomer && (
              <div className="p-2.5 cm-surface border border-[var(--cm-border)] rounded-lg space-y-2">
                <div className="text-xs font-semibold text-[var(--cm-text-primary)]">
                  Quick Add Customer
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-4 gap-2">
                  <input
                    type="text"
                    placeholder="Customer Name *"
                    maxLength={150}
                    value={quickCustName}
                    onChange={(e) => setQuickCustName(e.target.value)}
                    className="cm-input px-2.5 py-1.5 text-xs border rounded-md"
                  />
                  <input
                    type="tel"
                    placeholder="Phone / WhatsApp"
                    maxLength={40}
                    value={quickCustPhone}
                    onChange={(e) => setQuickCustPhone(e.target.value)}
                    className="cm-input px-2.5 py-1.5 text-xs border rounded-md font-mono-num"
                  />
                  <input
                    type="text"
                    placeholder="Address (optional)"
                    maxLength={200}
                    value={quickCustAddress}
                    onChange={(e) => setQuickCustAddress(e.target.value)}
                    className="cm-input px-2.5 py-1.5 text-xs border rounded-md"
                  />
                  <div className="flex items-center gap-1.5">
                    <input
                      type="number"
                      min={0}
                      step="1"
                      placeholder="Credit Limit (Opt.)"
                      value={quickCustLimit}
                      onChange={(e) => setQuickCustLimit(e.target.value)}
                      className="cm-input flex-1 min-w-0 px-2.5 py-1.5 text-xs border rounded-md font-mono-num"
                    />
                    <button
                      type="button"
                      disabled={savingQuickCust || !quickCustName.trim()}
                      onClick={() => void handleQuickCreateCustomer()}
                      className="px-3 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-md cursor-pointer shrink-0"
                    >
                      {savingQuickCust ? '...' : 'Save'}
                    </button>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Searchable Quick Product Picker (Voice Search EXCLUSIVE to Sales Entry) */}
          <div className="p-3 bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] rounded-xl space-y-2">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="quick-add-product-search"
                className="block text-xs font-semibold text-[var(--cm-text-primary)]"
              >
                Quick Add Product
              </label>
              <span className="text-[11px] text-[var(--cm-text-muted)]">Auto-clears after adding</span>
            </div>
            <SearchableProductSelector
              inputId="quick-add-product-search"
              mode="quick-add"
              items={searchableItems}
              allowOutOfStock={allowStockOverride}
              enableVoiceSearch={true}
              onSelect={handleQuickAddProduct}
              onRefreshCatalog={handleRefreshCatalog}
            />
            {quickAddFeedback && (
              <div
                role="status"
                className="flex items-center gap-1.5 text-xs font-medium text-[var(--cm-success)] pt-0.5"
              >
                <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                <span className="truncate">{quickAddFeedback}</span>
              </div>
            )}
          </div>

          <SalesUpsellAssistant
            suggestion={upsellSuggestion}
            onAddProduct={handleQuickAddProduct}
            onDismiss={dismissSuggestion}
            onAccepted={onSuggestionAccepted}
          />

          {/* Compact Collapsible Products List */}
          <CompactSaleItemsList
            items={compactSaleItems}
            expandedKey={expandedRowKey}
            onToggleExpand={handleToggleCreateExpand}
            onStepQuantity={stepCreateRowQuantity}
            onChangeQuantity={handleChangeCreateQuantity}
            onChangeUnit={handleChangeCreateUnit}
            onOpenKeypad={handleOpenCreateKeypad}
            onChangePrice={handleChangeCreatePrice}
            onRemove={removeRow}
            saleType={saleType}
            priceEditable={true}
            allowStockOverride={allowStockOverride}
            showProfit={true}
            lastHighlightedKey={lastHighlightedKey}
          />

          {/* Sticky Bottom Sale Summary & Save Bar */}
          <div className="sticky bottom-2 z-20 bg-[var(--cm-bg-surface)]/95 backdrop-blur-md border border-[var(--cm-border)] rounded-xl shadow-md px-3.5 py-2.5 sm:px-4 flex items-center justify-between gap-3">
            <div className="min-w-0 flex items-center gap-4 sm:gap-6">
              <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-[11px] text-[var(--cm-text-muted)] font-mono-num tabular-nums leading-tight">
                  <span
                    className={`font-sans px-1.5 py-0.2 rounded text-[10px] font-semibold uppercase ${
                      saleType === 'wholesale'
                        ? 'bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)]'
                        : 'bg-[var(--cm-bg-subtle)] text-[var(--cm-text-secondary)]'
                    }`}
                  >
                    {saleType}
                  </span>
                  <span>
                    {formatNumber(draftTotals.itemCount)}{' '}
                    {draftTotals.itemCount === 1 ? 'line' : 'lines'}
                  </span>
                  <span className="hidden sm:inline">
                    · {formatNumber(draftTotals.totalUnits)} base qty
                  </span>
                </div>
                <div className="text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] leading-tight truncate">
                  {formatPKR(draftTotals.totalAmount)}
                </div>
              </div>

              <div className="hidden sm:block border-l border-[var(--cm-border)] pl-4">
                <div className="text-[11px] text-[var(--cm-text-muted)] leading-tight">Est. Profit</div>
                <div
                  className={`text-sm font-bold font-mono-num tabular-nums leading-tight ${
                    draftTotals.estimatedProfit >= 0 ? 'text-[var(--cm-success)]' : 'text-[var(--cm-danger)]'
                  }`}
                >
                  {formatPKR(draftTotals.estimatedProfit)}
                </div>
              </div>

              {draftTotals.balanceDue > 0 && (
                <div className="hidden md:block border-l border-[var(--cm-border)] pl-4">
                  <div className="text-[11px] text-[var(--cm-text-muted)] leading-tight">Balance Due</div>
                  <div className="text-sm font-bold font-mono-num tabular-nums text-[var(--cm-warning)] leading-tight">
                    {formatPKR(draftTotals.balanceDue)}
                  </div>
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={submitting || products.length === 0}
              className="min-h-[44px] px-5 py-2.5 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] active:scale-[0.98] disabled:opacity-50 rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer"
            >
              {submitting
                ? 'Saving Sale...'
                : saleType === 'wholesale'
                  ? 'Save Wholesale Sale'
                  : 'Save Sale'}
            </button>
          </div>
        </form>
      </section>

      {/* Complete Sales History */}
      <CompactSection
        title="Sales History"
        summary={`${formatNumber(filteredSales.length)} records`}
        collapsible={true}
        defaultOpen={true}
        actions={
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleExportCustomerContactsCsv}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] border border-[var(--cm-border)] rounded-md cursor-pointer"
              title="Export customer WhatsApp numbers from filtered sales as CSV"
            >
              <Download className="w-3.5 h-3.5" />
              <span className="hidden sm:inline">Export WhatsApp Contacts</span>
              <span className="sm:hidden">Contacts CSV</span>
            </button>
            <button
              type="button"
              onClick={() => setShowMobileFilters((v) => !v)}
              className="lg:hidden inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] rounded-md cursor-pointer"
            >
              <Filter className="w-3.5 h-3.5" />
              <span>{showMobileFilters ? 'Hide Filters' : 'Filters'}</span>
            </button>
          </div>
        }
      >
        <div className="p-3 sm:p-4 border-b border-[var(--cm-border)] space-y-2.5">
          <div className="flex flex-col sm:flex-row sm:items-center gap-2">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search sale #, WhatsApp #, staff, or product..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border cm-input rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>
            <label className="inline-flex items-center gap-2 px-3 min-h-[40px] text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] rounded-lg cursor-pointer select-none shrink-0">
              <input
                type="checkbox"
                checked={filterWhatsappOnly}
                onChange={(e) => setFilterWhatsappOnly(e.target.checked)}
                className="rounded border-[var(--cm-border-strong)] accent-[var(--cm-accent)]"
              />
              <span>Has WhatsApp #</span>
            </label>
          </div>

          <div
            className={`${
              showMobileFilters ? 'grid' : 'hidden lg:grid'
            } grid-cols-2 sm:grid-cols-3 lg:grid-cols-7 gap-2`}
          >
            <input
              type="date"
              aria-label="Filter from date"
              value={filterFrom}
              onChange={(e) => setFilterFrom(e.target.value)}
              className="w-full min-h-[38px] px-2.5 py-1.5 text-xs border cm-input rounded-lg font-mono-num"
            />
            <input
              type="date"
              aria-label="Filter to date"
              value={filterTo}
              onChange={(e) => setFilterTo(e.target.value)}
              className="w-full min-h-[38px] px-2.5 py-1.5 text-xs border cm-input rounded-lg font-mono-num"
            />
            <select
              aria-label="Filter by sale type"
              value={filterSaleType}
              onChange={(e) => setFilterSaleType(e.target.value as '' | SaleType)}
              className="w-full min-h-[38px] px-2.5 py-1.5 text-xs border cm-input rounded-lg"
            >
              <option value="">All Sale Types</option>
              <option value="retail">Retail</option>
              <option value="wholesale">Wholesale</option>
            </select>
            <select
              aria-label="Filter by invoice payment status"
              value={filterPaymentStatus}
              onChange={(e) => setFilterPaymentStatus(e.target.value as '' | SalePaymentStatus)}
              className="w-full min-h-[38px] px-2.5 py-1.5 text-xs border cm-input rounded-lg"
            >
              <option value="">All Paid / Credit</option>
              <option value="paid">Paid</option>
              <option value="partial">Partial</option>
              <option value="unpaid">Unpaid</option>
            </select>
            <div className="col-span-2 sm:col-span-1">
              <SearchableSelect
                options={historyProductOptions}
                value={filterProductId}
                onChange={setFilterProductId}
                emptyOptionLabel="All Products"
                placeholder="All Products"
                searchPlaceholder="Search product..."
                ariaLabel="Filter by product"
                suggestionScope="product"
                suggestedValues={frequentHistoryProductIds}
                size="sm"
              />
            </div>
            <div>
              <SearchableSelect
                options={historyPaymentOptions}
                value={filterPayment}
                onChange={(val) => setFilterPayment(val as '' | PaymentMethod)}
                emptyOptionLabel="All Methods"
                placeholder="All Methods"
                searchPlaceholder="Search payment..."
                ariaLabel="Filter by payment method"
                showFrequentSection={false}
                size="sm"
              />
            </div>
            <div>
              <SearchableSelect
                options={historyStaffOptions}
                value={filterStaffId}
                onChange={setFilterStaffId}
                emptyOptionLabel="All Sellers"
                placeholder="All Sellers"
                searchPlaceholder="Search admin or staff..."
                ariaLabel="Filter by admin or staff member"
                suggestionScope="staff"
                suggestedValues={frequentHistoryStaffIds}
                size="sm"
              />
            </div>
          </div>
        </div>

        {filteredSales.length === 0 ? (
          <div className="p-6 text-center text-xs sm:text-sm text-[var(--cm-text-muted)]">
            No sales records match your filters. Use the Manual Sales Entry form above to record your first sale.
          </div>
        ) : (
          <>
            {!isHistoryDesktop ? (
              /* Mobile Compact Expandable List (mounted only on mobile viewports) */
              <div className="divide-y divide-[var(--cm-border)]">
                {visibleHistorySales.map((sale) => {
                  const items = saleItemsBySaleId.get(sale.id) || [];
                  const isCancelled = sale.status === 'cancelled';
                  const sType = getEffectiveSaleType(sale.saleType);
                  const payInfo = resolveSaleDue(sale);
                  const linkedCustomer = sale.customerId ? customerMap.get(sale.customerId) : undefined;
                  const hasCollections = collectedPaymentSaleIds.has(sale.id);
                  return (
                    <CompactExpandableRow
                      key={sale.id}
                      dimmed={isCancelled}
                      title={
                        <span className="flex items-center gap-1.5 truncate">
                          <span className="font-mono-num">{sale.saleNumber}</span>
                          <span
                            className={`px-1.5 py-0.2 rounded text-[10px] font-semibold uppercase ${
                              sType === 'wholesale'
                                ? 'bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)]'
                                : 'bg-[var(--cm-bg-subtle)] text-[var(--cm-text-secondary)]'
                            }`}
                          >
                            {sType === 'wholesale' ? 'WS' : 'RT'}
                          </span>
                          <span className="truncate font-normal text-[var(--cm-text-secondary)]">
                            {items[0]?.productName || `${sale.itemCount} items`}
                            {items.length > 1 ? ` +${items.length - 1}` : ''}
                          </span>
                        </span>
                      }
                      subtitle={`${sale.saleDateTime || formatDateDDMMYYYY(sale.saleDate)} · ${sale.customerName || 'Walk-in'} · ${sale.paymentMethod}`}
                      rightPrimary={formatPKR(sale.totalAmount)}
                      rightSecondary={
                        isCancelled ? (
                          <span className="text-[var(--cm-danger)]">Cancelled</span>
                        ) : payInfo.due > 0 ? (
                          <span className="text-[var(--cm-warning)] font-semibold">
                            Due {formatPKR(payInfo.due)}
                          </span>
                        ) : (
                          <span className={sale.totalProfit >= 0 ? 'text-[var(--cm-success)]' : 'text-[var(--cm-danger)]'}>
                            +{formatPKR(sale.totalProfit)}
                          </span>
                        )
                      }
                      isExpanded={expandedHistoryId === sale.id}
                      onToggle={() => {
                        const willExpand = expandedHistoryId !== sale.id;
                        setExpandedHistoryId(willExpand ? sale.id : null);
                        if (willExpand) {
                          void ensureSaleItemsLoaded(sale);
                        }
                      }}
                      expandedContent={
                        <div className="space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-[var(--cm-text-secondary)]">
                            <span>
                              Recorded by: <strong>{formatSaleSellerLabel(sale)}</strong>
                              {' · '}
                              <span className="capitalize">{sType}</span>
                              {sale.customerName ? ` · Customer: ${sale.customerName}` : ''}
                            </span>
                            <span
                              className={
                                isCancelled
                                  ? 'text-[var(--cm-danger)] font-semibold'
                                  : payInfo.status === 'paid'
                                    ? 'text-[var(--cm-success)] font-semibold'
                                    : 'text-[var(--cm-warning)] font-semibold'
                              }
                            >
                              {isCancelled
                                ? 'Cancelled'
                                : payInfo.status === 'paid'
                                  ? 'Paid'
                                  : payInfo.status === 'partial'
                                    ? `Partial (Paid ${formatPKR(payInfo.paid)} · Due ${formatPKR(payInfo.due)})`
                                    : `Unpaid (Due ${formatPKR(payInfo.due)})`}
                            </span>
                          </div>
                          <div className="space-y-1 cm-surface border rounded-lg p-2">
                            {items.map((item) => (
                              <div
                                key={item.id}
                                className="flex items-center justify-between gap-2 text-xs"
                              >
                                <span className="truncate text-[var(--cm-text-primary)]">
                                  {item.productName}{' '}
                                  <span className="text-[var(--cm-text-muted)] font-mono-num">
                                    ×{formatSaleItemQty(item)}
                                  </span>
                                </span>
                                <span className="font-mono-num font-semibold text-[var(--cm-text-primary)] shrink-0">
                                  {formatPKR(item.lineTotal)}
                                </span>
                              </div>
                            ))}
                          </div>
                          {sale.customerWhatsapp && (
                            <p className="text-[11px] text-[var(--cm-text-secondary)]">
                              WhatsApp: <span className="font-mono-num font-medium">{sale.customerWhatsapp}</span>
                            </p>
                          )}
                          {sale.notes && (
                            <p className="text-[11px] text-[var(--cm-text-muted)]">Note: {sale.notes}</p>
                          )}
                          {!isCancelled && (
                            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                              {payInfo.due > 0 && linkedCustomer && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    collectRequestIdRef.current = null;
                                    setCollectModal({
                                      customer: linkedCustomer,
                                      preselectedSaleId: sale.id,
                                    });
                                    setCollectSaleId(sale.id);
                                    setCollectDate(todayIso);
                                    setCollectMethod('Cash');
                                    setCollectAmount(String(payInfo.due));
                                    setCollectNotes('');
                                    setCollectError(null);
                                  }}
                                  className="min-h-[36px] px-3 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                                >
                                  <Wallet className="w-3.5 h-3.5" />
                                  <span>Collect Payment</span>
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={hasCollections}
                                title={
                                  hasCollections
                                    ? 'Locked after customer payment collection'
                                    : 'Edit sale'
                                }
                                onClick={() => openEditModal(sale)}
                                className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] disabled:opacity-40 rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                <span>Edit</span>
                              </button>
                              <button
                                type="button"
                                disabled={cancellingSaleId === sale.id || hasCollections}
                                title={
                                  hasCollections
                                    ? 'Locked after customer payment collection'
                                    : 'Cancel sale'
                                }
                                onClick={() => void handleCancelSale(sale)}
                                className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-[var(--cm-danger)] bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-40"
                              >
                                <Ban className="w-3.5 h-3.5" />
                                <span>{cancellingSaleId === sale.id ? 'Cancelling...' : 'Cancel Sale'}</span>
                              </button>
                            </div>
                          )}
                        </div>
                      }
                    />
                  );
                })}
              </div>
            ) : (
              /* Desktop Dense Table (mounted only on desktop viewports) */
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                      <th className="py-2.5 px-3">Date & Time</th>
                      <th className="py-2.5 px-3">Sale #</th>
                      <th className="py-2.5 px-3">Type</th>
                      <th className="py-2.5 px-3">Customer</th>
                      <th className="py-2.5 px-3">Recorded By</th>
                      <th className="py-2.5 px-3">Products</th>
                      <th className="py-2.5 px-3">Payment</th>
                      <th className="py-2.5 px-3 text-right">Base Qty</th>
                      <th className="py-2.5 px-3 text-right">Total</th>
                      <th className="py-2.5 px-3 text-right">Profit</th>
                      <th className="py-2.5 px-3">Status</th>
                      <th className="py-2.5 px-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                    {visibleHistorySales.map((sale) => {
                      const items = saleItemsBySaleId.get(sale.id) || [];
                      const summaryText = items
                        .map((i) => `${i.productName} ×${formatSaleItemQty(i)}`)
                        .join(', ');
                      const isCancelled = sale.status === 'cancelled';
                      const sType = getEffectiveSaleType(sale.saleType);
                      const payInfo = resolveSaleDue(sale);
                      const linkedCustomer = sale.customerId
                        ? customerMap.get(sale.customerId)
                        : undefined;
                      const hasCollections = collectedPaymentSaleIds.has(sale.id);

                      return (
                        <tr key={sale.id} className={`hover:bg-[var(--cm-bg-hover)] ${isCancelled ? 'opacity-60' : ''}`}>
                          <td className="py-2 px-3 font-mono-num text-xs whitespace-nowrap text-[var(--cm-text-secondary)]">
                            {sale.saleDateTime || formatDateDDMMYYYY(sale.saleDate)}
                          </td>
                          <td className="py-2 px-3 font-mono-num text-xs font-medium text-[var(--cm-text-primary)] whitespace-nowrap">
                            {sale.saleNumber}
                          </td>
                          <td className="py-2 px-3 text-xs whitespace-nowrap">
                            <span
                              className={`px-2 py-0.5 rounded font-semibold capitalize ${
                                sType === 'wholesale'
                                  ? 'bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)]'
                                  : 'bg-[var(--cm-bg-subtle)] text-[var(--cm-text-secondary)]'
                              }`}
                            >
                              {sType}
                            </span>
                          </td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-text-secondary)] whitespace-nowrap">
                            <div>{sale.customerName || 'Walk-in'}</div>
                            {sale.customerWhatsapp && (
                              <div className="font-mono-num text-[11px] text-[var(--cm-text-muted)]">
                                {sale.customerWhatsapp}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-xs font-medium text-[var(--cm-text-secondary)] whitespace-nowrap">
                            {formatSaleSellerLabel(sale)}
                          </td>
                          <td className="py-2 px-3 text-[var(--cm-text-secondary)] max-w-xs truncate" title={summaryText}>
                            {summaryText || `${sale.itemCount} items`}
                          </td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-text-muted)] whitespace-nowrap">
                            <div>{sale.paymentMethod}</div>
                            {!isCancelled && payInfo.due > 0 && (
                              <div className="text-[11px] font-mono-num font-semibold text-[var(--cm-warning)]">
                                Due {formatPKR(payInfo.due)}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-primary)]">
                            {formatNumber(sale.totalQuantity)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-text-primary)] whitespace-nowrap">
                            {formatPKR(sale.totalAmount)}
                          </td>
                          <td
                            className={`py-2 px-3 text-right font-mono-num font-semibold whitespace-nowrap ${
                              sale.totalProfit >= 0 ? 'text-[var(--cm-success)]' : 'text-[var(--cm-danger)]'
                            }`}
                          >
                            {formatPKR(sale.totalProfit)}
                          </td>
                          <td className="py-2 px-3 text-xs font-semibold whitespace-nowrap">
                            {isCancelled ? (
                              <span className="text-[var(--cm-danger)]">Cancelled</span>
                            ) : payInfo.status === 'paid' ? (
                              <span className="text-[var(--cm-success)]">Paid</span>
                            ) : payInfo.status === 'partial' ? (
                              <span className="text-[var(--cm-warning)]">Partial</span>
                            ) : (
                              <span className="text-[var(--cm-danger)]">Unpaid</span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right whitespace-nowrap">
                            {!isCancelled && (
                              <div className="inline-flex items-center gap-1">
                                {payInfo.due > 0 && linkedCustomer && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      collectRequestIdRef.current = null;
                                      setCollectModal({
                                        customer: linkedCustomer,
                                        preselectedSaleId: sale.id,
                                      });
                                      setCollectSaleId(sale.id);
                                      setCollectDate(todayIso);
                                      setCollectMethod('Cash');
                                      setCollectAmount(String(payInfo.due));
                                      setCollectNotes('');
                                      setCollectError(null);
                                    }}
                                    className="px-2 py-1 text-[11px] font-semibold text-[var(--cm-accent-text)] bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] rounded cursor-pointer"
                                    title="Collect receivable payment"
                                  >
                                    Collect
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={hasCollections}
                                  onClick={() => openEditModal(sale)}
                                  className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-accent-text)] rounded cursor-pointer disabled:opacity-35"
                                  title={
                                    hasCollections
                                      ? 'Locked after customer payment collection'
                                      : 'Edit sale'
                                  }
                                >
                                  <Edit3 className="w-4 h-4" />
                                </button>
                                <button
                                  type="button"
                                  disabled={cancellingSaleId === sale.id || hasCollections}
                                  onClick={() => void handleCancelSale(sale)}
                                  className="inline-flex items-center gap-1 p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] rounded cursor-pointer disabled:opacity-35"
                                  title={
                                    hasCollections
                                      ? 'Locked after customer payment collection'
                                      : cancellingSaleId === sale.id
                                        ? 'Cancelling sale...'
                                        : 'Cancel sale and restore stock'
                                  }
                                >
                                  <Ban className="w-4 h-4" />
                                  {cancellingSaleId === sale.id && (
                                    <span className="text-xs font-medium text-[var(--cm-danger)]">Cancelling...</span>
                                  )}
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {(filteredSales.length > visibleHistorySales.length || hasOlderSales) && (
              <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[var(--cm-text-muted)] font-mono-num">
                  Showing {formatNumber(visibleHistorySales.length)} of {formatNumber(filteredSales.length)} sales
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {filteredSales.length > visibleHistorySales.length && (
                    <>
                      <button
                        type="button"
                        onClick={() => setHistoryRenderLimit((n) => n + SALES_HISTORY_PAGE_SIZE)}
                        className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                      >
                        Show {Math.min(SALES_HISTORY_PAGE_SIZE, filteredSales.length - visibleHistorySales.length)} more
                      </button>
                      <button
                        type="button"
                        onClick={() => setHistoryRenderLimit(filteredSales.length)}
                        className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                      >
                        Show all ({formatNumber(filteredSales.length)})
                      </button>
                    </>
                  )}
                  {hasOlderSales && (
                    <button
                      type="button"
                      disabled={loadingOlderSales}
                      onClick={() => void loadOlderSales()}
                      className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                    >
                      {loadingOlderSales ? 'Loading older sales…' : 'Load Older Sales'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </CompactSection>

      {/* Customers & Receivables */}
      {(() => {
        const custQuery = customerSearch.trim().toLowerCase();
        const filteredCustomers = custQuery
          ? customers.filter(
              (c) =>
                c.name.toLowerCase().includes(custQuery) ||
                (c.phone || '').toLowerCase().includes(custQuery) ||
                (c.address || '').toLowerCase().includes(custQuery)
            )
          : customers;
        const totalOutstanding = customers.reduce(
          (sum, c) => roundMoneyUp(sum + roundMoneyUp(Math.max(0, c.outstandingBalance || 0))),
          0
        );
        const creditAccountCount = customers.filter(
          (c) => roundMoneyUp(c.outstandingBalance || 0) > 0
        ).length;

        const openAddCustomer = () => {
          setCustomerModal({ open: true, editing: null });
          setCustNameInput('');
          setCustPhoneInput('');
          setCustAddressInput('');
          setCustCreditLimitInput('');
          setCustNotesInput('');
          setCustIsActiveInput(true);
          setCustModalError(null);
        };

        const openEditCustomer = (c: Customer) => {
          setCustomerModal({ open: true, editing: c });
          setCustNameInput(c.name);
          setCustPhoneInput(c.phone || '');
          setCustAddressInput(c.address || '');
          setCustCreditLimitInput(c.creditLimit && c.creditLimit > 0 ? String(c.creditLimit) : '');
          setCustNotesInput(c.notes || '');
          setCustIsActiveInput(c.isActive !== false);
          setCustModalError(null);
        };

        const handleSaveCustomerModal = async (e: React.FormEvent) => {
          e.preventDefault();
          if (!activeShopId || savingCustModal) return;
          setCustModalError(null);
          const rawLimit = custCreditLimitInput.trim() !== '' ? Number(custCreditLimitInput) : 0;
          if (!Number.isFinite(rawLimit) || rawLimit < 0) {
            setCustModalError('Credit limit cannot be negative.');
            return;
          }
          setSavingCustModal(true);
          try {
            const payload = {
              name: custNameInput,
              phone: custPhoneInput,
              address: custAddressInput,
              creditLimit: rawLimit > 0 ? rawLimit : 0,
              notes: custNotesInput,
              isActive: custIsActiveInput,
            };
            if (customerModal.editing) {
              await updateCustomer(activeShopId, customerModal.editing.id, payload, {
                existingCustomers: customers,
              });
              showToast({ title: 'Customer updated', message: custNameInput.trim(), tone: 'success' });
            } else {
              await createCustomer(activeShopId, payload, { existingCustomers: customers });
              showToast({ title: 'Customer added', message: custNameInput.trim(), tone: 'success' });
            }
            setCustomerModal({ open: false, editing: null });
          } catch (err) {
            setCustModalError(err instanceof Error ? err.message : 'Failed to save customer.');
          } finally {
            setSavingCustModal(false);
          }
        };

        const handleDeleteCust = async (c: Customer) => {
          if (!activeShopId || deletingCustId) return;
          const hasLinkedRecords =
            sales.some((s) => s.customerId === c.id) ||
            customerPayments.some((p) => p.customerId === c.id);
          setDeletingCustId(c.id);
          try {
            await deleteCustomer(
              activeShopId,
              c.id,
              hasLinkedRecords ? { hasLinkedRecords: true } : undefined
            );
            showToast({ title: 'Customer deleted', message: c.name, tone: 'info' });
          } catch (err) {
            showToast({
              title: 'Cannot delete customer',
              message: err instanceof Error ? err.message : 'Delete blocked.',
              tone: 'warning',
            });
          } finally {
            setDeletingCustId(null);
          }
        };

        const openCollectPaymentModal = (customer: Customer, preselectedSaleId?: string) => {
          collectRequestIdRef.current = null;
          setCollectModal({ customer, preselectedSaleId });
          setCollectSaleId(preselectedSaleId || '');
          setCollectDate(todayIso);
          setCollectMethod('Cash');
          const dueTarget = preselectedSaleId
            ? resolveSaleDue(sales.find((s) => s.id === preselectedSaleId) || ({} as Sale)).due
            : roundMoneyUp(Math.max(0, customer.outstandingBalance || 0));
          setCollectAmount(dueTarget > 0 ? String(dueTarget) : '');
          setCollectNotes('');
          setCollectError(null);
        };

        const handleSubmitCollectPayment = async (e: React.FormEvent) => {
          e.preventDefault();
          if (!activeShopId || !collectModal || collectLockRef.current) return;
          setCollectError(null);
          const reqId = collectRequestIdRef.current || createRequestToken('cpay');
          collectRequestIdRef.current = reqId;
          collectLockRef.current = true;
          setSavingCollect(true);
          try {
            await recordCustomerPayment(activeShopId, {
              customerId: collectModal.customer.id,
              paymentDate: collectDate,
              amount: Number(collectAmount),
              paymentMethod: collectMethod,
              saleId: collectSaleId || undefined,
              notes: collectNotes,
              clientRequestId: reqId,
              recordedBy: user?.email || user?.displayName || 'Owner',
            });
            collectRequestIdRef.current = null;
            showToast({
              title: 'Payment collected',
              message: `${collectModal.customer.name} · ${formatPKR(roundMoneyUp(Number(collectAmount) || 0))}`,
              tone: 'success',
            });
            setCollectModal(null);
          } catch (err) {
            setCollectError(err instanceof Error ? err.message : 'Failed to collect payment.');
          } finally {
            collectLockRef.current = false;
            setSavingCollect(false);
          }
        };

        return (
          <>
            <CompactSection
              title="Customers & Receivables"
              summary={`${formatNumber(customers.length)} customers · ${formatPKR(totalOutstanding)} due`}
              collapsible={true}
              defaultOpen={false}
              actions={
                <button
                  type="button"
                  onClick={openAddCustomer}
                  className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-md cursor-pointer"
                >
                  <Plus className="w-3.5 h-3.5" />
                  <span>Add Customer</span>
                </button>
              }
            >
              <div className="p-3 sm:p-4 border-b border-[var(--cm-border)] space-y-3">
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  <div className="p-2.5 cm-subtle border rounded-lg">
                    <div className="text-[11px] text-[var(--cm-text-muted)]">Total Receivables</div>
                    <div className="text-sm sm:text-base font-bold font-mono-num text-[var(--cm-warning)]">
                      {formatPKR(totalOutstanding)}
                    </div>
                  </div>
                  <div className="p-2.5 cm-subtle border rounded-lg">
                    <div className="text-[11px] text-[var(--cm-text-muted)]">Open Credit Accounts</div>
                    <div className="text-sm sm:text-base font-bold font-mono-num text-[var(--cm-text-primary)]">
                      {formatNumber(creditAccountCount)} / {formatNumber(customers.length)}
                    </div>
                  </div>
                  <div className="col-span-2 sm:col-span-1 p-2.5 cm-subtle border rounded-lg">
                    <div className="text-[11px] text-[var(--cm-text-muted)]">Collected Payments</div>
                    <div className="text-sm sm:text-base font-bold font-mono-num text-[var(--cm-success)]">
                      {formatNumber(customerPayments.length)} recorded
                    </div>
                  </div>
                </div>

                <div className="relative">
                  <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    placeholder="Search customers by name, phone, or address..."
                    value={customerSearch}
                    onChange={(e) => setCustomerSearch(e.target.value)}
                    className="w-full min-h-[38px] pl-9 pr-3 py-1.5 text-xs sm:text-sm border cm-input rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                  />
                </div>
              </div>

              {filteredCustomers.length === 0 ? (
                <div className="p-6 text-center text-xs sm:text-sm text-[var(--cm-text-muted)]">
                  No customers added yet. Add a wholesale or credit customer above or while saving a sale.
                </div>
              ) : (
                <div className="divide-y divide-[var(--cm-border)]">
                  {filteredCustomers.map((cust) => {
                    const outstanding = roundMoneyUp(Math.max(0, cust.outstandingBalance || 0));
                    const isExp = expandedCustomerId === cust.id;
                    return (
                      <CompactExpandableRow
                        key={cust.id}
                        dimmed={cust.isActive === false}
                        title={
                          <span className="flex items-center gap-1.5">
                            <span>{cust.name}</span>
                            {cust.isActive === false && (
                              <span className="px-1.5 py-0.2 rounded text-[10px] bg-[var(--cm-warning-soft)] text-[var(--cm-warning)]">
                                Inactive
                              </span>
                            )}
                          </span>
                        }
                        subtitle={[
                          cust.phone || 'No phone',
                          cust.creditLimit && cust.creditLimit > 0
                            ? `Limit ${formatPKR(roundMoneyUp(cust.creditLimit))}`
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                        rightPrimary={
                          <span className={outstanding > 0 ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-success)]'}>
                            {outstanding > 0 ? formatPKR(outstanding) : 'Settled'}
                          </span>
                        }
                        rightSecondary={`Billed ${formatPKR(roundMoneyUp(cust.totalBilled || 0))}`}
                        isExpanded={isExp}
                        onToggle={() => setExpandedCustomerId(isExp ? null : cust.id)}
                        expandedContent={
                          <div className="space-y-2 text-xs">
                            <div className="grid grid-cols-2 sm:grid-cols-3 gap-2 font-mono-num">
                              <div>
                                <span className="text-[var(--cm-text-muted)] font-sans">Billed:</span>{' '}
                                <strong>{formatPKR(roundMoneyUp(cust.totalBilled || 0))}</strong>
                              </div>
                              <div>
                                <span className="text-[var(--cm-text-muted)] font-sans">Paid:</span>{' '}
                                <strong className="text-[var(--cm-success)]">
                                  {formatPKR(roundMoneyUp(cust.totalPaid || 0))}
                                </strong>
                              </div>
                              <div>
                                <span className="text-[var(--cm-text-muted)] font-sans">Outstanding:</span>{' '}
                                <strong className="text-[var(--cm-warning)]">
                                  {formatPKR(outstanding)}
                                </strong>
                              </div>
                            </div>
                            {cust.address && (
                              <div className="text-[11px] text-[var(--cm-text-secondary)]">
                                Address: {cust.address}
                              </div>
                            )}
                            {cust.notes && (
                              <div className="text-[11px] text-[var(--cm-text-muted)]">
                                Note: {cust.notes}
                              </div>
                            )}
                            <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                              {outstanding > 0 && (
                                <button
                                  type="button"
                                  onClick={() => openCollectPaymentModal(cust)}
                                  className="min-h-[34px] px-3 py-1 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                                >
                                  <Wallet className="w-3.5 h-3.5" />
                                  <span>Collect Payment</span>
                                </button>
                              )}
                              <button
                                type="button"
                                onClick={() => openEditCustomer(cust)}
                                className="min-h-[34px] px-3 py-1 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                              >
                                <Edit3 className="w-3.5 h-3.5" />
                                <span>Edit</span>
                              </button>
                              <button
                                type="button"
                                disabled={deletingCustId === cust.id}
                                onClick={() => void handleDeleteCust(cust)}
                                className="min-h-[34px] px-3 py-1 text-xs font-medium text-[var(--cm-danger)] bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg inline-flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                              >
                                <Trash2 className="w-3.5 h-3.5" />
                                <span>{deletingCustId === cust.id ? '...' : 'Delete'}</span>
                              </button>
                            </div>
                          </div>
                        }
                      />
                    );
                  })}
                </div>
              )}

              {customerPayments.length > 0 && (
                <div className="border-t border-[var(--cm-border)] p-3 sm:p-4 space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-[var(--cm-text-secondary)]">
                      Recent Receivable Collections ({formatNumber(customerPayments.length)})
                    </h3>
                    {hasOlderCustomerPayments && (
                      <button
                        type="button"
                        disabled={loadingOlderCustomerPayments}
                        onClick={() => void loadOlderCustomerPayments()}
                        className="text-xs font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer disabled:opacity-50"
                      >
                        {loadingOlderCustomerPayments ? 'Loading...' : 'Load Older Payments'}
                      </button>
                    )}
                  </div>
                  <div className="divide-y divide-[var(--cm-border)] cm-subtle border rounded-lg">
                    {customerPayments.slice(0, 20).map((cp) => (
                      <div
                        key={cp.id}
                        className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                      >
                        <div>
                          <span className="font-mono-num font-semibold text-[var(--cm-text-primary)]">
                            {cp.paymentNumber}
                          </span>
                          {' · '}
                          <span className="font-medium text-[var(--cm-text-primary)]">
                            {cp.customerName}
                          </span>
                          <span className="text-[var(--cm-text-muted)]">
                            {' · '}
                            {formatDateDDMMYYYY(cp.paymentDate)} · {cp.paymentMethod}
                            {Array.isArray(cp.allocations) && cp.allocations.length > 0
                              ? ` · ${cp.allocations.map((a) => a.saleNumber).join(', ')}`
                              : ''}
                          </span>
                        </div>
                        <div className="font-mono-num font-bold text-[var(--cm-success)]">
                          +{formatPKR(roundMoneyUp(cp.amount))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </CompactSection>

            {/* Customer Create / Edit Modal */}
            {customerModal.open && (
              <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-end sm:items-center justify-center p-0 sm:p-4">
                <div className="cm-surface border rounded-t-2xl sm:rounded-xl w-full max-w-md p-4 sm:p-5 space-y-3">
                  <div className="flex items-center justify-between border-b border-[var(--cm-border)] pb-2.5">
                    <h3 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
                      {customerModal.editing ? 'Edit Customer' : 'Add Customer'}
                    </h3>
                    <button
                      type="button"
                      onClick={() => setCustomerModal({ open: false, editing: null })}
                      className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
                    >
                      <X className="w-5 h-5" />
                    </button>
                  </div>
                  {custModalError && (
                    <div className="p-2.5 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs text-[var(--cm-danger)]">
                      {custModalError}
                    </div>
                  )}
                  <form onSubmit={handleSaveCustomerModal} className="space-y-3">
                    <div>
                      <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                        Customer Name *
                      </label>
                      <input
                        type="text"
                        required
                        maxLength={150}
                        value={custNameInput}
                        onChange={(e) => setCustNameInput(e.target.value)}
                        className="cm-input w-full px-3 py-2 text-sm border rounded-lg"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2.5">
                      <div>
                        <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                          Phone / WhatsApp
                        </label>
                        <input
                          type="tel"
                          maxLength={40}
                          value={custPhoneInput}
                          onChange={(e) => setCustPhoneInput(e.target.value)}
                          className="cm-input w-full px-3 py-2 text-sm border rounded-lg font-mono-num"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                          Credit Limit (Opt.)
                        </label>
                        <input
                          type="number"
                          min={0}
                          step="1"
                          placeholder="No limit"
                          value={custCreditLimitInput}
                          onChange={(e) => setCustCreditLimitInput(e.target.value)}
                          className="cm-input w-full px-3 py-2 text-sm border rounded-lg font-mono-num"
                        />
                      </div>
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                        Address
                      </label>
                      <input
                        type="text"
                        maxLength={300}
                        value={custAddressInput}
                        onChange={(e) => setCustAddressInput(e.target.value)}
                        className="cm-input w-full px-3 py-2 text-sm border rounded-lg"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                        Notes
                      </label>
                      <input
                        type="text"
                        maxLength={500}
                        value={custNotesInput}
                        onChange={(e) => setCustNotesInput(e.target.value)}
                        className="cm-input w-full px-3 py-2 text-sm border rounded-lg"
                      />
                    </div>
                    {customerModal.editing && (
                      <label className="inline-flex items-center gap-2 text-xs text-[var(--cm-text-secondary)] cursor-pointer">
                        <input
                          type="checkbox"
                          checked={custIsActiveInput}
                          onChange={(e) => setCustIsActiveInput(e.target.checked)}
                          className="accent-[var(--cm-accent)]"
                        />
                        <span>Active Customer Account</span>
                      </label>
                    )}
                    <div className="flex justify-end gap-2 pt-2 border-t border-[var(--cm-border)]">
                      <button
                        type="button"
                        onClick={() => setCustomerModal({ open: false, editing: null })}
                        className="px-4 py-2 text-xs font-medium text-[var(--cm-text-secondary)] border border-[var(--cm-border)] rounded-lg cursor-pointer"
                      >
                        Cancel
                      </button>
                      <button
                        type="submit"
                        disabled={savingCustModal}
                        className="px-4 py-2 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                      >
                        {savingCustModal ? 'Saving...' : 'Save Customer'}
                      </button>
                    </div>
                  </form>
                </div>
              </div>
            )}

            {/* Collect Receivable Payment Modal */}
            {collectModal && (() => {
              const customerOpenSales = sales.filter(
                (s) =>
                  s.status !== 'cancelled' &&
                  s.customerId === collectModal.customer.id &&
                  resolveSaleDue(s).due > 0
              );
              const maxAllowed = collectSaleId
                ? resolveSaleDue(
                    customerOpenSales.find((s) => s.id === collectSaleId) || ({} as Sale)
                  ).due || roundMoneyUp(Math.max(0, collectModal.customer.outstandingBalance || 0))
                : roundMoneyUp(Math.max(0, collectModal.customer.outstandingBalance || 0));

              return (
                <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-end sm:items-center justify-center p-0 sm:p-4">
                  <div className="cm-surface border rounded-t-2xl sm:rounded-xl w-full max-w-md p-4 sm:p-5 space-y-3">
                    <div className="flex items-center justify-between border-b border-[var(--cm-border)] pb-2.5">
                      <div>
                        <h3 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
                          Collect Payment · {collectModal.customer.name}
                        </h3>
                        <p className="text-[11px] font-mono-num text-[var(--cm-text-muted)]">
                          Outstanding: {formatPKR(roundMoneyUp(Math.max(0, collectModal.customer.outstandingBalance || 0)))}
                        </p>
                      </div>
                      <button
                        type="button"
                        onClick={() => setCollectModal(null)}
                        className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
                      >
                        <X className="w-5 h-5" />
                      </button>
                    </div>

                    {collectError && (
                      <div className="p-2.5 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs text-[var(--cm-danger)]">
                        {collectError}
                      </div>
                    )}

                    <form onSubmit={handleSubmitCollectPayment} className="space-y-3">
                      <div>
                        <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                          Allocation Target
                        </label>
                        <select
                          value={collectSaleId}
                          onChange={(e) => {
                            collectRequestIdRef.current = null;
                            const nextId = e.target.value;
                            setCollectSaleId(nextId);
                            if (nextId) {
                              const found = customerOpenSales.find((s) => s.id === nextId);
                              if (found) setCollectAmount(String(resolveSaleDue(found).due));
                            } else {
                              setCollectAmount(
                                String(roundMoneyUp(Math.max(0, collectModal.customer.outstandingBalance || 0)))
                              );
                            }
                          }}
                          className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg"
                        >
                          <option value="">Oldest Open Invoices First (FIFO)</option>
                          {customerOpenSales.map((s) => (
                            <option key={s.id} value={s.id}>
                              {s.saleNumber} ({formatDateDDMMYYYY(s.saleDate)}) — Due {formatPKR(resolveSaleDue(s).due)}
                            </option>
                          ))}
                        </select>
                      </div>

                      <div className="grid grid-cols-2 gap-2.5">
                        <div>
                          <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                            Payment Date
                          </label>
                          <input
                            type="date"
                            required
                            value={collectDate}
                            onChange={(e) => setCollectDate(e.target.value)}
                            className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg font-mono-num"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                            Method
                          </label>
                          <select
                            value={collectMethod}
                            onChange={(e) => setCollectMethod(e.target.value as PaymentMethod)}
                            className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg"
                          >
                            <option value="Cash">Cash</option>
                            <option value="Online">Online</option>
                          </select>
                        </div>
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                          Amount Received (PKR · Max {formatPKR(maxAllowed)})
                        </label>
                        <input
                          type="number"
                          required
                          min={1}
                          max={maxAllowed > 0 ? maxAllowed : undefined}
                          step="1"
                          value={collectAmount}
                          onChange={(e) => {
                            collectRequestIdRef.current = null;
                            setCollectAmount(e.target.value);
                          }}
                          className="cm-input w-full px-3 py-2 text-sm border rounded-lg font-mono-num"
                        />
                      </div>

                      <div>
                        <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                          Notes (Optional)
                        </label>
                        <input
                          type="text"
                          maxLength={500}
                          placeholder="Receipt or transfer ref"
                          value={collectNotes}
                          onChange={(e) => setCollectNotes(e.target.value)}
                          className="cm-input w-full px-3 py-2 text-sm border rounded-lg"
                        />
                      </div>

                      <div className="flex justify-end gap-2 pt-2 border-t border-[var(--cm-border)]">
                        <button
                          type="button"
                          onClick={() => setCollectModal(null)}
                          className="px-4 py-2 text-xs font-medium text-[var(--cm-text-secondary)] border border-[var(--cm-border)] rounded-lg cursor-pointer"
                        >
                          Cancel
                        </button>
                        <button
                          type="submit"
                          disabled={savingCollect}
                          className="px-4 py-2 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                        >
                          {savingCollect ? 'Recording...' : 'Record Payment'}
                        </button>
                      </div>
                    </form>
                  </div>
                </div>
              );
            })()}
          </>
        );
      })()}

      {/* Edit Sale Modal */}
      {editingSale && (
        <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-end sm:items-center justify-center p-0 sm:p-4">
          <div className="cm-surface border rounded-t-2xl sm:rounded-xl w-full max-w-3xl max-h-[92vh] flex flex-col">
            <div className="px-4 py-3 sm:px-5 border-b border-[var(--cm-border)] flex items-center justify-between shrink-0">
              <div>
                <h3 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
                  Edit Sale {editingSale.saleNumber}
                </h3>
                <p className="text-[11px] text-[var(--cm-text-muted)]">
                  Recorded by: <strong className="text-[var(--cm-text-secondary)]">{formatSaleSellerLabel(editingSale)}</strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setEditingSale(null)}
                className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="flex flex-col min-h-0 flex-1">
              <div className="p-4 sm:p-5 space-y-3.5 overflow-y-auto flex-1">
                {editError && (
                  <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
                    {editError}
                  </div>
                )}

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                      Sale Type
                    </label>
                    <div className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[40px]">
                      {(['retail', 'wholesale'] as SaleType[]).map((mode) => (
                        <button
                          key={mode}
                          type="button"
                          onClick={() => {
                            setEditSaleType(mode);
                            setEditRows((prev) =>
                              prev.map((r) => {
                                const prod = productMap.get(r.productId);
                                if (!prod) return r;
                                const meta = getSaleUnitRuleMeta(
                                  prod,
                                  r.unitName || getEffectiveBaseUnit(prod),
                                  mode
                                );
                                return { ...r, salePricePerUnit: String(meta.unitPrice) };
                              })
                            );
                          }}
                          className={`text-xs font-semibold rounded-md capitalize cursor-pointer ${
                            editSaleType === mode
                              ? 'bg-[var(--cm-bg-surface)] text-[var(--cm-accent-text)] border border-[var(--cm-border)]'
                              : 'text-[var(--cm-text-secondary)]'
                          }`}
                        >
                          {mode}
                        </button>
                      ))}
                    </div>
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                      Sale Date
                    </label>
                    <input
                      type="date"
                      required
                      value={editDate}
                      onChange={(e) => setEditDate(e.target.value)}
                      className="w-full min-h-[40px] px-2.5 py-1.5 text-xs sm:text-sm border cm-input rounded-lg font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                      Payment Method
                    </label>
                    <select
                      value={editPayment}
                      onChange={(e) => setEditPayment(e.target.value as PaymentMethod)}
                      className="w-full min-h-[40px] px-2.5 py-1.5 text-xs sm:text-sm border cm-input rounded-lg"
                    >
                      <option value="Cash">Cash</option>
                      <option value="Online">Online</option>
                    </select>
                  </div>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                      Customer Account
                    </label>
                    <SearchableSelect
                      ariaLabel="Edit sale customer"
                      options={customerSelectOptions}
                      value={editCustomerId}
                      onChange={(val) => {
                        setEditError(null);
                        setEditCustomerId(val);
                        const picked = customerMap.get(val);
                        if (picked && !editWhatsapp.trim() && picked.phone) {
                          setEditWhatsapp(picked.phone);
                        }
                      }}
                      emptyOptionLabel="Walk-in Customer"
                      placeholder="Walk-in Customer"
                      searchPlaceholder="Search customer..."
                      size="sm"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                      Payment Status
                    </label>
                    <select
                      value={editPaymentMode}
                      onChange={(e) => setEditPaymentMode(e.target.value as SalePaymentStatus)}
                      className="w-full min-h-[38px] px-2.5 py-1.5 text-xs sm:text-sm border cm-input rounded-lg"
                    >
                      <option value="paid">Paid</option>
                      <option value="partial">Partial</option>
                      <option value="unpaid">Unpaid</option>
                    </select>
                  </div>
                  {editPaymentMode === 'partial' && (
                    <div>
                      <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                        Amount Paid (PKR)
                      </label>
                      <input
                        type="number"
                        min={0}
                        step="1"
                        value={editAmountPaid}
                        onChange={(e) => setEditAmountPaid(e.target.value)}
                        className="w-full min-h-[38px] px-2.5 py-1.5 text-sm border cm-input rounded-lg font-mono-num"
                      />
                    </div>
                  )}
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label htmlFor="edit-sale-whatsapp" className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                      Customer WhatsApp {editDraftBalanceDue > 0 && !editSelectedCustomer?.phone ? '*' : '(Optional)'}
                    </label>
                    <input
                      id="edit-sale-whatsapp"
                      type="tel"
                      inputMode="tel"
                      autoComplete="tel"
                      maxLength={32}
                      placeholder="+92 3XX XXXXXXX"
                      value={editWhatsapp}
                      onChange={(e) => {
                        setEditError(null);
                        setEditWhatsapp(e.target.value);
                      }}
                      className="w-full min-h-[40px] px-3 py-1.5 text-sm border cm-input rounded-lg font-mono-num"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">Notes</label>
                    <input
                      type="text"
                      value={editNotes}
                      onChange={(e) => setEditNotes(e.target.value)}
                      className="w-full min-h-[40px] px-3 py-1.5 text-sm border cm-input rounded-lg"
                    />
                  </div>
                </div>

                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[var(--cm-text-secondary)]">Line Items</span>
                    <button
                      type="button"
                      onClick={() =>
                        setEditRows((prev) => [
                          ...prev,
                          {
                            key: `edit-${Date.now()}`,
                            productId: '',
                            unitName: '',
                            conversionFactor: 1,
                            quantity: '1',
                            salePricePerUnit: '0',
                          },
                        ])
                      }
                      className="text-xs font-semibold text-[var(--cm-accent-text)] cursor-pointer"
                    >
                      + Add Product
                    </button>
                  </div>
                  {editRows.map((row) => {
                    const rowProd = productMap.get(row.productId);
                    const allowedUnits = rowProd ? getAllowedSaleUnits(rowProd) : [];
                    return (
                      <div
                        key={row.key}
                        className="grid grid-cols-12 gap-2 items-center p-2 bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] rounded-lg"
                      >
                        <div className={allowedUnits.length > 1 ? 'col-span-12 sm:col-span-4' : 'col-span-12 sm:col-span-6'}>
                          <SearchableProductSelector
                            mode="inline"
                            items={searchableItems}
                            selectedProductId={row.productId}
                            selectedFallbackLabel={
                              rowProd
                                ? rowProd.isActive === false
                                  ? `${rowProd.name} (Inactive)`
                                  : rowProd.name
                                : undefined
                            }
                            allowOutOfStock={allowStockOverride}
                            onSelect={(item) => {
                              const picked = productMap.get(item.id);
                              const source = picked || item;
                              const def = getDefaultSaleUnit(source);
                              const meta = getSaleUnitRuleMeta(source, def.unitName, editSaleType);
                              setEditRows((prev) =>
                                prev.map((r) =>
                                  r.key === row.key
                                    ? {
                                        ...r,
                                        productId: item.id,
                                        unitName: meta.unitName,
                                        conversionFactor: meta.conversionQty || 1,
                                        salePricePerUnit: String(roundMoneyUp(meta.unitPrice)),
                                      }
                                    : r
                                )
                              );
                            }}
                            onRefreshCatalog={handleRefreshCatalog}
                          />
                        </div>
                        {allowedUnits.length > 1 && (
                          <div className="col-span-12 sm:col-span-2">
                            <select
                              aria-label="Edit line unit"
                              value={row.unitName}
                              onChange={(e) => handleChangeRowUnit('edit', row.key, e.target.value)}
                              className="w-full min-h-[40px] px-2 text-xs border cm-input rounded-lg"
                            >
                              {allowedUnits.map((u) => (
                                <option key={u.unitName} value={u.unitName}>
                                  {u.unitName}
                                  {u.conversionQty > 1 ? ` (${u.conversionQty})` : ''}
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                        <div className="col-span-5 sm:col-span-2">
                          <button
                            type="button"
                            onClick={() => setKeypadTarget({ scope: 'edit', rowKey: row.key })}
                            aria-label="Open numeric keypad for edit quantity"
                            className="w-full min-h-[40px] px-2.5 py-1.5 text-sm border cm-input hover:border-[var(--cm-accent)] rounded-lg font-mono-num tabular-nums flex items-center justify-between gap-1 cursor-pointer"
                          >
                            <span>{row.quantity || '1'}</span>
                            <Grid3X3 className="w-3.5 h-3.5 text-[var(--cm-text-muted)] shrink-0" />
                          </button>
                        </div>
                        <div className="col-span-5 sm:col-span-3">
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            value={row.salePricePerUnit}
                            onChange={(e) =>
                              setEditRows((prev) =>
                                prev.map((r) =>
                                  r.key === row.key ? { ...r, salePricePerUnit: e.target.value } : r
                                )
                              )
                            }
                            onBlur={(e) => {
                              const raw = e.target.value.trim();
                              if (!raw) return;
                              const num = Number(raw);
                              if (!Number.isFinite(num) || num < 0) return;
                              setEditRows((prev) =>
                                prev.map((r) =>
                                  r.key === row.key
                                    ? { ...r, salePricePerUnit: String(roundMoneyUp(num)) }
                                    : r
                                )
                              );
                            }}
                            className="w-full min-h-[40px] px-2.5 py-1.5 text-sm cm-input border rounded-lg font-mono-num"
                          />
                        </div>
                        <div className="col-span-2 sm:col-span-1 text-right">
                          <button
                            type="button"
                            disabled={editRows.length === 1}
                            onClick={() => setEditRows((prev) => prev.filter((r) => r.key !== row.key))}
                            className="p-2 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] disabled:opacity-40 cursor-pointer"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              <div className="px-4 py-3 sm:px-5 border-t border-[var(--cm-border)] cm-surface flex justify-end gap-2 shrink-0 rounded-b-xl">
                <button
                  type="button"
                  onClick={() => setEditingSale(null)}
                  className="min-h-[42px] px-4 py-2 text-sm font-medium text-[var(--cm-text-secondary)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={savingEdit}
                  className="min-h-[42px] px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  {savingEdit ? 'Updating...' : 'Update Sale'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Custom Numeric Keypad Overlay for Quantity Entry */}
      {(() => {
        if (!keypadTarget) return null;
        const targetList = keypadTarget.scope === 'create' ? rows : editRows;
        const targetRow = targetList.find((r) => r.key === keypadTarget.rowKey);
        if (!targetRow) return null;
        const prod = productMap.get(targetRow.productId);
        const baseUnit = prod ? getEffectiveBaseUnit(prod) : 'Unit';
        const selectedUnit = targetRow.unitName || baseUnit;
        const conv = roundStockQty(targetRow.conversionFactor || 1) || 1;
        const otherBaseUsed = prod
          ? getProductUsedBaseExcludingRow(targetList, prod.id, targetRow.key)
          : 0;
        const existingSavedBase =
          keypadTarget.scope === 'edit' && editingSale && prod
            ? (saleItemsBySaleId.get(editingSale.id) || [])
                .filter((i) => i.productId === prod.id)
                .reduce(
                  (sum, i) =>
                    roundStockQty(sum + (i.baseQuantity ?? i.quantity * (i.conversionFactor || 1))),
                  0
                )
            : 0;
        const maxAvailableBase = prod
          ? Math.max(0, roundStockQty(prod.currentStock + existingSavedBase - otherBaseUsed))
          : undefined;

        return (
          <NumericKeypadOverlay
            open={true}
            productName={prod?.name || 'Quantity'}
            unit={selectedUnit}
            baseUnit={baseUnit}
            conversionFactor={conv}
            availableStock={maxAvailableBase}
            unitPrice={Number(targetRow.salePricePerUnit) || 0}
            initialQuantity={Math.max(0.01, Number(targetRow.quantity) || 1)}
            allowStockOverride={allowStockOverride}
            onConfirm={(nextQty) => {
              if (keypadTarget.scope === 'create') {
                updateRowField(keypadTarget.rowKey, 'quantity', String(nextQty));
              } else {
                setEditRows((prev) =>
                  prev.map((r) =>
                    r.key === keypadTarget.rowKey ? { ...r, quantity: String(nextQty) } : r
                  )
                );
              }
              setKeypadTarget(null);
            }}
            onClose={() => setKeypadTarget(null)}
          />
        );
      })()}
    </div>
  );
}
