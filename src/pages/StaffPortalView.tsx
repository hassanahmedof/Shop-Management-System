import type { QueryDocumentSnapshot } from 'firebase/firestore';
import { CheckCircle2, ChevronDown, ChevronRight, Filter, RefreshCw, Search, ShoppingBag } from 'lucide-react';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from 'recharts';
import { CompactSaleItemsList, type CompactSaleRowItem } from '../components/CompactSaleItemsList';
import { CompactExpandableRow } from '../components/CompactSection';
import { NumericKeypadOverlay } from '../components/NumericKeypadOverlay';
import { ProductRelatedSuggestions } from '../components/ProductRelatedSuggestions';
import { SearchableProductSelector } from '../components/SearchableProductSelector';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { SalesUpsellAssistant } from '../components/SalesUpsellAssistant';
import { useAuth } from '../contexts/AuthContext';
import { useOfflineSync } from '../contexts/OfflineSyncContext';
import { useToast } from '../contexts/ToastContext';
import { useSalesAssistant } from '../hooks/useSalesAssistant';
import {
  fetchStaffCompletedSalesSummary,
  fetchStaffSalesPage,
} from '../services/historyPaginationService';
import { isNetworkOrOfflineError, type DisplayStaffSale } from '../services/offlineSyncService';
import {
  haveSameStaffCatalogSearchMetadata,
  queryProductsFromDatabase,
  reconcileSearchableStaffCatalog,
  type SearchableProductItem,
  type SearchableStaffReconcileState,
} from '../services/productSearchService';
import { createStaffSale } from '../services/staffService';
import type { PaymentMethod, SaleType, StaffCatalogItem, StaffPortalSection, StaffSale } from '../types/shop';
import { WebsiteOrdersView } from './WebsiteOrdersPage';
import {
  addDaysToIso,
  formatDateDDMMYYYY,
  formatMonthLabel,
  formatNumber,
  formatPKR,
  getKarachiDateIso,
  getMonthKey,
  roundMoney,
  roundMoneyUp,
  validateOptionalCustomerWhatsapp,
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
import { getSafeUserErrorMessage } from '../utils/userErrorMessage';

interface StaffPortalViewProps {
  activeSection: StaffPortalSection;
  onNavigate: (section: StaffPortalSection) => void;
}

interface StaffSaleRow {
  key: string;
  productId: string;
  unitName: string;
  conversionFactor: number;
  quantity: string;
}

function resolveUnitSalePrice(
  catalogItem: StaffCatalogItem,
  unitName: string,
  saleType: SaleType = 'retail'
): number {
  return roundMoneyUp(getSaleUnitRuleMeta(catalogItem, unitName, saleType).unitPrice);
}

export function StaffPortalView({ activeSection, onNavigate }: StaffPortalViewProps) {
  const { user, shopId, staffProfile } = useAuth();
  const {
    isOnline,
    pendingSales,
    pendingCount,
    isSyncing,
    effectiveCatalog,
    mergedStaffSales,
    staffSalesHasMore,
    staffSalesLastDoc,
    queueOfflineSale,
    syncNow,
    retryQueuedSale,
    discardQueuedSale,
  } = useOfflineSync();
  const { showToast } = useToast();

  const todayIso = getKarachiDateIso();
  const currentMonth = getMonthKey(todayIso);

  // New Sale Form State
  const [saleDate, setSaleDate] = useState(todayIso);
  const [saleType, setSaleType] = useState<SaleType>('retail');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('Cash');
  const [customerWhatsapp, setCustomerWhatsapp] = useState('');
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<StaffSaleRow[]>([]);
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [lastHighlightedKey, setLastHighlightedKey] = useState<string | null>(null);
  const [quickAddFeedback, setQuickAddFeedback] = useState<string | null>(null);
  const quickFeedbackTimerRef = useRef<number | null>(null);
  const highlightTimerRef = useRef<number | null>(null);
  const submitLockRef = useRef(false);
  const staffSaleRequestIdRef = useRef<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [saleError, setSaleError] = useState<string | null>(null);
  const [saleSuccess, setSaleSuccess] = useState<string | null>(null);
  const [keypadRowKey, setKeypadRowKey] = useState<string | null>(null);
  const [dbFallbackCatalog, setDbFallbackCatalog] = useState<SearchableProductItem[] | null>(null);

  // Own Sales Filters & On-Demand Historical Pagination
  const [searchTerm, setSearchTerm] = useState('');
  const [filterFrom, setFilterFrom] = useState('');
  const [filterTo, setFilterTo] = useState('');
  const [filterPayment, setFilterPayment] = useState<'' | PaymentMethod>('');
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [expandedSaleId, setExpandedSaleId] = useState<string | null>(null);
  const [olderStaffSales, setOlderStaffSales] = useState<StaffSale[]>([]);
  const [olderSalesCursor, setOlderSalesCursor] = useState<QueryDocumentSnapshot | null>(null);
  const [olderSalesHasMore, setOlderSalesHasMore] = useState<boolean | null>(null);
  const [loadingOlderSales, setLoadingOlderSales] = useState(false);
  const [salesRenderLimit, setSalesRenderLimit] = useState(50);

  useEffect(() => {
    setSalesRenderLimit(50);
  }, [searchTerm, filterFrom, filterTo, filterPayment]);
  const [remoteCompletedSummary, setRemoteCompletedSummary] = useState<{
    totalCount: number | null;
    totalAmount: number | null;
  }>({ totalCount: null, totalAmount: null });
  const prevRemoteSalesFingerprintRef = useRef<string | null>(null);
  const summaryRequestSeqRef = useRef(0);
  const isMountedRef = useRef(true);

  useEffect(() => {
    isMountedRef.current = true;
    return () => {
      isMountedRef.current = false;
      summaryRequestSeqRef.current += 1;
    };
  }, []);

  const refreshRemoteCompletedSummary = useCallback(() => {
    if (!shopId || !user?.uid) return;
    const requestId = ++summaryRequestSeqRef.current;
    void fetchStaffCompletedSalesSummary(shopId, user.uid)
      .then((summary) => {
        if (!isMountedRef.current || summaryRequestSeqRef.current !== requestId) return;
        setRemoteCompletedSummary((prev) => {
          if (
            summary.totalCount === null &&
            summary.totalAmount === null &&
            prev.totalCount !== null
          ) {
            return prev;
          }
          return summary;
        });
      })
      .catch(() => {
        // Keep last known summary if a transient aggregation request fails
      });
  }, [shopId, user?.uid]);

  useEffect(() => {
    summaryRequestSeqRef.current += 1;
    setOlderStaffSales([]);
    setOlderSalesCursor(null);
    setOlderSalesHasMore(null);
    prevRemoteSalesFingerprintRef.current = null;
    setRemoteCompletedSummary({ totalCount: null, totalAmount: null });
    if (!shopId || !user?.uid) return;
    refreshRemoteCompletedSummary();
  }, [shopId, user?.uid, refreshRemoteCompletedSummary]);

  const remoteSalesFingerprint = useMemo(
    () =>
      mergedStaffSales
        .filter((s) => !s.isOfflinePending)
        .map((s) => `${s.id}:${s.status}:${s.totalAmount}`)
        .join('|'),
    [mergedStaffSales]
  );

  useEffect(() => {
    if (!remoteSalesFingerprint) return;
    if (prevRemoteSalesFingerprintRef.current === null) {
      prevRemoteSalesFingerprintRef.current = remoteSalesFingerprint;
      return;
    }
    if (prevRemoteSalesFingerprintRef.current !== remoteSalesFingerprint) {
      prevRemoteSalesFingerprintRef.current = remoteSalesFingerprint;
      if (staffSalesHasMore) {
        refreshRemoteCompletedSummary();
      }
    }
  }, [remoteSalesFingerprint, staffSalesHasMore, refreshRemoteCompletedSummary]);

  // Stock Search
  const [stockSearch, setStockSearch] = useState('');
  const [expandedStockId, setExpandedStockId] = useState<string | null>(null);
  const [catalogRenderLimit, setCatalogRenderLimit] = useState(50);

  useEffect(() => {
    setCatalogRenderLimit(50);
  }, [stockSearch]);

  const catalogMap = useMemo(
    () => new Map(effectiveCatalog.map((c) => [c.productId, c])),
    [effectiveCatalog]
  );
  const prevAllowedUnitsRef = useRef<
    Map<string, { entry: StaffCatalogItem; units: ReturnType<typeof getAllowedSaleUnits> }>
  >(new Map());
  const prevAllowedUnitsMapRef = useRef<Map<string, ReturnType<typeof getAllowedSaleUnits>> | null>(
    null
  );
  const allowedUnitsByProductId = useMemo(() => {
    const prevMap = prevAllowedUnitsRef.current;
    const prevUnitsMap = prevAllowedUnitsMapRef.current;
    const map = new Map<string, ReturnType<typeof getAllowedSaleUnits>>();
    let anyChanged = !prevUnitsMap || prevUnitsMap.size !== effectiveCatalog.length;
    for (const c of effectiveCatalog) {
      const cached = prevMap.get(c.productId);
      if (cached && haveSameStaffCatalogSearchMetadata(cached.entry, c)) {
        map.set(c.productId, cached.units);
      } else {
        map.set(c.productId, getAllowedSaleUnits(c));
        anyChanged = true;
      }
    }
    if (!anyChanged && prevUnitsMap) {
      return prevUnitsMap;
    }
    return map;
  }, [effectiveCatalog]);

  useEffect(() => {
    prevAllowedUnitsMapRef.current = allowedUnitsByProductId;
    const next = new Map<
      string,
      { entry: StaffCatalogItem; units: ReturnType<typeof getAllowedSaleUnits> }
    >();
    for (const c of effectiveCatalog) {
      const units = allowedUnitsByProductId.get(c.productId);
      if (units) next.set(c.productId, { entry: c, units });
    }
    prevAllowedUnitsRef.current = next;
  }, [effectiveCatalog, allowedUnitsByProductId]);

  const activeCatalog = useMemo(
    () => effectiveCatalog.filter((c) => c.isActive !== false),
    [effectiveCatalog]
  );

  const prevSearchableStaffRef = useRef<SearchableStaffReconcileState | null>(null);
  const searchableStaffState = useMemo(
    () =>
      reconcileSearchableStaffCatalog(activeCatalog, prevSearchableStaffRef.current, {
        includeInactive: false,
      }),
    [activeCatalog]
  );

  useEffect(() => {
    prevSearchableStaffRef.current = searchableStaffState;
  }, [searchableStaffState]);

  const searchableStaffItems = useMemo(() => {
    if (activeCatalog.length > 0) {
      return searchableStaffState.items;
    }
    return (dbFallbackCatalog || []).filter((i) => i.isActive !== false);
  }, [activeCatalog.length, searchableStaffState.items, dbFallbackCatalog]);

  const {
    suggestion: upsellSuggestion,
    dismissSuggestion,
    onSuggestionAccepted,
    onProductAdded: notifyAssistantProductAdded,
    onCartCleared: notifyAssistantCartCleared,
    onSaleSaved: notifyAssistantSaleSaved,
  } = useSalesAssistant({
    cart: rows,
    catalog: searchableStaffItems,
  });

  const handleRefreshStaffCatalog = async () => {
    if (!shopId || !user || !isOnline) return;
    try {
      const fetched = await queryProductsFromDatabase({
        shopId,
        role: 'sales_staff',
        authUid: user.uid,
        maxDocs: 1000,
      });
      setDbFallbackCatalog(fetched);
    } catch {
      // Keep cached catalog on transient offline error
    }
  };

  const allOwnDisplaySales = useMemo<DisplayStaffSale[]>(() => {
    if (olderStaffSales.length === 0) return mergedStaffSales;
    const seenIds = new Set(mergedStaffSales.map((s) => s.id));
    const seenSaleNumbers = new Set(mergedStaffSales.map((s) => s.saleNumber));
    const extra = olderStaffSales.filter(
      (s) => !seenIds.has(s.id) && !seenSaleNumbers.has(s.saleNumber)
    );
    if (extra.length === 0) return mergedStaffSales;
    return [...mergedStaffSales, ...extra].sort((a, b) => {
      const dateCmp = b.saleDate.localeCompare(a.saleDate);
      if (dateCmp !== 0) return dateCmp;
      return (b.saleDateTime || '').localeCompare(a.saleDateTime || '');
    });
  }, [mergedStaffSales, olderStaffSales]);

  const canLoadMoreStaffSales = olderSalesHasMore ?? Boolean(staffSalesHasMore);

  const handleLoadOlderStaffSales = async () => {
    if (!shopId || !user?.uid || loadingOlderSales || !canLoadMoreStaffSales) return;
    setLoadingOlderSales(true);
    try {
      const remoteOnly = allOwnDisplaySales.filter((s) => !s.isOfflinePending);
      const oldestRemote = remoteOnly[remoteOnly.length - 1];
      const page = await fetchStaffSalesPage(shopId, user.uid, {
        pageSize: 50,
        afterDoc: olderSalesCursor ?? staffSalesLastDoc ?? null,
        afterValue: oldestRemote?.saleDate,
      });
      setOlderStaffSales((prev) => {
        const seen = new Set(prev.map((x) => x.id));
        return [...prev, ...page.items.filter((x) => !seen.has(x.id))];
      });
      setOlderSalesCursor(page.lastDoc);
      setOlderSalesHasMore(page.hasMore);
    } catch (err) {
      showToast({
        title: 'Load Failed',
        message: getSafeUserErrorMessage(err, 'Unable to load older bills.'),
        tone: 'error',
      });
    } finally {
      setLoadingOlderSales(false);
    }
  };

  const completedOwnSales = useMemo(
    () => allOwnDisplaySales.filter((s) => s.status !== 'cancelled'),
    [allOwnDisplaySales]
  );

  // Own Sales KPIs (zero profit/cost/business expense numbers)
  const ownStats = useMemo(() => {
    let todayTotal = 0;
    let todayCount = 0;
    let monthTotal = 0;
    let monthCount = 0;
    let loadedAllTotal = 0;
    let cashTotal = 0;
    let onlineTotal = 0;
    let pendingLocalAmount = 0;
    let pendingLocalCount = 0;

    for (const s of completedOwnSales) {
      loadedAllTotal = roundMoney(loadedAllTotal + s.totalAmount);
      if (s.isOfflinePending) {
        pendingLocalAmount = roundMoney(pendingLocalAmount + s.totalAmount);
        pendingLocalCount += 1;
      }
      if (s.paymentMethod === 'Cash') cashTotal = roundMoney(cashTotal + s.totalAmount);
      if (s.paymentMethod === 'Online') onlineTotal = roundMoney(onlineTotal + s.totalAmount);

      if (s.saleDate === todayIso) {
        todayTotal = roundMoney(todayTotal + s.totalAmount);
        todayCount += 1;
      }
      if (getMonthKey(s.saleDate) === currentMonth) {
        monthTotal = roundMoney(monthTotal + s.totalAmount);
        monthCount += 1;
      }
    }

    const remoteOnlyCount = allOwnDisplaySales.filter((s) => !s.isOfflinePending).length;
    const useExactLoadedTotals =
      !staffSalesHasMore &&
      remoteOnlyCount > 0 &&
      (remoteCompletedSummary.totalCount === null ||
        (remoteCompletedSummary.totalCount < 100 &&
          remoteOnlyCount >= remoteCompletedSummary.totalCount));

    const remoteTotalWithPending =
      remoteCompletedSummary.totalAmount !== null
        ? roundMoney(remoteCompletedSummary.totalAmount + pendingLocalAmount)
        : loadedAllTotal;
    const remoteCountWithPending =
      remoteCompletedSummary.totalCount !== null
        ? remoteCompletedSummary.totalCount + pendingLocalCount
        : completedOwnSales.length;

    return {
      todayTotal,
      todayCount,
      monthTotal,
      monthCount,
      allTotal: useExactLoadedTotals
        ? loadedAllTotal
        : Math.max(loadedAllTotal, remoteTotalWithPending),
      allCount: useExactLoadedTotals
        ? completedOwnSales.length
        : Math.max(completedOwnSales.length, remoteCountWithPending),
      cashTotal,
      onlineTotal,
    };
  }, [
    allOwnDisplaySales,
    completedOwnSales,
    todayIso,
    currentMonth,
    remoteCompletedSummary,
    staffSalesHasMore,
  ]);

  // Last 14 Days Own Sales Chart
  const dailyChartData = useMemo(() => {
    const map = new Map<string, number>();
    for (let i = 13; i >= 0; i -= 1) {
      map.set(addDaysToIso(todayIso, -i), 0);
    }
    for (const s of completedOwnSales) {
      if (map.has(s.saleDate)) {
        map.set(s.saleDate, roundMoney((map.get(s.saleDate) || 0) + s.totalAmount));
      }
    }
    return Array.from(map.entries()).map(([iso, total]) => ({
      date: formatDateDDMMYYYY(iso).slice(0, 5),
      fullDate: formatDateDDMMYYYY(iso),
      total,
    }));
  }, [completedOwnSales, todayIso]);

  // Last 6 Months Own Sales Chart
  const monthlyChartData = useMemo(() => {
    const [yearStr, monthStr] = currentMonth.split('-');
    const y = Number(yearStr);
    const m = Number(monthStr);
    const months: string[] = [];
    for (let offset = 5; offset >= 0; offset -= 1) {
      const dt = new Date(Date.UTC(y, m - 1 - offset, 1));
      const key = `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, '0')}`;
      months.push(key);
    }
    const map = new Map<string, number>(months.map((k) => [k, 0]));
    for (const s of completedOwnSales) {
      const mk = getMonthKey(s.saleDate);
      if (map.has(mk)) {
        map.set(mk, roundMoney((map.get(mk) || 0) + s.totalAmount));
      }
    }
    return months.map((mk) => ({
      month: formatMonthLabel(mk),
      total: map.get(mk) || 0,
    }));
  }, [completedOwnSales, currentMonth]);

  const draftSummary = useMemo(() => {
    let totalAmount = 0;
    let totalBaseUnits = 0;
    let itemCount = 0;
    for (const r of rows) {
      const prod = catalogMap.get(r.productId);
      const qty = Math.max(0, roundStockQty(Number(r.quantity) || 0));
      if (prod) {
        const unitPrice = resolveUnitSalePrice(
          prod,
          r.unitName || getEffectiveBaseUnit(prod),
          saleType
        );
        const baseQty = roundStockQty(qty * (r.conversionFactor || 1));
        itemCount += 1;
        totalBaseUnits = roundStockQty(totalBaseUnits + baseQty);
        if (qty > 0) {
          totalAmount = roundMoneyUp(totalAmount + roundMoneyUp(qty * unitPrice));
        }
      }
    }
    return { totalAmount, totalUnits: totalBaseUnits, itemCount };
  }, [rows, catalogMap, saleType]);

  const compactSaleItems = useMemo<CompactSaleRowItem[]>(() => {
    return rows.reduce<CompactSaleRowItem[]>((acc, r) => {
      const prod = catalogMap.get(r.productId);
      if (prod) {
        const baseUnit = getEffectiveBaseUnit(prod);
        const unitLabel = r.unitName || baseUnit;
        const allowed = allowedUnitsByProductId.get(prod.productId) || getAllowedSaleUnits(prod);
        const unitMeta = getSaleUnitRuleMeta(prod, unitLabel, saleType);
        const parsedQty = Math.max(0, roundStockQty(Number(r.quantity) || 0));
        const validation =
          parsedQty > 0 ? validateSaleLineForSaleType(prod, unitLabel, parsedQty, saleType) : null;
        acc.push({
          key: r.key,
          productId: r.productId,
          name: prod.name,
          brandName: prod.brandName,
          unit: baseUnit,
          unitName: unitMeta.unitName || unitLabel,
          conversionFactor: unitMeta.conversionQty || r.conversionFactor || 1,
          allowedUnits: allowed,
          currentStock: prod.currentStock,
          quantity: r.quantity,
          salePricePerUnit: String(roundMoneyUp(unitMeta.unitPrice)),
          wholesalePrice: unitMeta.wholesalePrice,
          wholesaleMinQty: unitMeta.minQty,
          wholesaleMultipleQty: unitMeta.multipleQty,
          ruleError:
            saleType === 'wholesale' && !unitMeta.hasValidWholesalePrice
              ? 'Wholesale price is not configured for this unit'
              : validation && !validation.valid
                ? validation.error
                : undefined,
        });
      }
      return acc;
    }, []);
  }, [rows, catalogMap, allowedUnitsByProductId, saleType]);

  const filteredOwnSales = useMemo(() => {
    const q = searchTerm.trim().toLowerCase();
    const qDigits = q.replace(/\D/g, '');
    return allOwnDisplaySales.filter((s) => {
      if (filterFrom && s.saleDate < filterFrom) return false;
      if (filterTo && s.saleDate > filterTo) return false;
      if (filterPayment && s.paymentMethod !== filterPayment) return false;
      if (q) {
        const matchNum = s.saleNumber.toLowerCase().includes(q);
        const matchNotes = s.notes.toLowerCase().includes(q);
        const phone = (s.customerWhatsapp || '').toLowerCase();
        const phoneDigits = phone.replace(/\D/g, '');
        const matchWhatsapp =
          phone.includes(q) || (qDigits.length >= 3 && phoneDigits.includes(qDigits));
        const matchProd = s.items.some((i) => i.productName.toLowerCase().includes(q));
        if (!matchNum && !matchNotes && !matchProd && !matchWhatsapp) return false;
      }
      return true;
    });
  }, [allOwnDisplaySales, searchTerm, filterFrom, filterTo, filterPayment]);

  const visibleOwnSales = useMemo(
    () => filteredOwnSales.slice(0, salesRenderLimit),
    [filteredOwnSales, salesRenderLimit]
  );

  const catalogSearchHaystackMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of activeCatalog) {
      map.set(
        c.productId,
        `${c.name} ${c.categoryName} ${c.brandName} ${c.storageLocation || ''}`.toLowerCase()
      );
    }
    return map;
  }, [activeCatalog]);

  const filteredCatalog = useMemo(() => {
    const q = stockSearch.trim().toLowerCase();
    if (!q) return activeCatalog;
    return activeCatalog.filter((c) => (catalogSearchHaystackMap.get(c.productId) || '').includes(q));
  }, [activeCatalog, catalogSearchHaystackMap, stockSearch]);

  const visibleCatalog = useMemo(
    () => filteredCatalog.slice(0, catalogRenderLimit),
    [filteredCatalog, catalogRenderLimit]
  );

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

  const getUsedBaseExcludingRow = (productId: string, excludeKey?: string) => {
    let total = 0;
    for (const r of rows) {
      if (r.productId !== productId || (excludeKey && r.key === excludeKey)) continue;
      const qty = Math.max(0, Number(r.quantity) || 0);
      total = roundStockQty(total + qty * (r.conversionFactor || 1));
    }
    return total;
  };

  const removeRow = useCallback((key: string) => {
    staffSaleRequestIdRef.current = null;
    setRows((prev) => prev.filter((r) => r.key !== key));
    setExpandedRowKey((cur) => (cur === key ? null : cur));
  }, []);

  const handleStaffSaleTypeChange = (nextType: SaleType) => {
    if (nextType === saleType) return;
    staffSaleRequestIdRef.current = null;
    setSaleError(null);
    setSaleSuccess(null);
    setSaleType(nextType);
  };

  const handleQuickAddStaffProduct = (item: SearchableProductItem) => {
    staffSaleRequestIdRef.current = null;
    setSaleError(null);
    setSaleSuccess(null);
    notifyAssistantProductAdded();

    const prod = catalogMap.get(item.id);
    if ((prod && prod.isActive === false) || item.isActive === false) {
      setSaleError(`Selected product "${item.name}" is inactive and cannot be sold.`);
      return;
    }
    const source = prod || item;
    const baseUnit = getEffectiveBaseUnit(source);
    const defUnit = getDefaultSaleUnit(source);
    const unitMeta = getSaleUnitRuleMeta(source, defUnit.unitName, saleType);
    if (saleType === 'wholesale' && !unitMeta.hasValidWholesalePrice) {
      setSaleError(
        `Wholesale price is missing or zero for "${item.name}" (${unitMeta.unitName}). Contact your shop owner before adding it to a wholesale sale.`
      );
      return;
    }

    const existing = rows.find(
      (r) =>
        r.productId === item.id &&
        r.unitName.trim().toLowerCase() === unitMeta.unitName.trim().toLowerCase()
    );

    if (existing) {
      const fractional = isFractionalUnit(unitMeta.unitName);
      const currentQty = Math.max(0, roundStockQty(Number(existing.quantity) || 0));
      const nextQty = fractional ? roundStockQty(currentQty + 1) : Math.max(1, Math.floor(currentQty) + 1);
      const otherBase = getUsedBaseExcludingRow(item.id, existing.key);
      if (roundStockQty(otherBase + nextQty * existing.conversionFactor) > item.currentStock) {
        setSaleError(
          `Cannot exceed available stock for "${item.name}" (${formatNumber(item.currentStock)} ${baseUnit}).`
        );
        return;
      }
      setRows((prev) => {
        const updated = { ...existing, quantity: String(nextQty) };
        return [updated, ...prev.filter((r) => r.key !== existing.key)];
      });
      triggerAddedConfirmation(
        existing.key,
        item.name,
        nextQty,
        unitMeta.unitName,
        roundMoneyUp(unitMeta.unitPrice)
      );
      return;
    }

    const initialQty =
      saleType === 'wholesale' ? unitMeta.minQty || unitMeta.multipleQty || 1 : 1;
    const otherBase = getUsedBaseExcludingRow(item.id);
    if (roundStockQty(otherBase + initialQty * unitMeta.conversionQty) > item.currentStock) {
      setSaleError(
        `Cannot exceed available stock for "${item.name}" (${formatNumber(item.currentStock)} ${baseUnit}).`
      );
      return;
    }

    const newKey = `staff-row-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setRows((prev) => [
      {
        key: newKey,
        productId: item.id,
        unitName: unitMeta.unitName,
        conversionFactor: unitMeta.conversionQty,
        quantity: String(initialQty),
      },
      ...prev.filter((r) => Boolean(r.productId)),
    ]);
    triggerAddedConfirmation(
      newKey,
      item.name,
      initialQty,
      unitMeta.unitName,
      roundMoneyUp(unitMeta.unitPrice)
    );
  };

  const stepStaffRowQuantity = useCallback(
    (key: string, delta: number) => {
      staffSaleRequestIdRef.current = null;
      setRows((prev) => {
        const row = prev.find((r) => r.key === key);
        if (!row) return prev;
        const prod = catalogMap.get(row.productId);
        const fractional = isFractionalUnit(row.unitName);
        const cur = Math.max(0, roundStockQty(Number(row.quantity) || 0));
        const next = fractional
          ? Math.max(0.25, roundStockQty((cur || 1) + delta))
          : Math.max(1, Math.floor(cur || 1) + delta);

        if (prod) {
          let otherBase = 0;
          for (const r of prev) {
            if (r.productId !== prod.productId || r.key === row.key) continue;
            const q = Math.max(0, Number(r.quantity) || 0);
            otherBase = roundStockQty(otherBase + q * (r.conversionFactor || 1));
          }
          if (roundStockQty(otherBase + next * row.conversionFactor) > prod.currentStock) {
            setSaleError(
              `Cannot exceed available stock for "${prod.name}" (${formatNumber(prod.currentStock)} ${getEffectiveBaseUnit(prod)}).`
            );
            return prev;
          }
        }
        setSaleError(null);
        return prev.map((r) => (r.key === key ? { ...r, quantity: String(next) } : r));
      });
    },
    [catalogMap]
  );

  const changeStaffRowQuantity = useCallback((key: string, value: string) => {
    staffSaleRequestIdRef.current = null;
    setSaleError(null);
    setRows((prev) => prev.map((r) => (r.key === key ? { ...r, quantity: value } : r)));
  }, []);

  const handleChangeStaffUnit = useCallback(
    (key: string, nextUnitName: string) => {
      staffSaleRequestIdRef.current = null;
      setSaleError(null);
      setRows((prev) =>
        prev.map((r) => {
          if (r.key !== key) return r;
          const prod = catalogMap.get(r.productId);
          if (!prod) return { ...r, unitName: nextUnitName };
          const allowed = allowedUnitsByProductId.get(prod.productId) || getAllowedSaleUnits(prod);
          const matched =
            allowed.find((u) => u.unitName.toLowerCase() === nextUnitName.toLowerCase()) ||
            allowed[0];
          return {
            ...r,
            unitName: matched.unitName,
            conversionFactor: matched.conversionQty,
          };
        })
      );
    },
    [catalogMap, allowedUnitsByProductId]
  );

  const handleToggleStaffExpand = useCallback((key: string) => {
    setExpandedRowKey((cur) => (cur === key ? null : key));
  }, []);

  const handleOpenStaffKeypad = useCallback((key: string) => {
    setKeypadRowKey(key);
  }, []);

  const handleSaveStaffSale = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!shopId || !staffProfile || submitLockRef.current) return;
    setSaleError(null);
    setSaleSuccess(null);

    const activeRows = rows.filter((r) => r.productId);
    if (activeRows.length === 0) {
      setSaleError('Search and select at least one product to record a sale.');
      return;
    }

    const phoneError = validateOptionalCustomerWhatsapp(customerWhatsapp);
    if (phoneError) {
      setSaleError(phoneError);
      return;
    }

    const baseQtyByProduct = new Map<string, number>();
    const items: Array<{
      productId: string;
      quantity: number;
      unitName?: string;
      conversionFactor?: number;
    }> = [];

    for (const r of activeRows) {
      const prod = catalogMap.get(r.productId);
      if (!prod) {
        setSaleError('Selected product was not found in the catalog.');
        return;
      }
      if (prod.isActive === false) {
        setSaleError(`Selected product "${prod.name}" is inactive and cannot be sold.`);
        return;
      }
      const baseUnit = getEffectiveBaseUnit(prod);
      const unitLabel = r.unitName || baseUnit;
      const rawQty = Number(r.quantity);
      const qty = isFractionalUnit(unitLabel) ? roundStockQty(rawQty) : Math.floor(rawQty);

      if (!Number.isFinite(qty) || qty <= 0) {
        setSaleError(`Quantity for "${prod.name}" must be greater than zero.`);
        return;
      }

      const lineValidation = validateSaleLineForSaleType(prod, unitLabel, qty, saleType);
      if (!lineValidation.valid) {
        setSaleError(lineValidation.error);
        return;
      }

      const conv = roundStockQty(lineValidation.meta.conversionQty || r.conversionFactor || 1) || 1;
      const lineBase = roundStockQty(qty * conv);
      const cumulativeBase = roundStockQty((baseQtyByProduct.get(r.productId) || 0) + lineBase);
      baseQtyByProduct.set(r.productId, cumulativeBase);
      if (cumulativeBase > prod.currentStock) {
        setSaleError(
          `Insufficient stock for "${prod.name}". Available: ${formatNumber(prod.currentStock)} ${baseUnit}, Requested: ${formatNumber(cumulativeBase)} ${baseUnit}.`
        );
        return;
      }
      items.push({
        productId: r.productId,
        quantity: qty,
        unitName: lineValidation.meta.unitName,
        conversionFactor: conv,
      });
    }

    submitLockRef.current = true;
    setSubmitting(true);
    const stopSave = startPerfTimer();

    const resetForNextCustomer = (successMsg: string) => {
      staffSaleRequestIdRef.current = null;
      setCustomerWhatsapp('');
      setNotes('');
      setRows([]);
      setExpandedRowKey(null);
      setQuickAddFeedback(null);
      notifyAssistantSaleSaved();
      setSaleSuccess(successMsg);
      window.requestAnimationFrame(() => {
        const searchEl = document.getElementById('staff-quick-add-product-search') as HTMLInputElement | null;
        if (searchEl && window.innerWidth >= 768) {
          searchEl.focus();
        }
      });
    };

    try {
      if (!isOnline) {
        const queued = queueOfflineSale(catalogMap, {
          saleDate,
          saleType,
          paymentMethod,
          customerWhatsapp,
          notes,
          items,
        });
        recordPerfMetric('sales_save', 'staff_checkout_offline', stopSave(), {
          lines: items.length,
        });
        resetForNextCustomer(
          `Saved offline (${queued.saleNumber}) and updated local stock. Will sync automatically when internet returns.`
        );
        return;
      }

      const requestId =
        staffSaleRequestIdRef.current ||
        `staff_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
      staffSaleRequestIdRef.current = requestId;

      try {
        await createStaffSale(shopId, staffProfile, {
          saleDate,
          saleType,
          paymentMethod,
          customerWhatsapp,
          notes,
          items,
          clientRequestId: requestId,
        });
        recordPerfMetric('sales_save', 'staff_checkout_commit', stopSave(), {
          lines: items.length,
        });
        resetForNextCustomer('Sale recorded and stock updated.');
      } catch (onlineErr) {
        if (isNetworkOrOfflineError(onlineErr)) {
          const queued = queueOfflineSale(catalogMap, {
            saleDate,
            saleType,
            paymentMethod,
            customerWhatsapp,
            notes,
            items,
          });
          recordPerfMetric('sales_save', 'staff_checkout_offline_fallback', stopSave(), {
            lines: items.length,
          });
          resetForNextCustomer(
            `Connection dropped — sale saved locally (${queued.saleNumber}) and will auto-sync when back online.`
          );
          return;
        }
        throw onlineErr;
      }
    } catch (err) {
      setSaleError(getSafeUserErrorMessage(err, 'Failed to save sale.'));
    } finally {
      submitLockRef.current = false;
      setSubmitting(false);
    }
  };

  if (!staffProfile) return null;

  // 1. Staff Dashboard (Own Sales Statistics Only)
  if (activeSection === 'dashboard') {
    return (
      <div className="space-y-4">
        <div className="cm-surface border rounded-xl p-3.5 sm:p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
          <div>
            <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
              Welcome, {staffProfile.name}
            </h2>
            <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
              Personal sales summary for @{staffProfile.username} · Today ({formatDateDDMMYYYY(todayIso)})
            </p>
          </div>
          {staffProfile.permissions.canAddSales && (
            <button
              type="button"
              onClick={() => onNavigate('new_sale')}
              className="w-full sm:w-auto min-h-[42px] inline-flex items-center justify-center gap-2 px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg transition-colors cursor-pointer"
            >
              <ShoppingBag className="w-4 h-4" />
              <span>Add New Sale</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
          <div className="cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">My Today&apos;s Sales</div>
            <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              {formatPKR(ownStats.todayTotal)}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--cm-text-muted)] font-mono-num">
              {ownStats.todayCount} bills today
            </div>
          </div>

          <div className="cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">My Monthly Sales</div>
            <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              {formatPKR(ownStats.monthTotal)}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--cm-text-muted)] font-mono-num">
              {ownStats.monthCount} bills this month
            </div>
          </div>

          <div className="cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">My Total Sales</div>
            <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              {formatPKR(ownStats.allTotal)}
            </div>
            <div className="mt-0.5 text-[11px] text-[var(--cm-text-muted)] font-mono-num">
              {ownStats.allCount} completed
              {pendingCount > 0 ? ` (${pendingCount} sync)` : ''}
            </div>
          </div>

          <div className="cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Cash vs Online</div>
            <div className="mt-0.5 text-xs sm:text-sm font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              Cash: {formatPKR(ownStats.cashTotal)}
            </div>
            <div className="mt-0.5 text-xs sm:text-sm font-semibold font-mono-num tabular-nums text-[var(--cm-accent-text)] truncate">
              Online: {formatPKR(ownStats.onlineTotal)}
            </div>
          </div>
        </div>

        {staffProfile.permissions.canViewOwnSales && (
          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <section className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--cm-text-primary)]">
                  My Daily Sales (Last 14 Days)
                </h3>
                <p className="text-[11px] text-[var(--cm-text-muted)]">Daily sales total in PKR</p>
              </div>
              <div className="h-52 sm:h-60">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={dailyChartData} margin={{ top: 6, right: 6, left: -12, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--cm-chart-grid)" vertical={false} />
                    <XAxis dataKey="date" tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <YAxis tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--cm-chart-tooltip-bg)',
                        borderColor: 'var(--cm-chart-tooltip-border)',
                        color: 'var(--cm-text-primary)',
                        borderRadius: '8px',
                        fontSize: '12px',
                      }}
                      formatter={(val) => [formatPKR(Number(val ?? 0)), 'Sales']}
                      labelFormatter={(_, payload) =>
                        payload?.[0]?.payload?.fullDate ? String(payload[0].payload.fullDate) : ''
                      }
                    />
                    <Bar dataKey="total" fill="#84cc16" radius={[4, 4, 0, 0]} maxBarSize={28} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>

            <section className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3">
              <div>
                <h3 className="text-sm font-semibold text-[var(--cm-text-primary)]">
                  My Monthly Sales (Last 6 Months)
                </h3>
                <p className="text-[11px] text-[var(--cm-text-muted)]">Monthly revenue in PKR</p>
              </div>
              <div className="h-52 sm:h-60">
                <ResponsiveContainer width="100%" height="100%">
                  <BarChart data={monthlyChartData} margin={{ top: 6, right: 6, left: -12, bottom: 4 }}>
                    <CartesianGrid strokeDasharray="3 3" stroke="var(--cm-chart-grid)" vertical={false} />
                    <XAxis dataKey="month" tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <YAxis tick={{ fontSize: 10, fill: 'var(--cm-chart-tick)' }} />
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'var(--cm-chart-tooltip-bg)',
                        borderColor: 'var(--cm-chart-tooltip-border)',
                        color: 'var(--cm-text-primary)',
                        borderRadius: '8px',
                        fontSize: '12px',
                      }}
                      formatter={(val) => [formatPKR(Number(val ?? 0)), 'Monthly Sales']}
                    />
                    <Bar dataKey="total" fill="#65a30d" radius={[4, 4, 0, 0]} maxBarSize={38} />
                  </BarChart>
                </ResponsiveContainer>
              </div>
            </section>
          </div>
        )}
      </div>
    );
  }

  // 2. Add New Sale (Selling prices read-only from catalog, no cost/profit)
  if (activeSection === 'new_sale') {
    if (!staffProfile.permissions.canAddSales) {
      return (
        <div className="cm-surface border rounded-xl p-8 text-center space-y-2">
          <h2 className="text-base font-semibold text-[var(--cm-text-primary)]">Sales Entry Restricted</h2>
          <p className="text-sm text-[var(--cm-text-secondary)]">
            Your account does not currently have permission to add new sales. Contact your shop owner.
          </p>
        </div>
      );
    }

    return (
      <div className="space-y-4 pb-24">
        <section className="cm-surface border rounded-xl p-4 sm:p-5 space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-base font-semibold text-[var(--cm-text-primary)]">New Sales Entry</h2>
              <p className="text-xs text-[var(--cm-text-muted)]">
                Staff: {staffProfile.name} · Selling prices fixed by owner
              </p>
            </div>
            {draftSummary.itemCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  staffSaleRequestIdRef.current = null;
                  setRows([]);
                  setExpandedRowKey(null);
                  setQuickAddFeedback(null);
                  setSaleError(null);
                  notifyAssistantCartCleared();
                }}
                className="text-xs font-medium text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] cursor-pointer"
              >
                Clear All ({formatNumber(draftSummary.itemCount)})
              </button>
            )}
          </div>

          {saleError && (
            <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
              {saleError}
            </div>
          )}
          {saleSuccess && (
            <div className="p-3 bg-[var(--cm-success-soft)] border border-[var(--cm-success-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-success)] flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 shrink-0" />
              <span>{saleSuccess}</span>
            </div>
          )}

          <form id="staff-new-sale-form" onSubmit={handleSaveStaffSale} className="space-y-4">
            {/* Compact Sale Metadata */}
            <div className="grid grid-cols-2 lg:grid-cols-5 gap-2.5 sm:gap-3">
              <div>
                <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                  Sale Mode
                </span>
                <div className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[42px]">
                  {(['retail', 'wholesale'] as SaleType[]).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => handleStaffSaleTypeChange(mode)}
                      className={`text-xs font-semibold rounded-md capitalize transition-colors cursor-pointer whitespace-nowrap ${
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
                <label htmlFor="staff-sale-date" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                  Sale Date
                </label>
                <input
                  id="staff-sale-date"
                  type="date"
                  required
                  value={saleDate}
                  onChange={(e) => {
                    staffSaleRequestIdRef.current = null;
                    setSaleDate(e.target.value);
                  }}
                  className="w-full min-h-[42px] px-2.5 py-1.5 text-xs sm:text-sm border cm-input rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>

              <div>
                <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                  Payment
                </span>
                <div className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[42px]">
                  {(['Cash', 'Online'] as PaymentMethod[]).map((method) => (
                    <button
                      key={method}
                      type="button"
                      onClick={() => {
                        staffSaleRequestIdRef.current = null;
                        setPaymentMethod(method);
                      }}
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
                <label htmlFor="staff-sale-whatsapp" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                  Customer WhatsApp (Optional)
                </label>
                <input
                  id="staff-sale-whatsapp"
                  type="tel"
                  inputMode="tel"
                  autoComplete="tel"
                  maxLength={32}
                  placeholder="+92 3XX XXXXXXX"
                  value={customerWhatsapp}
                  onChange={(e) => {
                    staffSaleRequestIdRef.current = null;
                    setSaleError(null);
                    setCustomerWhatsapp(e.target.value);
                  }}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border cm-input rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>

              <div className="col-span-2 sm:col-span-1">
                <label htmlFor="staff-sale-notes" className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                  Notes (Optional)
                </label>
                <input
                  id="staff-sale-notes"
                  type="text"
                  maxLength={500}
                  placeholder="Reference note"
                  value={notes}
                  onChange={(e) => {
                    staffSaleRequestIdRef.current = null;
                    setNotes(e.target.value);
                  }}
                  className="w-full min-h-[42px] px-3 py-1.5 text-sm border cm-input rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>
            </div>

            {/* Fast Search & Quick Add Box (Voice Search EXCLUSIVE to Sales Entry) */}
            <div className="p-3 bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] rounded-xl space-y-2">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="staff-quick-add-product-search"
                  className="block text-xs font-semibold text-[var(--cm-text-primary)]"
                >
                  Quick Add Product
                </label>
                <span className="text-[11px] text-[var(--cm-text-muted)]">
                  Auto-clears after adding
                </span>
              </div>
              <SearchableProductSelector
                inputId="staff-quick-add-product-search"
                mode="quick-add"
                items={searchableStaffItems}
                allowOutOfStock={false}
                enableVoiceSearch={true}
                onSelect={handleQuickAddStaffProduct}
                onRefreshCatalog={handleRefreshStaffCatalog}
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
              onAddProduct={handleQuickAddStaffProduct}
              onDismiss={dismissSuggestion}
              onAccepted={onSuggestionAccepted}
            />

            {/* Compact Collapsible Products List */}
            <CompactSaleItemsList
              items={compactSaleItems}
              expandedKey={expandedRowKey}
              onToggleExpand={handleToggleStaffExpand}
              onStepQuantity={stepStaffRowQuantity}
              onChangeQuantity={changeStaffRowQuantity}
              onChangeUnit={handleChangeStaffUnit}
              onOpenKeypad={handleOpenStaffKeypad}
              onRemove={removeRow}
              saleType={saleType}
              priceEditable={false}
              allowStockOverride={false}
              showProfit={false}
              lastHighlightedKey={lastHighlightedKey}
            />
          </form>
        </section>

        {/* Sticky Bottom Sale Summary & Save Bar */}
        <div className="fixed bottom-0 left-0 right-0 lg:left-64 z-30 bg-[var(--cm-bg-surface)]/95 backdrop-blur-md border-t border-[var(--cm-border)] shadow-lg px-4 py-2.5 sm:px-6">
          <div className="max-w-[1440px] mx-auto flex items-center justify-between gap-3">
            <div className="min-w-0 flex items-center gap-3 sm:gap-5">
              <div className="min-w-0">
                <div className="text-[11px] text-[var(--cm-text-muted)] font-mono-num tabular-nums leading-tight">
                  {formatNumber(draftSummary.itemCount)}{' '}
                  {draftSummary.itemCount === 1 ? 'line' : 'lines'}
                  <span className="hidden sm:inline">
                    {' '}· {formatNumber(draftSummary.totalUnits)} base qty
                  </span>
                </div>
                <div className="text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] leading-tight truncate">
                  {formatPKR(draftSummary.totalAmount)}
                </div>
              </div>
            </div>

            <button
              type="submit"
              form="staff-new-sale-form"
              disabled={submitting || activeCatalog.length === 0}
              className="min-h-[44px] px-5 py-2.5 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] active:scale-[0.98] disabled:opacity-50 rounded-lg transition-all whitespace-nowrap shrink-0 cursor-pointer"
            >
              {submitting ? 'Saving...' : isOnline ? 'Save Sale' : 'Save Offline'}
            </button>
          </div>
        </div>

        {/* Custom Numeric Keypad Overlay for Staff Quantity Entry */}
        {(() => {
          if (!keypadRowKey) return null;
          const targetRow = rows.find((r) => r.key === keypadRowKey);
          if (!targetRow) return null;
          const selected = catalogMap.get(targetRow.productId);
          const baseUnit = selected ? getEffectiveBaseUnit(selected) : 'Unit';
          const selectedUnit = targetRow.unitName || baseUnit;
          const conv = roundStockQty(targetRow.conversionFactor || 1) || 1;
          const otherBase = selected ? getUsedBaseExcludingRow(selected.productId, targetRow.key) : 0;
          const remainingBase = selected
            ? Math.max(0, roundStockQty(selected.currentStock - otherBase))
            : undefined;
          const unitPrice = selected ? resolveUnitSalePrice(selected, selectedUnit, saleType) : 0;

          return (
            <NumericKeypadOverlay
              open={true}
              productName={selected?.name || 'Quantity'}
              unit={selectedUnit}
              baseUnit={baseUnit}
              conversionFactor={conv}
              availableStock={remainingBase}
              unitPrice={unitPrice}
              initialQuantity={Math.max(0.01, Number(targetRow.quantity) || 1)}
              allowStockOverride={false}
              onConfirm={(nextQty) => {
                staffSaleRequestIdRef.current = null;
                setRows((prev) =>
                  prev.map((r) =>
                    r.key === keypadRowKey ? { ...r, quantity: String(nextQty) } : r
                  )
                );
                setKeypadRowKey(null);
              }}
              onClose={() => setKeypadRowKey(null)}
            />
          );
        })()}
      </div>
    );
  }

  // 3. My Sales History (Read-only; cannot edit or delete completed sales)
  if (activeSection === 'my_sales') {
    if (!staffProfile.permissions.canViewOwnSales) {
      return (
        <div className="cm-surface border rounded-xl p-8 text-center space-y-2">
          <h2 className="text-base font-semibold text-[var(--cm-text-primary)]">Sales History Restricted</h2>
          <p className="text-sm text-[var(--cm-text-secondary)]">
            Your account does not currently have permission to view sales history. Contact your shop owner.
          </p>
        </div>
      );
    }

    return (
      <div className="space-y-4">
        <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5 sm:gap-3">
          <div className="cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">My Daily Sales</div>
            <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              {formatPKR(ownStats.todayTotal)}
            </div>
          </div>
          <div className="cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">My Monthly Sales</div>
            <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              {formatPKR(ownStats.monthTotal)}
            </div>
          </div>
          <div className="col-span-2 sm:col-span-1 cm-surface border rounded-xl p-3">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">My All-Time Sales</div>
            <div className="mt-0.5 text-base sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] truncate">
              {formatPKR(ownStats.allTotal)}
            </div>
          </div>
        </div>

        {pendingSales.length > 0 && (
          <section className="bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] rounded-xl p-3 sm:p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
            <div className="space-y-0.5">
              <div className="text-xs sm:text-sm font-semibold text-[var(--cm-warning)]">
                Offline Sync Queue ({pendingSales.length}{' '}
                {pendingSales.length === 1 ? 'sale' : 'sales'})
              </div>
              <p className="text-[11px] sm:text-xs text-[var(--cm-text-secondary)]">
                {isOnline
                  ? 'Pending sales are ready to sync to the shop ledger.'
                  : 'Waiting for internet connection. Your queued sales are safely stored on this device.'}
              </p>
            </div>
            {isOnline && (
              <button
                type="button"
                disabled={isSyncing}
                onClick={() => void syncNow(true)}
                className="min-h-[40px] inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg transition-colors cursor-pointer shrink-0"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${isSyncing ? 'animate-spin' : ''}`} />
                <span>{isSyncing ? 'Syncing...' : 'Sync All Now'}</span>
              </button>
            )}
          </section>
        )}

        <section className="cm-surface border rounded-xl">
          <div className="p-3 sm:p-4 border-b border-[var(--cm-border)] space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">My Sales History</h2>
                <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
                  Sales recorded by you ({formatNumber(filteredOwnSales.length)})
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowMobileFilters((v) => !v)}
                className="lg:hidden inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] rounded-md cursor-pointer"
              >
                <Filter className="w-3.5 h-3.5" />
                <span>{showMobileFilters ? 'Hide Filters' : 'Filters'}</span>
              </button>
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-2">
              <div className="relative lg:col-span-5">
                <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Search sale #, WhatsApp #, or product..."
                  value={searchTerm}
                  onChange={(e) => setSearchTerm(e.target.value)}
                  className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border cm-input rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                />
              </div>
              <div
                className={`${
                  showMobileFilters ? 'grid' : 'hidden lg:grid'
                } lg:col-span-7 grid-cols-2 sm:grid-cols-3 gap-2`}
              >
                <input
                  type="date"
                  aria-label="Filter from date"
                  value={filterFrom}
                  onChange={(e) => setFilterFrom(e.target.value)}
                  className="w-full min-h-[40px] px-2.5 py-1.5 text-xs border cm-input rounded-lg font-mono-num"
                />
                <input
                  type="date"
                  aria-label="Filter to date"
                  value={filterTo}
                  onChange={(e) => setFilterTo(e.target.value)}
                  className="w-full min-h-[40px] px-2.5 py-1.5 text-xs border cm-input rounded-lg font-mono-num"
                />
                <div className="col-span-2 sm:col-span-1">
                  <SearchableSelect
                    options={
                      [
                        { value: 'Cash', label: 'Cash', subtitle: 'Cash sales' },
                        { value: 'Online', label: 'Online', subtitle: 'Bank / wallet sales' },
                      ] as SearchableSelectOption[]
                    }
                    value={filterPayment}
                    onChange={(val) => setFilterPayment(val as '' | PaymentMethod)}
                    emptyOptionLabel="All Payments"
                    placeholder="All Payments"
                    searchPlaceholder="Search payment..."
                    ariaLabel="Filter by payment method"
                    showFrequentSection={false}
                    size="sm"
                  />
                </div>
              </div>
            </div>
          </div>

          {filteredOwnSales.length === 0 ? (
            <div className="p-6 text-center text-xs sm:text-sm text-[var(--cm-text-muted)]">
              No sales records found.
            </div>
          ) : (
            <>
              {/* Mobile Compact Expandable List */}
              <div className="md:hidden divide-y divide-[var(--cm-border)]">
                {visibleOwnSales.map((sale) => {
                  const isCancelled = sale.status === 'cancelled';
                  const isOffline = Boolean(sale.isOfflinePending);
                  const isWholesale = getEffectiveSaleType(sale.saleType) === 'wholesale';
                  return (
                    <CompactExpandableRow
                      key={sale.id}
                      dimmed={isCancelled}
                      rowToneClass={isOffline ? 'bg-[var(--cm-warning-soft)]' : ''}
                      title={
                        <span className="flex items-center gap-1.5 truncate">
                          <span className="font-mono-num">{sale.saleNumber}</span>
                          {isWholesale && (
                            <span className="px-1.5 py-0.5 rounded bg-[var(--cm-info-soft)] text-[var(--cm-info)] text-[10px] font-semibold uppercase shrink-0">
                              Wholesale
                            </span>
                          )}
                          <span className="text-[var(--cm-text-muted)]">·</span>
                          <span className="truncate font-normal text-[var(--cm-text-secondary)]">
                            {sale.items[0]?.productName || `${sale.itemCount} items`}
                            {sale.items.length > 1 ? ` +${sale.items.length - 1}` : ''}
                          </span>
                        </span>
                      }
                      subtitle={`${sale.saleDateTime || formatDateDDMMYYYY(sale.saleDate)} · ${isWholesale ? 'Wholesale' : 'Retail'} · ${sale.paymentMethod} · ${formatNumber(sale.totalQuantity)} qty`}
                      rightPrimary={formatPKR(sale.totalAmount)}
                      rightSecondary={
                        isOffline ? (
                          <span
                            className={
                              sale.offlineSyncStatus === 'failed'
                                ? 'text-[var(--cm-danger)] font-semibold'
                                : 'text-[var(--cm-warning)] font-semibold'
                            }
                          >
                            {sale.offlineSyncStatus === 'failed'
                              ? 'Sync Failed'
                              : sale.offlineSyncStatus === 'syncing'
                                ? 'Syncing...'
                                : 'Pending Sync'}
                          </span>
                        ) : (
                          <span className={isCancelled ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-success)]'}>
                            {isCancelled ? 'Cancelled' : 'Completed'}
                          </span>
                        )
                      }
                      isExpanded={expandedSaleId === sale.id}
                      onToggle={() =>
                        setExpandedSaleId((cur) => (cur === sale.id ? null : sale.id))
                      }
                      expandedContent={
                        <div className="space-y-2">
                          <div className="space-y-1 cm-surface border rounded-lg p-2">
                            {sale.items.map((item, idx) => (
                              <div
                                key={`${sale.id}-item-${idx}`}
                                className="flex items-center justify-between gap-2 text-xs"
                              >
                                <span className="truncate text-[var(--cm-text-primary)]">
                                  {item.productName}{' '}
                                  <span className="text-[var(--cm-text-muted)] font-mono-num">
                                    ×{formatNumber(item.unitQuantity ?? item.quantity)}
                                    {item.unitName ? ` ${item.unitName}` : ''}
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
                          {isOffline && sale.offlineLastError && (
                            <p className="text-[11px] text-[var(--cm-danger)]">{sale.offlineLastError}</p>
                          )}
                          {isOffline && sale.offlineLocalId && (
                            <div className="flex items-center justify-end gap-2">
                              {isOnline && (
                                <button
                                  type="button"
                                  disabled={isSyncing}
                                  onClick={() => void retryQueuedSale(sale.offlineLocalId!)}
                                  className="min-h-[36px] px-3 py-1 text-xs font-semibold text-[var(--cm-accent-text)] cm-surface border border-[var(--cm-accent-border)] rounded-lg cursor-pointer disabled:opacity-50"
                                >
                                  Retry Sync
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={isSyncing}
                                onClick={() => discardQueuedSale(sale.offlineLocalId!)}
                                className="min-h-[36px] px-3 py-1 text-xs font-medium text-[var(--cm-danger)] bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg cursor-pointer disabled:opacity-50"
                              >
                                Remove
                              </button>
                            </div>
                          )}
                        </div>
                      }
                    />
                  );
                })}
              </div>

              {/* Desktop Dense Table */}
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                      <th className="py-2.5 px-3">Date & Time</th>
                      <th className="py-2.5 px-3">Sale #</th>
                      <th className="py-2.5 px-3">Customer WhatsApp</th>
                      <th className="py-2.5 px-3">Products Sold</th>
                      <th className="py-2.5 px-3">Payment</th>
                      <th className="py-2.5 px-3 text-right">Base Qty</th>
                      <th className="py-2.5 px-3 text-right">Total</th>
                      <th className="py-2.5 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                    {visibleOwnSales.map((sale) => {
                      const summaryText = sale.items
                        .map(
                          (i) =>
                            `${i.productName} ×${formatNumber(i.unitQuantity ?? i.quantity)}${i.unitName ? ` ${i.unitName}` : ''}`
                        )
                        .join(', ');
                      const isCancelled = sale.status === 'cancelled';
                      const isOffline = Boolean(sale.isOfflinePending);
                      const isWholesale = getEffectiveSaleType(sale.saleType) === 'wholesale';

                      return (
                        <tr
                          key={sale.id}
                          className={`hover:bg-[var(--cm-bg-hover)] ${isCancelled ? 'opacity-60' : ''} ${
                            isOffline ? 'bg-[var(--cm-warning-soft)]' : ''
                          }`}
                        >
                          <td className="py-2 px-3 font-mono-num text-xs whitespace-nowrap text-[var(--cm-text-secondary)]">
                            {sale.saleDateTime || formatDateDDMMYYYY(sale.saleDate)}
                          </td>
                          <td className="py-2 px-3 font-mono-num text-xs font-medium text-[var(--cm-text-primary)] whitespace-nowrap">
                            <span>{sale.saleNumber}</span>
                            {isWholesale && (
                              <span className="ml-1.5 px-1.5 py-0.5 rounded bg-[var(--cm-info-soft)] text-[var(--cm-info)] text-[10px] font-semibold uppercase">
                                Wholesale
                              </span>
                            )}
                          </td>
                          <td className="py-2 px-3 font-mono-num text-xs text-[var(--cm-text-secondary)] whitespace-nowrap">
                            {sale.customerWhatsapp || '—'}
                          </td>
                          <td className="py-2 px-3 text-[var(--cm-text-secondary)] max-w-xs truncate" title={summaryText}>
                            {summaryText}
                          </td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-text-muted)]">{sale.paymentMethod}</td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-primary)]">
                            {formatNumber(sale.totalQuantity)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-text-primary)] whitespace-nowrap">
                            {formatPKR(sale.totalAmount)}
                          </td>
                          <td className="py-2 px-3 text-xs font-semibold">
                            {isOffline ? (
                              <div className="space-y-1">
                                <span
                                  className={
                                    sale.offlineSyncStatus === 'failed'
                                      ? 'text-[var(--cm-danger)]'
                                      : sale.offlineSyncStatus === 'syncing'
                                        ? 'text-[var(--cm-accent-text)]'
                                        : 'text-[var(--cm-warning)]'
                                  }
                                >
                                  {sale.offlineSyncStatus === 'failed'
                                    ? 'Sync Failed'
                                    : sale.offlineSyncStatus === 'syncing'
                                      ? 'Syncing...'
                                      : 'Pending Sync'}
                                </span>
                                {sale.offlineLastError && (
                                  <div className="text-[11px] font-normal text-[var(--cm-danger)] max-w-[220px] leading-snug">
                                    {sale.offlineLastError}
                                  </div>
                                )}
                                {sale.offlineLocalId && (
                                  <div className="flex items-center gap-2 pt-0.5">
                                    {isOnline && (
                                      <button
                                        type="button"
                                        disabled={isSyncing}
                                        onClick={() => void retryQueuedSale(sale.offlineLocalId!)}
                                        className="text-[11px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer disabled:opacity-50"
                                      >
                                        Retry
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={isSyncing}
                                      onClick={() => discardQueuedSale(sale.offlineLocalId!)}
                                      className="text-[11px] font-medium text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] cursor-pointer disabled:opacity-50"
                                    >
                                      Remove
                                    </button>
                                  </div>
                                )}
                              </div>
                            ) : (
                              <span className={isCancelled ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-success)]'}>
                                {isCancelled ? 'Cancelled' : 'Completed'}
                              </span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {(filteredOwnSales.length > visibleOwnSales.length || canLoadMoreStaffSales) && (
                <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-[var(--cm-text-muted)] font-mono-num">
                    Showing {formatNumber(visibleOwnSales.length)} of {formatNumber(filteredOwnSales.length)} matching bills (
                    {formatNumber(allOwnDisplaySales.length)} loaded
                    {remoteCompletedSummary.totalCount !== null
                      ? ` · ${formatNumber(ownStats.allCount)} completed total`
                      : ''})
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {filteredOwnSales.length > visibleOwnSales.length && (
                      <>
                        <button
                          type="button"
                          onClick={() => setSalesRenderLimit((n) => n + 50)}
                          className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                        >
                          Show {Math.min(50, filteredOwnSales.length - visibleOwnSales.length)} more
                        </button>
                        <button
                          type="button"
                          onClick={() => setSalesRenderLimit(filteredOwnSales.length)}
                          className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                        >
                          Show all ({formatNumber(filteredOwnSales.length)})
                        </button>
                      </>
                    )}
                    {canLoadMoreStaffSales && (
                      <button
                        type="button"
                        disabled={loadingOlderSales}
                        onClick={() => void handleLoadOlderStaffSales()}
                        className="min-h-[34px] px-3 py-1 font-semibold text-[var(--cm-accent-text)] cm-surface border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                      >
                        {loadingOlderSales ? 'Loading...' : 'Load Older Bills'}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </section>
      </div>
    );
  }

  // 4. Website Orders (Authorized sales staff can view & mark Confirmed -> Out for Delivery -> Delivered)
  if (activeSection === 'website_orders') {
    if (!staffProfile.permissions.canAddSales) {
      return (
        <div className="cm-surface border rounded-xl p-6 text-center space-y-2">
          <h2 className="text-base font-semibold text-[var(--cm-text-primary)]">Website Orders Restricted</h2>
          <p className="text-sm text-[var(--cm-text-secondary)]">
            Your account does not currently have permission to view website orders. Contact your shop owner.
          </p>
        </div>
      );
    }
    return <WebsiteOrdersView readOnlyFinancialConfirmation={true} />;
  }

  // 5. Products & Stock (Read-only: Names, Selling Prices, Available Stock ONLY)
  if (!staffProfile.permissions.canViewStock) {
    return (
      <div className="cm-surface border rounded-xl p-6 text-center space-y-2">
        <h2 className="text-base font-semibold text-[var(--cm-text-primary)]">Stock View Restricted</h2>
        <p className="text-sm text-[var(--cm-text-secondary)]">
          Your account does not currently have permission to view product stock. Contact your shop owner.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-4">
      <section className="cm-surface border rounded-xl overflow-hidden">
        <div className="p-3 sm:p-4 border-b border-[var(--cm-border)] flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
          <div>
            <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
              Product Prices &amp; Stock ({formatNumber(filteredCatalog.length)})
            </h2>
            <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
              Selling prices in PKR and current stock counts.
            </p>
          </div>
          <div className="relative w-full sm:w-64">
            <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search product, category, location..."
              value={stockSearch}
              onChange={(e) => setStockSearch(e.target.value)}
              className="w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border cm-input rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
            />
          </div>
        </div>

        {filteredCatalog.length === 0 ? (
          <div className="p-6 text-center text-xs sm:text-sm text-[var(--cm-text-muted)]">
            No products match your search.
          </div>
        ) : (
          <>
            {/* Mobile Compact List */}
            <div className="md:hidden divide-y divide-[var(--cm-border)]">
              {visibleCatalog.map((item) => {
                const breakdown = formatStockBreakdown(item.currentStock, item);
                const defSale = getDefaultSaleUnit(item);
                const units = getAllowedSaleUnits(item);

                return (
                  <CompactExpandableRow
                    key={item.productId}
                    title={
                      <span>
                        {item.name}
                        {item.bottleSize && (
                          <span className="ml-1 text-[11px] font-mono-num text-[var(--cm-text-muted)]">
                            ({item.bottleSize})
                          </span>
                        )}
                      </span>
                    }
                    subtitle={`${item.categoryName}${item.brandName ? ` · ${item.brandName}` : ''}${item.storageLocation ? ` · ${item.storageLocation}` : ''}`}
                    rightPrimary={`${formatPKR(defSale.salePrice)}/${defSale.unitName}`}
                    rightSecondary={
                      <span className={item.currentStock > 0 ? 'text-[var(--cm-success)]' : 'text-[var(--cm-danger)]'}>
                        {breakdown.summaryText}
                      </span>
                    }
                    isExpanded={expandedStockId === item.productId}
                    onToggle={() =>
                      setExpandedStockId((cur) => (cur === item.productId ? null : item.productId))
                    }
                    expandedContent={
                      <div className="space-y-2 text-xs">
                        <div className="grid grid-cols-2 gap-2">
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Category:</span>{' '}
                            <span className="font-medium text-[var(--cm-text-primary)]">{item.categoryName}</span>
                          </div>
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Brand:</span>{' '}
                            <span className="font-medium text-[var(--cm-text-primary)]">{item.brandName || '—'}</span>
                          </div>
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Available Stock:</span>{' '}
                            <span className="font-mono-num font-semibold text-[var(--cm-text-primary)]">
                              {breakdown.summaryText}
                            </span>
                          </div>
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Status:</span>{' '}
                            <span
                              className={`font-semibold ${
                                item.currentStock > 0 ? 'text-[var(--cm-success)]' : 'text-[var(--cm-danger)]'
                              }`}
                            >
                              {item.currentStock > 0 ? 'In Stock' : 'Out of Stock'}
                            </span>
                          </div>
                        </div>
                        {units.length > 0 && (
                          <div className="pt-1 border-t border-[var(--cm-border)]">
                            <span className="text-[11px] font-medium text-[var(--cm-text-muted)] block mb-1">
                              Selling Rates (Retail / Wholesale)
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                              {units.map((u) => (
                                <span
                                  key={u.unitName}
                                  className="px-2 py-0.5 rounded bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] font-mono-num text-[11px] text-[var(--cm-text-primary)]"
                                >
                                  {u.unitName}: {formatPKR(u.salePrice)}
                                  {u.wholesalePrice > 0 && (
                                    <span className="text-[var(--cm-info)]">
                                      {' '}
                                      · W: {formatPKR(u.wholesalePrice)}
                                      {u.wholesaleMinQty ? ` (Min ${formatNumber(u.wholesaleMinQty)})` : ''}
                                      {u.wholesaleMultipleQty ? ` (×${formatNumber(u.wholesaleMultipleQty)})` : ''}
                                    </span>
                                  )}
                                </span>
                              ))}
                            </div>
                          </div>
                        )}
                        <ProductRelatedSuggestions
                          shopId={shopId || user?.uid || ''}
                          productId={item.productId}
                          catalog={searchableStaffItems}
                          onSelectProduct={(id) => setExpandedStockId(id)}
                        />
                      </div>
                    }
                  />
                );
              })}
            </div>

            {/* Desktop Dense Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                    <th className="py-2.5 px-3">Product Name</th>
                    <th className="py-2.5 px-3">Category · Brand</th>
                    <th className="py-2.5 px-3">Location</th>
                    <th className="py-2.5 px-3 text-right">Selling Prices</th>
                    <th className="py-2.5 px-3 text-right">Available Stock</th>
                    <th className="py-2.5 px-3">Availability</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                  {visibleCatalog.map((item) => {
                    const breakdown = formatStockBreakdown(item.currentStock, item);
                    const units = getAllowedSaleUnits(item);
                    const isStockExpanded = expandedStockId === item.productId;
                    return (
                      <Fragment key={item.productId}>
                        <tr className="hover:bg-[var(--cm-bg-hover)]">
                          <td className="py-2 px-3 font-medium text-[var(--cm-text-primary)]">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedStockId((cur) =>
                                  cur === item.productId ? null : item.productId
                                )
                              }
                              aria-expanded={isStockExpanded}
                              className="inline-flex items-center gap-1.5 text-left hover:text-[var(--cm-accent-text)] cursor-pointer"
                            >
                              {isStockExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5 text-[var(--cm-accent-text)] shrink-0" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-[var(--cm-text-muted)] shrink-0" />
                              )}
                              <span>{item.name}</span>
                              {item.bottleSize && (
                                <span className="text-[11px] font-mono-num text-[var(--cm-text-muted)]">
                                  ({item.bottleSize})
                                </span>
                              )}
                            </button>
                          </td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-text-secondary)]">
                            {item.categoryName} {item.brandName ? `· ${item.brandName}` : ''}
                          </td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-info)]">
                            {item.storageLocation || '—'}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-xs text-[var(--cm-text-primary)]">
                            {units.map((u) => (
                              <div key={u.unitName} className="whitespace-nowrap">
                                <span className="text-[var(--cm-text-muted)]">{u.unitName}:</span>{' '}
                                <span className="font-semibold">{formatPKR(u.salePrice)}</span>
                                {u.wholesalePrice > 0 && (
                                  <span className="text-[11px] text-[var(--cm-info)] ml-1.5">
                                    · W: {formatPKR(u.wholesalePrice)}
                                    {u.wholesaleMinQty ? ` Min ${formatNumber(u.wholesaleMinQty)}` : ''}
                                    {u.wholesaleMultipleQty ? ` ×${formatNumber(u.wholesaleMultipleQty)}` : ''}
                                  </span>
                                )}
                              </div>
                            ))}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-primary)] whitespace-nowrap">
                            <div>{breakdown.totalLabel}</div>
                            {breakdown.packageBreakdownText && (
                              <div className="text-[11px] text-[var(--cm-accent-text)]">
                                ({breakdown.packageBreakdownText})
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-xs font-semibold">
                            <span className={item.currentStock > 0 ? 'text-[var(--cm-success)]' : 'text-[var(--cm-danger)]'}>
                              {item.currentStock > 0 ? 'In Stock' : 'Out of Stock'}
                            </span>
                          </td>
                        </tr>
                        {isStockExpanded && (
                          <tr className="bg-[var(--cm-bg-subtle)]">
                            <td colSpan={6} className="px-4 py-3 text-xs">
                              <ProductRelatedSuggestions
                                shopId={shopId || user?.uid || ''}
                                productId={item.productId}
                                catalog={searchableStaffItems}
                                onSelectProduct={(id) => setExpandedStockId(id)}
                              />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {filteredCatalog.length > visibleCatalog.length && (
              <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[var(--cm-text-muted)] font-mono-num">
                  Showing {formatNumber(visibleCatalog.length)} of {formatNumber(filteredCatalog.length)} products
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCatalogRenderLimit((n) => n + 50)}
                    className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                  >
                    Show {Math.min(50, filteredCatalog.length - visibleCatalog.length)} more
                  </button>
                  <button
                    type="button"
                    onClick={() => setCatalogRenderLimit(filteredCatalog.length)}
                    className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    Show all ({formatNumber(filteredCatalog.length)})
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>
    </div>
  );
}
