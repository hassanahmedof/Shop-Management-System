import type {
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  InventoryBatch,
  OwnerWithdrawal,
  Product,
  Purchase,
  PurchaseReturn,
  Sale,
  SaleItem,
  SaleReturn,
  SaleType,
  ShopSettings,
  StockAdjustment,
  Supplier,
  SupplierCredit,
} from '../types/shop';
import {
  addDaysToIso,
  formatDateDDMMYYYY,
  formatMonthLabel,
  getKarachiDateIso,
  getMonthKey,
  getPreviousMonthKey,
  getProductStockStatus,
  roundMoney,
} from '../utils/formatters';
import {
  computeInventoryValuationSummary,
  getEffectiveBaseUnit,
  roundStockQty,
} from './packaging';

export interface DashboardSummary {
  todaySales: number;
  todayProfit: number;
  monthlySales: number;
  monthlyCogs: number;
  monthlyGrossProfit: number;
  monthlyExpenses: number;
  monthlyNetProfit: number;
  totalExpenses: number;
  totalProducts: number;
  totalStockQuantity: number;
  totalInventoryValue: number;
  lowStockProducts: Product[];
  outOfStockProducts: Product[];
  nearingExpiryProducts: Product[];
  expiredProducts: Product[];
  monthlyPurchases: number;
  totalPurchases: number;
  monthlyPurchaseReturns: number;
  totalPurchaseReturns: number;
  monthlyNetPurchases: number;
  netPurchases: number;
  totalCashRefundsFromSuppliers: number;
  availableSupplierCredits: number;
  totalSupplierPayables: number;
  monthlyOwnerWithdrawalsCost: number;
  totalOwnerWithdrawalsCost: number;
  monthlyDamagedExpiredMissingCost: number;
  totalDamagedExpiredMissingCost: number;
  overallRevenue: number;
  overallCogs: number;
  overallGrossProfit: number;
  overallNetProfit: number;
  retailSales: number;
  retailProfit: number;
  wholesaleSales: number;
  wholesaleProfit: number;
  todayRetailSales: number;
  todayWholesaleSales: number;
  totalCustomerReceivables: number;
  monthlyCustomerCollections: number;
  totalCustomerCollections: number;
  activeCreditCustomersCount: number;
  monthlySalesReturns: number;
  totalSalesReturns: number;
  monthlyDamagedReturnWriteOffCost: number;
  totalDamagedReturnWriteOffCost: number;
  availableCustomerCredits: number;
  totalCustomerCashRefunds: number;
}

export function getNetSaleAmount(s: Pick<Sale, 'totalAmount' | 'returnedAmount'>): number {
  return roundMoney(Math.max(0, (Number(s.totalAmount) || 0) - (Number(s.returnedAmount) || 0)));
}

export function getNetSaleCost(s: Pick<Sale, 'totalCost' | 'returnedCost'>): number {
  return roundMoney(Math.max(0, (Number(s.totalCost) || 0) - (Number(s.returnedCost) || 0)));
}

export function getNetSaleDamagedWriteOffCost(s: Pick<Sale, 'returnedDamagedCost'>): number {
  return roundMoney(Math.max(0, Number(s.returnedDamagedCost) || 0));
}

export function buildSaleIdsWithReturnDocs(salesReturns: SaleReturn[]): Set<string> {
  const ids = new Set<string>();
  for (const sr of salesReturns) {
    if (sr.saleId) ids.add(sr.saleId);
  }
  return ids;
}

export function getNetSaleProfit(
  s: Pick<Sale, 'totalAmount' | 'totalCost' | 'totalProfit' | 'returnedAmount' | 'returnedCost' | 'returnedProfit'>
): number {
  const gross =
    s.totalProfit !== undefined && Number.isFinite(Number(s.totalProfit))
      ? Number(s.totalProfit)
      : roundMoney((Number(s.totalAmount) || 0) - (Number(s.totalCost) || 0));
  return roundMoney(gross - (Number(s.returnedProfit) || 0));
}

export function getNetSaleQuantity(s: Pick<Sale, 'totalQuantity' | 'returnedQuantity'>): number {
  return roundStockQty(
    Math.max(0, (Number(s.totalQuantity) || 0) - (Number(s.returnedQuantity) || 0))
  );
}

export function getNetSaleItemStats(
  item: Pick<
    SaleItem,
    'quantity' | 'baseQuantity' | 'conversionFactor' | 'returnedBaseQty' | 'lineTotal' | 'returnedAmount' | 'lineCost'
  >
): {
  origBase: number;
  retBase: number;
  netBase: number;
  netLineTotal: number;
  netLineCost: number;
  netLineProfit: number;
} {
  const origBase = roundStockQty(
    Math.max(0, Number(item.baseQuantity ?? item.quantity * (item.conversionFactor || 1)) || 0)
  );
  const retBase = roundStockQty(
    Math.min(origBase, Math.max(0, Number(item.returnedBaseQty) || 0))
  );
  const netBase = roundStockQty(Math.max(0, origBase - retBase));
  const netLineTotal = roundMoney(
    Math.max(0, (Number(item.lineTotal) || 0) - (Number(item.returnedAmount) || 0))
  );
  const netLineCost =
    netBase <= 0
      ? 0
      : retBase <= 0
        ? roundMoney(Number(item.lineCost) || 0)
        : origBase > 0
          ? roundMoney((Number(item.lineCost) || 0) * (netBase / origBase))
          : 0;
  const netLineProfit = roundMoney(netLineTotal - netLineCost);
  return { origBase, retBase, netBase, netLineTotal, netLineCost, netLineProfit };
}

export function isWriteOffAdjustmentType(type: StockAdjustment['adjustmentType']): boolean {
  return type === 'damaged' || type === 'expired' || type === 'missing';
}

export function getStockAdjustmentWriteOffCost(
  adj: StockAdjustment,
  _productById?: Map<string, Product>
): number {
  if (!isWriteOffAdjustmentType(adj.adjustmentType)) return 0;

  const explicit = Number(adj.totalCost);
  if (Number.isFinite(explicit) && explicit >= 0) {
    return roundMoney(explicit);
  }

  if (Array.isArray(adj.batchAllocations) && adj.batchAllocations.length > 0) {
    let allocTotal = 0;
    for (const alloc of adj.batchAllocations) {
      const qty = Math.max(0, Number(alloc.consumedBaseQty) || 0);
      const unit = Math.max(0, Number(alloc.unitCostInBase) || 0);
      allocTotal = roundMoney(allocTotal + qty * unit);
    }
    if (allocTotal > 0) return allocTotal;
  }

  const baseQty = Math.max(0, Number(adj.baseQuantity ?? adj.quantity) || 0);
  const historicalUnit = Number(adj.unitCost);
  if (Number.isFinite(historicalUnit) && historicalUnit >= 0) {
    return roundMoney(baseQty * historicalUnit);
  }

  return 0;
}

export interface DashboardSummaryOptions {
  inventoryBatches?: InventoryBatch[];
  purchaseReturns?: PurchaseReturn[];
  supplierCredits?: SupplierCredit[];
  ownerWithdrawals?: OwnerWithdrawal[];
  stockAdjustments?: StockAdjustment[];
  suppliers?: Supplier[];
  customers?: Customer[];
  customerPayments?: CustomerPayment[];
  salesReturns?: SaleReturn[];
  customerCredits?: CustomerCredit[];
}

export function computeDashboardSummary(
  products: Product[],
  sales: Sale[],
  saleItems: SaleItem[],
  purchases: Purchase[],
  expenses: Expense[],
  settings: ShopSettings | null,
  options?: DashboardSummaryOptions
): DashboardSummary {
  const todayIso = getKarachiDateIso();
  const currentMonth = getMonthKey(todayIso);
  const expiryAlertDays = settings?.expiryAlertDays ?? 30;

  const inventoryBatches = options?.inventoryBatches || [];
  const purchaseReturns = options?.purchaseReturns || [];
  const supplierCredits = options?.supplierCredits || [];
  const ownerWithdrawals = options?.ownerWithdrawals || [];
  const stockAdjustments = options?.stockAdjustments || [];
  const suppliers = options?.suppliers || [];
  const customers = options?.customers || [];
  const customerPayments = options?.customerPayments || [];
  const salesReturnsOpt = options?.salesReturns;
  const customerCreditsOpt = options?.customerCredits;

  const activeSales = sales.filter((s) => s.status !== 'cancelled');
  const activeItems = saleItems.filter((i) => i.status !== 'cancelled');
  const activePurchases = purchases.filter((p) => p.status !== 'cancelled');

  let todaySales = 0;
  let todayProfit = 0;
  let todayRetailSales = 0;
  let todayWholesaleSales = 0;
  let monthlySales = 0;
  let monthlyCogs = 0;
  let overallRevenue = 0;
  let overallCogs = 0;
  let retailSales = 0;
  let retailProfit = 0;
  let wholesaleSales = 0;
  let wholesaleProfit = 0;
  let fallbackReceivables = 0;
  let fallbackTotalSalesReturns = 0;
  let fallbackMonthlySalesReturns = 0;
  let fallbackTotalDamagedReturnCost = 0;
  let fallbackMonthlyDamagedReturnCost = 0;
  let fallbackTotalCashRefunds = 0;
  const creditCustomerIdsFromSales = new Set<string>();

  const saleIdsWithReturnDocs = Array.isArray(salesReturnsOpt)
    ? buildSaleIdsWithReturnDocs(salesReturnsOpt)
    : new Set<string>();

  for (const s of activeSales) {
    const netAmount = getNetSaleAmount(s);
    const netProfit = getNetSaleProfit(s);
    const useLegacyReturnFallback = !saleIdsWithReturnDocs.has(s.id);
    const retAmount = useLegacyReturnFallback ? Math.max(0, Number(s.returnedAmount) || 0) : 0;
    const damagedCost = useLegacyReturnFallback ? getNetSaleDamagedWriteOffCost(s) : 0;
    const cashRefund = useLegacyReturnFallback ? Math.max(0, Number(s.cashRefunded) || 0) : 0;

    overallRevenue = roundMoney(overallRevenue + netAmount);
    fallbackTotalSalesReturns = roundMoney(fallbackTotalSalesReturns + retAmount);
    fallbackTotalDamagedReturnCost = roundMoney(fallbackTotalDamagedReturnCost + damagedCost);
    fallbackTotalCashRefunds = roundMoney(fallbackTotalCashRefunds + cashRefund);

    const channel: SaleType = s.saleType === 'wholesale' ? 'wholesale' : 'retail';
    if (channel === 'wholesale') {
      wholesaleSales = roundMoney(wholesaleSales + netAmount);
      wholesaleProfit = roundMoney(wholesaleProfit + netProfit);
    } else {
      retailSales = roundMoney(retailSales + netAmount);
      retailProfit = roundMoney(retailProfit + netProfit);
    }
    const due = Math.max(0, Number(s.balanceDue) || 0);
    if (due > 0) {
      fallbackReceivables = roundMoney(fallbackReceivables + due);
      if (s.customerId) creditCustomerIdsFromSales.add(s.customerId);
    }
    if (s.saleDate === todayIso) {
      todaySales = roundMoney(todaySales + netAmount);
      todayProfit = roundMoney(todayProfit + netProfit);
      if (channel === 'wholesale') {
        todayWholesaleSales = roundMoney(todayWholesaleSales + netAmount);
      } else {
        todayRetailSales = roundMoney(todayRetailSales + netAmount);
      }
    }
    if (getMonthKey(s.saleDate) === currentMonth) {
      monthlySales = roundMoney(monthlySales + netAmount);
      fallbackMonthlySalesReturns = roundMoney(fallbackMonthlySalesReturns + retAmount);
      fallbackMonthlyDamagedReturnCost = roundMoney(fallbackMonthlyDamagedReturnCost + damagedCost);
    }
  }

  for (const item of activeItems) {
    const { netLineCost } = getNetSaleItemStats(item);
    overallCogs = roundMoney(overallCogs + netLineCost);
    if (getMonthKey(item.saleDate) === currentMonth) {
      monthlyCogs = roundMoney(monthlyCogs + netLineCost);
    }
  }

  let monthlyExpenses = 0;
  let totalExpenses = 0;
  for (const e of expenses) {
    totalExpenses = roundMoney(totalExpenses + e.amount);
    if (getMonthKey(e.expenseDate) === currentMonth) {
      monthlyExpenses = roundMoney(monthlyExpenses + e.amount);
    }
  }

  let monthlyPurchases = 0;
  let totalPurchases = 0;
  let totalPurchaseBalanceDue = 0;
  for (const p of activePurchases) {
    totalPurchases = roundMoney(totalPurchases + p.totalAmount);
    totalPurchaseBalanceDue = roundMoney(totalPurchaseBalanceDue + (Number(p.balanceDue) || 0));
    if (getMonthKey(p.purchaseDate) === currentMonth) {
      monthlyPurchases = roundMoney(monthlyPurchases + p.totalAmount);
    }
  }

  let monthlyPurchaseReturns = 0;
  let totalPurchaseReturns = 0;
  let totalCashRefundsFromSuppliers = 0;
  for (const ret of purchaseReturns) {
    totalPurchaseReturns = roundMoney(totalPurchaseReturns + (Number(ret.totalReturnAmount) || 0));
    totalCashRefundsFromSuppliers = roundMoney(
      totalCashRefundsFromSuppliers + (Number(ret.cashRefundAmount) || 0)
    );
    if (getMonthKey(ret.returnDate) === currentMonth) {
      monthlyPurchaseReturns = roundMoney(
        monthlyPurchaseReturns + (Number(ret.totalReturnAmount) || 0)
      );
    }
  }

  const netPurchases = roundMoney(Math.max(0, totalPurchases - totalPurchaseReturns));
  const monthlyNetPurchases = roundMoney(Math.max(0, monthlyPurchases - monthlyPurchaseReturns));

  const availableSupplierCredits = supplierCredits.reduce(
    (acc, c) =>
      c.status !== 'exhausted' ? roundMoney(acc + Math.max(0, Number(c.remainingAmount) || 0)) : acc,
    0
  );

  const totalSupplierPayables =
    suppliers.length > 0
      ? suppliers.reduce(
          (acc, s) => roundMoney(acc + Math.max(0, Number(s.outstandingBalance) || 0)),
          0
        )
      : totalPurchaseBalanceDue;

  let monthlyOwnerWithdrawalsCost = 0;
  let totalOwnerWithdrawalsCost = 0;
  for (const w of ownerWithdrawals) {
    totalOwnerWithdrawalsCost = roundMoney(totalOwnerWithdrawalsCost + (Number(w.totalCost) || 0));
    if (getMonthKey(w.withdrawalDate) === currentMonth) {
      monthlyOwnerWithdrawalsCost = roundMoney(
        monthlyOwnerWithdrawalsCost + (Number(w.totalCost) || 0)
      );
    }
  }

  let monthlyDamagedExpiredMissingCost = 0;
  let totalDamagedExpiredMissingCost = 0;
  for (const adj of stockAdjustments) {
    const writeOffCost = getStockAdjustmentWriteOffCost(adj);
    if (writeOffCost <= 0) continue;
    totalDamagedExpiredMissingCost = roundMoney(totalDamagedExpiredMissingCost + writeOffCost);
    if (getMonthKey(adj.adjustmentDate) === currentMonth) {
      monthlyDamagedExpiredMissingCost = roundMoney(
        monthlyDamagedExpiredMissingCost + writeOffCost
      );
    }
  }

  let monthlySalesReturns = fallbackMonthlySalesReturns;
  let totalSalesReturns = fallbackTotalSalesReturns;
  let monthlyDamagedReturnWriteOffCost = fallbackMonthlyDamagedReturnCost;
  let totalDamagedReturnWriteOffCost = fallbackTotalDamagedReturnCost;
  let totalCustomerCashRefunds = fallbackTotalCashRefunds;

  if (Array.isArray(salesReturnsOpt) && salesReturnsOpt.length > 0) {
    for (const sr of salesReturnsOpt) {
      const retAmt = Math.max(0, Number(sr.totalReturnAmount) || 0);
      const dmgCost = Math.max(0, Number(sr.totalDamagedCost) || 0);
      const cashRef = Math.max(0, Number(sr.cashRefundAmount) || 0);
      totalSalesReturns = roundMoney(totalSalesReturns + retAmt);
      totalDamagedReturnWriteOffCost = roundMoney(totalDamagedReturnWriteOffCost + dmgCost);
      totalCustomerCashRefunds = roundMoney(totalCustomerCashRefunds + cashRef);
      if (getMonthKey(sr.returnDate) === currentMonth) {
        monthlySalesReturns = roundMoney(monthlySalesReturns + retAmt);
        monthlyDamagedReturnWriteOffCost = roundMoney(monthlyDamagedReturnWriteOffCost + dmgCost);
      }
    }
  }

  const availableCustomerCredits =
    Array.isArray(customerCreditsOpt) && customerCreditsOpt.length > 0
      ? customerCreditsOpt.reduce(
          (acc, c) =>
            c.status !== 'exhausted'
              ? roundMoney(acc + Math.max(0, Number(c.remainingAmount) || 0))
              : acc,
          0
        )
      : customers.reduce(
          (acc, c) => roundMoney(acc + Math.max(0, Number(c.creditBalance) || 0)),
          0
        );

  const monthlyGrossProfit = roundMoney(monthlySales - monthlyCogs);
  const monthlyNetProfit = roundMoney(
    monthlyGrossProfit -
      monthlyExpenses -
      monthlyDamagedExpiredMissingCost -
      monthlyDamagedReturnWriteOffCost
  );
  const overallGrossProfit = roundMoney(overallRevenue - overallCogs);
  const overallNetProfit = roundMoney(
    overallGrossProfit -
      totalExpenses -
      totalDamagedExpiredMissingCost -
      totalDamagedReturnWriteOffCost
  );

  const valuation = computeInventoryValuationSummary(products, inventoryBatches);
  const totalStockQuantity = valuation.totalBaseUnits;
  const totalInventoryValue = valuation.totalFifoCostValue;
  const lowStockProducts: Product[] = [];
  const outOfStockProducts: Product[] = [];
  const nearingExpiryProducts: Product[] = [];
  const expiredProducts: Product[] = [];

  for (const p of products) {
    const status = getProductStockStatus(p, todayIso, expiryAlertDays);
    if (status.isOutOfStock) outOfStockProducts.push(p);
    else if (status.isLowStock) lowStockProducts.push(p);

    if (status.isExpired) expiredProducts.push(p);
    else if (status.isNearingExpiry) nearingExpiryProducts.push(p);
  }

  const totalCustomerReceivables =
    customers.length > 0
      ? customers.reduce(
          (acc, c) => roundMoney(acc + Math.max(0, Number(c.outstandingBalance) || 0)),
          0
        )
      : fallbackReceivables;

  const activeCreditCustomersCount =
    customers.length > 0
      ? customers.filter((c) => Math.max(0, Number(c.outstandingBalance) || 0) > 0).length
      : creditCustomerIdsFromSales.size;

  let monthlyCustomerCollections = 0;
  let totalCustomerCollections = 0;
  for (const cp of customerPayments) {
    const amt = Math.max(0, Number(cp.amount) || 0);
    totalCustomerCollections = roundMoney(totalCustomerCollections + amt);
    if (getMonthKey(cp.paymentDate) === currentMonth) {
      monthlyCustomerCollections = roundMoney(monthlyCustomerCollections + amt);
    }
  }

  return {
    todaySales,
    todayProfit,
    monthlySales,
    monthlyCogs,
    monthlyGrossProfit,
    monthlyExpenses,
    monthlyNetProfit,
    totalExpenses,
    totalProducts: products.length,
    totalStockQuantity,
    totalInventoryValue,
    lowStockProducts,
    outOfStockProducts,
    nearingExpiryProducts,
    expiredProducts,
    monthlyPurchases,
    totalPurchases,
    monthlyPurchaseReturns,
    totalPurchaseReturns,
    monthlyNetPurchases,
    netPurchases,
    totalCashRefundsFromSuppliers,
    availableSupplierCredits,
    totalSupplierPayables,
    monthlyOwnerWithdrawalsCost,
    totalOwnerWithdrawalsCost,
    monthlyDamagedExpiredMissingCost,
    totalDamagedExpiredMissingCost,
    overallRevenue,
    overallCogs,
    overallGrossProfit,
    overallNetProfit,
    retailSales,
    retailProfit,
    wholesaleSales,
    wholesaleProfit,
    todayRetailSales,
    todayWholesaleSales,
    totalCustomerReceivables,
    monthlyCustomerCollections,
    totalCustomerCollections,
    activeCreditCustomersCount,
    monthlySalesReturns,
    totalSalesReturns,
    monthlyDamagedReturnWriteOffCost,
    totalDamagedReturnWriteOffCost,
    availableCustomerCredits,
    totalCustomerCashRefunds,
  };
}

export type SalesGranularity = 'daily' | 'weekly' | 'monthly' | 'yearly';

export interface SalesChartPoint {
  label: string;
  key: string;
  sales: number;
  cogs: number;
  grossProfit: number;
  expenses: number;
  netProfit: number;
}

function getIsoWeekKey(isoDate: string): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  const day = dt.getUTCDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  const monday = new Date(Date.UTC(y, m - 1, d + diffToMonday));
  return monday.toISOString().slice(0, 10);
}

export function buildSalesAndPnLSeries(
  sales: Sale[],
  expenses: Expense[],
  granularity: SalesGranularity,
  fromDate: string,
  toDate: string,
  stockAdjustments: StockAdjustment[] = [],
  _products?: Product[],
  salesReturns: SaleReturn[] = [],
  knownSaleIdsWithReturnDocs?: Set<string>
): SalesChartPoint[] {
  const activeSales = sales.filter(
    (s) => s.status !== 'cancelled' && (!fromDate || s.saleDate >= fromDate) && (!toDate || s.saleDate <= toDate)
  );
  const filteredExpenses = expenses.filter(
    (e) => (!fromDate || e.expenseDate >= fromDate) && (!toDate || e.expenseDate <= toDate)
  );
  const filteredWriteOffs = stockAdjustments.filter(
    (a) =>
      isWriteOffAdjustmentType(a.adjustmentType) &&
      (!fromDate || a.adjustmentDate >= fromDate) &&
      (!toDate || a.adjustmentDate <= toDate)
  );
  const saleIdsWithReturnDocs =
    knownSaleIdsWithReturnDocs ?? buildSaleIdsWithReturnDocs(salesReturns);
  const filteredDamagedReturns = salesReturns.filter(
    (r) =>
      (Number(r.totalDamagedCost) || 0) > 0 &&
      (!fromDate || r.returnDate >= fromDate) &&
      (!toDate || r.returnDate <= toDate)
  );

  const buckets = new Map<string, SalesChartPoint>();

  const getKeyAndLabel = (isoDate: string): { key: string; label: string } => {
    if (granularity === 'daily') {
      return { key: isoDate, label: formatDateDDMMYYYY(isoDate) };
    }
    if (granularity === 'weekly') {
      const wk = getIsoWeekKey(isoDate);
      return { key: wk, label: `Wk ${formatDateDDMMYYYY(wk)}` };
    }
    if (granularity === 'monthly') {
      const mk = isoDate.slice(0, 7);
      return { key: mk, label: formatMonthLabel(mk) };
    }
    const yr = isoDate.slice(0, 4);
    return { key: yr, label: yr };
  };

  for (const s of activeSales) {
    const { key, label } = getKeyAndLabel(s.saleDate);
    const cur = buckets.get(key) || {
      key,
      label,
      sales: 0,
      cogs: 0,
      grossProfit: 0,
      expenses: 0,
      netProfit: 0,
    };
    const netAmount = getNetSaleAmount(s);
    const netCost = getNetSaleCost(s);
    const fallbackDamaged = saleIdsWithReturnDocs.has(s.id) ? 0 : getNetSaleDamagedWriteOffCost(s);
    cur.sales = roundMoney(cur.sales + netAmount);
    cur.cogs = roundMoney(cur.cogs + netCost);
    cur.grossProfit = roundMoney(cur.sales - cur.cogs);
    cur.netProfit = roundMoney(cur.netProfit + (netAmount - netCost) - fallbackDamaged);
    buckets.set(key, cur);
  }

  for (const e of filteredExpenses) {
    const { key, label } = getKeyAndLabel(e.expenseDate);
    const cur = buckets.get(key) || {
      key,
      label,
      sales: 0,
      cogs: 0,
      grossProfit: 0,
      expenses: 0,
      netProfit: 0,
    };
    cur.expenses = roundMoney(cur.expenses + e.amount);
    cur.netProfit = roundMoney(cur.netProfit - e.amount);
    buckets.set(key, cur);
  }

  for (const adj of filteredWriteOffs) {
    const cost = getStockAdjustmentWriteOffCost(adj);
    if (cost <= 0) continue;
    const { key, label } = getKeyAndLabel(adj.adjustmentDate);
    const cur = buckets.get(key) || {
      key,
      label,
      sales: 0,
      cogs: 0,
      grossProfit: 0,
      expenses: 0,
      netProfit: 0,
    };
    cur.netProfit = roundMoney(cur.netProfit - cost);
    buckets.set(key, cur);
  }

  for (const sr of filteredDamagedReturns) {
    const cost = roundMoney(Math.max(0, Number(sr.totalDamagedCost) || 0));
    if (cost <= 0) continue;
    const { key, label } = getKeyAndLabel(sr.returnDate);
    const cur = buckets.get(key) || {
      key,
      label,
      sales: 0,
      cogs: 0,
      grossProfit: 0,
      expenses: 0,
      netProfit: 0,
    };
    cur.netProfit = roundMoney(cur.netProfit - cost);
    buckets.set(key, cur);
  }

  return Array.from(buckets.values()).sort((a, b) => a.key.localeCompare(b.key));
}

export function buildProfitTrendSeries(
  sales: Sale[],
  expenses: Expense[],
  granularity: 'daily' | 'monthly',
  fromDate: string,
  toDate: string,
  stockAdjustments: StockAdjustment[] = [],
  _products?: Product[],
  salesReturns: SaleReturn[] = [],
  knownSaleIdsWithReturnDocs?: Set<string>
): SalesChartPoint[] {
  const todayIso = getKarachiDateIso();
  let start = fromDate && /^\d{4}-\d{2}-\d{2}$/.test(fromDate) ? fromDate : addDaysToIso(todayIso, -29);
  let end = toDate && /^\d{4}-\d{2}-\d{2}$/.test(toDate) ? toDate : todayIso;
  if (start > end) {
    [start, end] = [end, start];
  }
  const saleIdsWithReturnDocs =
    knownSaleIdsWithReturnDocs ?? buildSaleIdsWithReturnDocs(salesReturns);

  if (granularity === 'daily') {
    const minStart = addDaysToIso(end, -365);
    if (start < minStart) start = minStart;

    const activeSales = sales.filter(
      (s) => s.status !== 'cancelled' && s.saleDate >= start && s.saleDate <= end
    );
    const filteredExpenses = expenses.filter(
      (e) => e.expenseDate >= start && e.expenseDate <= end
    );
    const filteredWriteOffs = stockAdjustments.filter(
      (a) =>
        isWriteOffAdjustmentType(a.adjustmentType) &&
        a.adjustmentDate >= start &&
        a.adjustmentDate <= end
    );
    const filteredDamagedReturns = salesReturns.filter(
      (r) => (Number(r.totalDamagedCost) || 0) > 0 && r.returnDate >= start && r.returnDate <= end
    );

    if (
      activeSales.length === 0 &&
      filteredExpenses.length === 0 &&
      filteredWriteOffs.length === 0 &&
      filteredDamagedReturns.length === 0
    ) {
      return [];
    }

    const buckets = new Map<string, SalesChartPoint>();
    let cursor = start;
    while (cursor <= end) {
      buckets.set(cursor, {
        key: cursor,
        label: formatDateDDMMYYYY(cursor),
        sales: 0,
        cogs: 0,
        grossProfit: 0,
        expenses: 0,
        netProfit: 0,
      });
      cursor = addDaysToIso(cursor, 1);
    }

    for (const s of activeSales) {
      const pt = buckets.get(s.saleDate);
      if (!pt) continue;
      const netAmount = getNetSaleAmount(s);
      const netCost = getNetSaleCost(s);
      const fallbackDamaged = saleIdsWithReturnDocs.has(s.id) ? 0 : getNetSaleDamagedWriteOffCost(s);
      pt.sales = roundMoney(pt.sales + netAmount);
      pt.cogs = roundMoney(pt.cogs + netCost);
      pt.grossProfit = roundMoney(pt.sales - pt.cogs);
      pt.netProfit = roundMoney(pt.netProfit + (netAmount - netCost) - fallbackDamaged);
    }

    for (const e of filteredExpenses) {
      const pt = buckets.get(e.expenseDate);
      if (!pt) continue;
      pt.expenses = roundMoney(pt.expenses + e.amount);
      pt.netProfit = roundMoney(pt.netProfit - e.amount);
    }

    for (const adj of filteredWriteOffs) {
      const cost = getStockAdjustmentWriteOffCost(adj);
      if (cost <= 0) continue;
      const pt = buckets.get(adj.adjustmentDate);
      if (!pt) continue;
      pt.netProfit = roundMoney(pt.netProfit - cost);
    }

    for (const sr of filteredDamagedReturns) {
      const cost = roundMoney(Math.max(0, Number(sr.totalDamagedCost) || 0));
      if (cost <= 0) continue;
      const pt = buckets.get(sr.returnDate);
      if (!pt) continue;
      pt.netProfit = roundMoney(pt.netProfit - cost);
    }

    return Array.from(buckets.values());
  }

  // Monthly continuous series (covers at least 6 months ending at end's month if selected range is narrower)
  const endMonth = getMonthKey(end);
  const selectedStartMonth = getMonthKey(start);
  let startMonth = selectedStartMonth;
  let sixMonthsBack = endMonth;
  for (let i = 0; i < 5; i += 1) {
    sixMonthsBack = getPreviousMonthKey(sixMonthsBack);
  }
  if (startMonth > sixMonthsBack) {
    startMonth = sixMonthsBack;
  }

  const activeSales = sales.filter((s) => {
    if (s.status === 'cancelled') return false;
    const mk = getMonthKey(s.saleDate);
    return mk >= startMonth && mk <= endMonth;
  });
  const filteredExpenses = expenses.filter((e) => {
    const mk = getMonthKey(e.expenseDate);
    return mk >= startMonth && mk <= endMonth;
  });
  const filteredWriteOffs = stockAdjustments.filter((a) => {
    if (!isWriteOffAdjustmentType(a.adjustmentType)) return false;
    const mk = getMonthKey(a.adjustmentDate);
    return mk >= startMonth && mk <= endMonth;
  });
  const filteredDamagedReturns = salesReturns.filter((r) => {
    if ((Number(r.totalDamagedCost) || 0) <= 0) return false;
    const mk = getMonthKey(r.returnDate);
    return mk >= startMonth && mk <= endMonth;
  });

  if (
    activeSales.length === 0 &&
    filteredExpenses.length === 0 &&
    filteredWriteOffs.length === 0 &&
    filteredDamagedReturns.length === 0
  ) {
    return [];
  }

  const monthKeys: string[] = [];
  let mCursor = endMonth;
  while (mCursor >= startMonth && monthKeys.length < 36) {
    monthKeys.push(mCursor);
    mCursor = getPreviousMonthKey(mCursor);
  }
  monthKeys.reverse();

  const buckets = new Map<string, SalesChartPoint>();
  for (const mk of monthKeys) {
    buckets.set(mk, {
      key: mk,
      label: formatMonthLabel(mk),
      sales: 0,
      cogs: 0,
      grossProfit: 0,
      expenses: 0,
      netProfit: 0,
    });
  }

  for (const s of activeSales) {
    const pt = buckets.get(getMonthKey(s.saleDate));
    if (!pt) continue;
    const netAmount = getNetSaleAmount(s);
    const netCost = getNetSaleCost(s);
    const fallbackDamaged = saleIdsWithReturnDocs.has(s.id) ? 0 : getNetSaleDamagedWriteOffCost(s);
    pt.sales = roundMoney(pt.sales + netAmount);
    pt.cogs = roundMoney(pt.cogs + netCost);
    pt.grossProfit = roundMoney(pt.sales - pt.cogs);
    pt.netProfit = roundMoney(pt.netProfit + (netAmount - netCost) - fallbackDamaged);
  }

  for (const e of filteredExpenses) {
    const pt = buckets.get(getMonthKey(e.expenseDate));
    if (!pt) continue;
    pt.expenses = roundMoney(pt.expenses + e.amount);
    pt.netProfit = roundMoney(pt.netProfit - e.amount);
  }

  for (const adj of filteredWriteOffs) {
    const cost = getStockAdjustmentWriteOffCost(adj);
    if (cost <= 0) continue;
    const pt = buckets.get(getMonthKey(adj.adjustmentDate));
    if (!pt) continue;
    pt.netProfit = roundMoney(pt.netProfit - cost);
  }

  for (const sr of filteredDamagedReturns) {
    const cost = roundMoney(Math.max(0, Number(sr.totalDamagedCost) || 0));
    if (cost <= 0) continue;
    const pt = buckets.get(getMonthKey(sr.returnDate));
    if (!pt) continue;
    pt.netProfit = roundMoney(pt.netProfit - cost);
  }

  return Array.from(buckets.values());
}

export interface PeriodComparison {
  currentLabel: string;
  previousLabel: string;
  currentSales: number;
  previousSales: number;
  currentProfit: number;
  previousProfit: number;
  currentGrossProfit: number;
  previousGrossProfit: number;
  currentExpenses: number;
  previousExpenses: number;
  currentPurchases: number;
  previousPurchases: number;
  currentUnitsSold: number;
  previousUnitsSold: number;
  revenueGrowthPct: number | null;
  profitGrowthPct: number | null;
  expenseGrowthPct: number | null;
}

export function calcGrowthPct(current: number, previous: number): number | null {
  if (previous === 0) {
    return current === 0 ? 0 : null;
  }
  return Math.round(((current - previous) / Math.abs(previous)) * 1000) / 10;
}

export function computeMonthlyComparison(
  sales: Sale[],
  purchases: Purchase[],
  expenses: Expense[],
  monthKey?: string,
  stockAdjustments: StockAdjustment[] = [],
  _products?: Product[],
  salesReturns: SaleReturn[] = [],
  knownSaleIdsWithReturnDocs?: Set<string>
): PeriodComparison {
  const curMonth = monthKey || getMonthKey(getKarachiDateIso());
  const prevMonth = getPreviousMonthKey(curMonth);

  const activeSales = sales.filter((s) => s.status !== 'cancelled');
  const activePurchases = purchases.filter((p) => p.status !== 'cancelled');
  const saleIdsWithReturnDocs =
    knownSaleIdsWithReturnDocs ?? buildSaleIdsWithReturnDocs(salesReturns);

  const sumForMonth = (mk: string) => {
    let totalSales = 0;
    let totalCogs = 0;
    let unitsSold = 0;
    let totalWriteOffs = 0;
    for (const s of activeSales) {
      if (getMonthKey(s.saleDate) === mk) {
        totalSales = roundMoney(totalSales + getNetSaleAmount(s));
        totalCogs = roundMoney(totalCogs + getNetSaleCost(s));
        unitsSold = roundStockQty(unitsSold + getNetSaleQuantity(s));
        if (!saleIdsWithReturnDocs.has(s.id)) {
          totalWriteOffs = roundMoney(totalWriteOffs + getNetSaleDamagedWriteOffCost(s));
        }
      }
    }
    let totalExpenses = 0;
    for (const e of expenses) {
      if (getMonthKey(e.expenseDate) === mk) {
        totalExpenses = roundMoney(totalExpenses + e.amount);
      }
    }
    let totalPurchases = 0;
    for (const p of activePurchases) {
      if (getMonthKey(p.purchaseDate) === mk) {
        totalPurchases = roundMoney(totalPurchases + p.totalAmount);
      }
    }
    for (const adj of stockAdjustments) {
      if (getMonthKey(adj.adjustmentDate) === mk) {
        totalWriteOffs = roundMoney(totalWriteOffs + getStockAdjustmentWriteOffCost(adj));
      }
    }
    for (const sr of salesReturns) {
      if (getMonthKey(sr.returnDate) === mk) {
        totalWriteOffs = roundMoney(
          totalWriteOffs + Math.max(0, Number(sr.totalDamagedCost) || 0)
        );
      }
    }
    const grossProfit = roundMoney(totalSales - totalCogs);
    const netProfit = roundMoney(grossProfit - totalExpenses - totalWriteOffs);
    return { totalSales, grossProfit, netProfit, totalExpenses, totalPurchases, unitsSold };
  };

  const cur = sumForMonth(curMonth);
  const prev = sumForMonth(prevMonth);

  return {
    currentLabel: formatMonthLabel(curMonth),
    previousLabel: formatMonthLabel(prevMonth),
    currentSales: cur.totalSales,
    previousSales: prev.totalSales,
    currentGrossProfit: cur.grossProfit,
    previousGrossProfit: prev.grossProfit,
    currentProfit: cur.netProfit,
    previousProfit: prev.netProfit,
    currentExpenses: cur.totalExpenses,
    previousExpenses: prev.totalExpenses,
    currentPurchases: cur.totalPurchases,
    previousPurchases: prev.totalPurchases,
    currentUnitsSold: cur.unitsSold,
    previousUnitsSold: prev.unitsSold,
    revenueGrowthPct: calcGrowthPct(cur.totalSales, prev.totalSales),
    profitGrowthPct: calcGrowthPct(cur.netProfit, prev.netProfit),
    expenseGrowthPct: calcGrowthPct(cur.totalExpenses, prev.totalExpenses),
  };
}

export function computeYearlyComparison(
  sales: Sale[],
  purchases: Purchase[],
  expenses: Expense[],
  yearStr?: string,
  stockAdjustments: StockAdjustment[] = [],
  _products?: Product[],
  salesReturns: SaleReturn[] = [],
  knownSaleIdsWithReturnDocs?: Set<string>
): PeriodComparison {
  const curYear = yearStr || getKarachiDateIso().slice(0, 4);
  const prevYear = String(Number(curYear) - 1);

  const activeSales = sales.filter((s) => s.status !== 'cancelled');
  const activePurchases = purchases.filter((p) => p.status !== 'cancelled');
  const saleIdsWithReturnDocs =
    knownSaleIdsWithReturnDocs ?? buildSaleIdsWithReturnDocs(salesReturns);

  const sumForYear = (yr: string) => {
    let totalSales = 0;
    let totalCogs = 0;
    let unitsSold = 0;
    let totalWriteOffs = 0;
    for (const s of activeSales) {
      if (s.saleDate.slice(0, 4) === yr) {
        totalSales = roundMoney(totalSales + getNetSaleAmount(s));
        totalCogs = roundMoney(totalCogs + getNetSaleCost(s));
        unitsSold = roundStockQty(unitsSold + getNetSaleQuantity(s));
        if (!saleIdsWithReturnDocs.has(s.id)) {
          totalWriteOffs = roundMoney(totalWriteOffs + getNetSaleDamagedWriteOffCost(s));
        }
      }
    }
    let totalExpenses = 0;
    for (const e of expenses) {
      if (e.expenseDate.slice(0, 4) === yr) {
        totalExpenses = roundMoney(totalExpenses + e.amount);
      }
    }
    let totalPurchases = 0;
    for (const p of activePurchases) {
      if (p.purchaseDate.slice(0, 4) === yr) {
        totalPurchases = roundMoney(totalPurchases + p.totalAmount);
      }
    }
    for (const adj of stockAdjustments) {
      if (adj.adjustmentDate.slice(0, 4) === yr) {
        totalWriteOffs = roundMoney(totalWriteOffs + getStockAdjustmentWriteOffCost(adj));
      }
    }
    for (const sr of salesReturns) {
      if (sr.returnDate.slice(0, 4) === yr) {
        totalWriteOffs = roundMoney(
          totalWriteOffs + Math.max(0, Number(sr.totalDamagedCost) || 0)
        );
      }
    }
    const grossProfit = roundMoney(totalSales - totalCogs);
    const netProfit = roundMoney(grossProfit - totalExpenses - totalWriteOffs);
    return { totalSales, grossProfit, netProfit, totalExpenses, totalPurchases, unitsSold };
  };

  const cur = sumForYear(curYear);
  const prev = sumForYear(prevYear);

  return {
    currentLabel: curYear,
    previousLabel: prevYear,
    currentSales: cur.totalSales,
    previousSales: prev.totalSales,
    currentGrossProfit: cur.grossProfit,
    previousGrossProfit: prev.grossProfit,
    currentProfit: cur.netProfit,
    previousProfit: prev.netProfit,
    currentExpenses: cur.totalExpenses,
    previousExpenses: prev.totalExpenses,
    currentPurchases: cur.totalPurchases,
    previousPurchases: prev.totalPurchases,
    currentUnitsSold: cur.unitsSold,
    previousUnitsSold: prev.unitsSold,
    revenueGrowthPct: calcGrowthPct(cur.totalSales, prev.totalSales),
    profitGrowthPct: calcGrowthPct(cur.netProfit, prev.netProfit),
    expenseGrowthPct: calcGrowthPct(cur.totalExpenses, prev.totalExpenses),
  };
}

export interface ProductPerformanceRow {
  productId: string;
  productName: string;
  categoryId: string;
  categoryName: string;
  brandId: string;
  brandName: string;
  currentStock: number;
  unit: string;
  quantitySold: number;
  revenue: number;
  cost: number;
  grossProfit: number;
  profitMarginPct: number;
  catalogMarginPct: number;
  previousPeriodQty: number;
  qtyChange: number;
}

export interface CategoryOrBrandPerformance {
  id: string;
  name: string;
  quantitySold: number;
  revenue: number;
  cost: number;
  grossProfit: number;
  profitMarginPct: number;
}

export function computeProductPerformance(
  products: Product[],
  saleItems: SaleItem[],
  filters: {
    fromDate?: string;
    toDate?: string;
    categoryId?: string;
    brandId?: string;
    productId?: string;
    supplierId?: string;
    saleType?: '' | SaleType;
  }
): {
  rows: ProductPerformanceRow[];
  topByQuantity: ProductPerformanceRow[];
  topByRevenue: ProductPerformanceRow[];
  topByProfit: ProductPerformanceRow[];
  highestMargin: ProductPerformanceRow[];
  slowMoving: ProductPerformanceRow[];
  noSales: ProductPerformanceRow[];
  decliningSales: ProductPerformanceRow[];
  bestCategories: CategoryOrBrandPerformance[];
  bestBrands: CategoryOrBrandPerformance[];
} {
  const todayIso = getKarachiDateIso();
  const toDate = filters.toDate || todayIso;
  const fromDate = filters.fromDate || addDaysToIso(toDate, -29);

  // Calculate equal-length prior period for declining sales comparison
  const spanDays = Math.max(
    1,
    Math.round((Date.parse(`${toDate}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86400000) + 1
  );
  const prevToDate = addDaysToIso(fromDate, -1);
  const prevFromDate = addDaysToIso(prevToDate, -(spanDays - 1));

  const productMap = new Map<string, Product>();
  for (const p of products) {
    productMap.set(p.id, p);
  }

  const filteredProducts = products.filter((p) => {
    if (filters.productId && p.id !== filters.productId) return false;
    if (filters.categoryId && p.categoryId !== filters.categoryId) return false;
    if (filters.brandId && p.brandId !== filters.brandId) return false;
    if (filters.supplierId && p.supplierId !== filters.supplierId) return false;
    return true;
  });

  const hasSupplierFilter = Boolean(filters.supplierId);
  const supplierProductIds = hasSupplierFilter
    ? new Set(filteredProducts.map((p) => p.id))
    : null;

  const activeItems = saleItems.filter((i) => i.status !== 'cancelled');

  const aggMap = new Map<string, ProductPerformanceRow>();
  for (const p of filteredProducts) {
    aggMap.set(p.id, {
      productId: p.id,
      productName: p.name,
      categoryId: p.categoryId,
      categoryName: p.categoryName,
      brandId: p.brandId,
      brandName: p.brandName,
      currentStock: p.currentStock,
      unit: getEffectiveBaseUnit(p),
      quantitySold: 0,
      revenue: 0,
      cost: 0,
      grossProfit: 0,
      profitMarginPct: 0,
      catalogMarginPct: p.profitMarginPct,
      previousPeriodQty: 0,
      qtyChange: 0,
    });
  }

  for (const item of activeItems) {
    if (filters.saleType && (item.saleType || 'retail') !== filters.saleType) continue;
    const currentProduct = productMap.get(item.productId);
    const effectiveCategoryId = currentProduct?.categoryId ?? item.categoryId;
    if (filters.productId && item.productId !== filters.productId) continue;
    if (filters.categoryId && effectiveCategoryId !== filters.categoryId) continue;
    if (filters.brandId && (currentProduct?.brandId ?? item.brandId) !== filters.brandId) continue;
    if (supplierProductIds && !supplierProductIds.has(item.productId)) continue;

    let row = aggMap.get(item.productId);
    if (!row) {
      row = {
        productId: item.productId,
        productName: item.productName,
        categoryId: item.categoryId,
        categoryName: item.categoryName,
        brandId: item.brandId,
        brandName: item.brandName,
        currentStock: 0,
        unit: 'Unit',
        quantitySold: 0,
        revenue: 0,
        cost: 0,
        grossProfit: 0,
        profitMarginPct: 0,
        catalogMarginPct: 0,
        previousPeriodQty: 0,
        qtyChange: 0,
      };
      aggMap.set(item.productId, row);
    }

    const { netBase, netLineTotal, netLineCost } = getNetSaleItemStats(item);
    if (item.saleDate >= fromDate && item.saleDate <= toDate) {
      row.quantitySold = roundStockQty(row.quantitySold + netBase);
      row.revenue = roundMoney(row.revenue + netLineTotal);
      row.cost = roundMoney(row.cost + netLineCost);
      row.grossProfit = roundMoney(row.revenue - row.cost);
      row.profitMarginPct = row.revenue > 0 ? Math.round((row.grossProfit / row.revenue) * 10000) / 100 : 0;
    } else if (item.saleDate >= prevFromDate && item.saleDate <= prevToDate) {
      row.previousPeriodQty = roundStockQty(row.previousPeriodQty + netBase);
    }
  }

  const rows = Array.from(aggMap.values()).map((r) => ({
    ...r,
    qtyChange: r.quantitySold - r.previousPeriodQty,
    profitMarginPct:
      r.revenue > 0 ? Math.round((r.grossProfit / r.revenue) * 10000) / 100 : r.catalogMarginPct,
  }));

  const soldRows = rows.filter((r) => r.quantitySold > 0);
  const topByQuantity = [...soldRows].sort((a, b) => b.quantitySold - a.quantitySold).slice(0, 10);
  const topByRevenue = [...soldRows].sort((a, b) => b.revenue - a.revenue).slice(0, 10);
  const topByProfit = [...soldRows].sort((a, b) => b.grossProfit - a.grossProfit).slice(0, 10);
  const highestMargin = [...rows]
    .filter((r) => r.revenue > 0 || r.catalogMarginPct > 0)
    .sort((a, b) => b.profitMarginPct - a.profitMarginPct)
    .slice(0, 10);

  const slowMoving = [...soldRows]
    .sort((a, b) => a.quantitySold - b.quantitySold)
    .slice(0, 10);
  const noSales = rows.filter((r) => r.quantitySold === 0);
  const decliningSales = rows
    .filter((r) => r.previousPeriodQty > 0 && r.quantitySold < r.previousPeriodQty)
    .sort((a, b) => a.qtyChange - b.qtyChange);

  const catMap = new Map<string, CategoryOrBrandPerformance>();
  const brandMap = new Map<string, CategoryOrBrandPerformance>();

  for (const r of soldRows) {
    const cKey = r.categoryId || r.categoryName || 'uncategorized';
    const cCur = catMap.get(cKey) || {
      id: cKey,
      name: r.categoryName || 'Uncategorized',
      quantitySold: 0,
      revenue: 0,
      cost: 0,
      grossProfit: 0,
      profitMarginPct: 0,
    };
    cCur.quantitySold += r.quantitySold;
    cCur.revenue = roundMoney(cCur.revenue + r.revenue);
    cCur.cost = roundMoney(cCur.cost + r.cost);
    cCur.grossProfit = roundMoney(cCur.revenue - cCur.cost);
    cCur.profitMarginPct = cCur.revenue > 0 ? Math.round((cCur.grossProfit / cCur.revenue) * 10000) / 100 : 0;
    catMap.set(cKey, cCur);

    const bKey = r.brandId || r.brandName || 'unbranded';
    const bCur = brandMap.get(bKey) || {
      id: bKey,
      name: r.brandName || 'Unbranded',
      quantitySold: 0,
      revenue: 0,
      cost: 0,
      grossProfit: 0,
      profitMarginPct: 0,
    };
    bCur.quantitySold += r.quantitySold;
    bCur.revenue = roundMoney(bCur.revenue + r.revenue);
    bCur.cost = roundMoney(bCur.cost + r.cost);
    bCur.grossProfit = roundMoney(bCur.revenue - bCur.cost);
    bCur.profitMarginPct = bCur.revenue > 0 ? Math.round((bCur.grossProfit / bCur.revenue) * 10000) / 100 : 0;
    brandMap.set(bKey, bCur);
  }

  return {
    rows: rows.sort((a, b) => b.revenue - a.revenue),
    topByQuantity,
    topByRevenue,
    topByProfit,
    highestMargin,
    slowMoving,
    noSales,
    decliningSales,
    bestCategories: Array.from(catMap.values()).sort((a, b) => b.revenue - a.revenue),
    bestBrands: Array.from(brandMap.values()).sort((a, b) => b.revenue - a.revenue),
  };
}
