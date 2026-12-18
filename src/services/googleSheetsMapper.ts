import type { Timestamp } from 'firebase/firestore';
import type { SheetCellValue, SheetSyncPayload, SheetTabName } from '../../shared/googleSheetsSchema';
import type {
  Brand,
  Category,
  Customer,
  CustomerCredit,
  CustomerPayment,
  Expense,
  Product,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  SaleReturn,
  StaffMember,
  StockAdjustment,
  StockMovement,
  Supplier,
} from '../types/shop';
import {
  calcGrowthPct,
  getNetSaleAmount,
  getNetSaleCost,
  getNetSaleDamagedWriteOffCost,
  getNetSaleItemStats,
  getNetSaleQuantity,
  getStockAdjustmentWriteOffCost,
  isWriteOffAdjustmentType,
} from '../utils/analytics';
import {
  formatDateDDMMYYYY,
  formatDateTimeKarachi,
  getKarachiDateIso,
  getMonthKey,
  getPreviousMonthKey,
  roundMoney,
} from '../utils/formatters';
import { formatSaleSellerLabel, getSaleSellerKey } from '../utils/sellerAttribution';
import { getEffectiveBaseUnit, roundStockQty } from '../utils/packaging';

export interface ShopSnapshotData {
  products: Product[];
  sales: Sale[];
  saleItems: SaleItem[];
  salesReturns?: SaleReturn[];
  customerCredits?: CustomerCredit[];
  purchases: Purchase[];
  purchaseItems: PurchaseItem[];
  expenses: Expense[];
  stockMovements: StockMovement[];
  stockAdjustments: StockAdjustment[];
  suppliers: Supplier[];
  customers?: Customer[];
  customerPayments?: CustomerPayment[];
  categories: Category[];
  brands: Brand[];
  staffMembers: StaffMember[];
}

function formatTsDate(ts?: Timestamp): string {
  if (!ts) return '';
  try {
    const d = typeof ts.toDate === 'function' ? ts.toDate() : new Date(ts.seconds * 1000);
    return formatDateDDMMYYYY(getKarachiDateIso(d));
  } catch {
    return '';
  }
}

function formatTsDateTime(ts?: Timestamp): string {
  if (!ts) return '';
  try {
    return formatDateTimeKarachi(ts);
  } catch {
    return '';
  }
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

function formatMovementTypeLabel(type: StockMovement['movementType']): string {
  switch (type) {
    case 'sale':
      return 'Sale';
    case 'sale_edit':
      return 'Sale Edit';
    case 'sale_cancel':
      return 'Sale Cancelled';
    case 'sale_return':
      return 'Sale Return (Saleable)';
    case 'sale_return_damaged':
      return 'Sale Return (Damaged)';
    case 'purchase':
      return 'Purchase';
    case 'purchase_cancel':
      return 'Purchase Cancelled';
    case 'purchase_return':
      return 'Purchase Return';
    case 'owner_withdrawal':
      return 'Owner Personal Use';
    case 'adjustment_add':
      return 'Adjustment (Add)';
    case 'adjustment_reduce':
      return 'Adjustment (Reduce)';
    case 'adjustment_damaged':
      return 'Adjustment (Damaged)';
    case 'adjustment_expired':
      return 'Adjustment (Expired)';
    case 'adjustment_missing':
      return 'Adjustment (Missing)';
    case 'initial_stock':
      return 'Initial Stock';
    default:
      return type;
  }
}

export function mapProductsRows(products: Product[]): SheetCellValue[][] {
  return [...products]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => [
      p.id,
      p.name,
      p.categoryName || '',
      p.brandName || '',
      roundMoney(p.purchasePrice),
      roundMoney(p.salePrice),
      roundMoney(p.wholesalePrice),
      p.currentStock,
      p.minStockLevel,
      p.maxStockLevel,
      getEffectiveBaseUnit(p),
      p.supplierName || '',
      p.expiryDate ? formatDateDDMMYYYY(p.expiryDate) : '',
      roundMoney(p.profitMarginPct),
      formatTsDate(p.createdAt),
      formatTsDateTime(p.updatedAt),
      p.image || '',
    ]);
}

export function mapInventoryRows(products: Product[]): SheetCellValue[][] {
  return [...products]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((p) => [
      p.id,
      p.name,
      p.categoryName || '',
      p.brandName || '',
      p.currentStock,
      p.minStockLevel,
      p.maxStockLevel,
      roundMoney(p.purchasePrice),
      roundMoney(p.currentStock * p.purchasePrice),
      formatTsDateTime(p.updatedAt),
    ]);
}

export function mapSalesRows(sales: Sale[]): SheetCellValue[][] {
  return [...sales]
    .sort((a, b) => a.saleDate.localeCompare(b.saleDate) || a.saleNumber.localeCompare(b.saleNumber))
    .map((s) => {
      const isCancelled = s.status === 'cancelled';
      const amountPaid = roundMoney(s.amountPaid ?? (isCancelled ? 0 : s.totalAmount));
      const balanceDue = roundMoney(s.balanceDue ?? 0);
      const payStatus = isCancelled
        ? 'Cancelled'
        : s.paymentStatus === 'unpaid'
        ? 'Unpaid'
        : s.paymentStatus === 'partial'
        ? 'Partial'
        : 'Paid';

      return [
        s.id,
        formatDateDDMMYYYY(s.saleDate),
        formatSaleSellerLabel(s),
        getNetSaleAmount(s),
        s.paymentMethod,
        getNetSaleQuantity(s),
        s.notes || '',
        isCancelled ? 'Cancelled' : 'Completed',
        formatTsDateTime(s.createdAt) || s.saleDateTime || formatDateDDMMYYYY(s.saleDate),
        s.customerWhatsapp || '',
        s.saleType === 'wholesale' ? 'Wholesale' : 'Retail',
        s.customerName || '',
        amountPaid,
        balanceDue,
        payStatus,
      ];
    });
}

export function mapSalesDetailsRows(saleItems: SaleItem[], sales: Sale[]): SheetCellValue[][] {
  const saleStaffMap = new Map<string, string>();
  const saleRoleMap = new Map<string, Sale['recordedByRole']>();
  const saleStatusMap = new Map<string, Sale['status']>();
  const saleTypeMap = new Map<string, Sale['saleType']>();
  for (const s of sales) {
    saleStaffMap.set(s.id, formatSaleSellerLabel(s));
    saleRoleMap.set(s.id, s.recordedByRole);
    saleStatusMap.set(s.id, s.status);
    saleTypeMap.set(s.id, s.saleType);
  }

  return [...saleItems]
    .sort((a, b) => a.saleDate.localeCompare(b.saleDate) || a.saleId.localeCompare(b.saleId))
    .map((item) => {
      const isCancelled =
        item.status === 'cancelled' || saleStatusMap.get(item.saleId) === 'cancelled';
      const parentLabel = saleStaffMap.get(item.saleId);
      const sellerLabel =
        parentLabel ||
        formatSaleSellerLabel({
          staffId: item.staffId,
          staffName: item.staffName,
          recordedByRole: saleRoleMap.get(item.saleId),
        });
      const effectiveSaleType = item.saleType || saleTypeMap.get(item.saleId) || 'retail';
      const stats = getNetSaleItemStats(item);
      const displayQty =
        (Number(item.returnedBaseQty) || 0) > 0
          ? roundStockQty(stats.netBase / (item.conversionFactor || 1))
          : (item.unitQuantity ?? item.quantity);
      return [
        item.id,
        item.saleId,
        formatDateDDMMYYYY(item.saleDate),
        item.unitName ? `${item.productName} (${item.unitName})` : item.productName,
        item.productId,
        displayQty,
        roundMoney(item.salePricePerUnit),
        roundMoney(item.purchasePriceAtSale),
        stats.netLineTotal,
        stats.netLineProfit,
        sellerLabel,
        isCancelled ? 'Cancelled' : 'Completed',
        effectiveSaleType === 'wholesale' ? 'Wholesale' : 'Retail',
      ];
    });
}

export function mapPurchasesRows(purchases: Purchase[]): SheetCellValue[][] {
  return [...purchases]
    .sort(
      (a, b) =>
        a.purchaseDate.localeCompare(b.purchaseDate) ||
        a.purchaseNumber.localeCompare(b.purchaseNumber)
    )
    .map((p) => [
      p.id,
      formatDateDDMMYYYY(p.purchaseDate),
      p.supplierName || '',
      roundMoney(p.totalAmount),
      roundMoney(p.amountPaid),
      roundMoney(p.balanceDue),
      p.paymentMethod,
      p.notes || '',
      p.status === 'cancelled' ? 'Cancelled' : 'Completed',
    ]);
}

export function mapPurchaseDetailsRows(purchaseItems: PurchaseItem[]): SheetCellValue[][] {
  return [...purchaseItems]
    .sort(
      (a, b) =>
        a.purchaseDate.localeCompare(b.purchaseDate) || a.purchaseId.localeCompare(b.purchaseId)
    )
    .map((item) => [
      item.id,
      item.purchaseId,
      formatDateDDMMYYYY(item.purchaseDate),
      item.unitName ? `${item.productName} (${item.unitName})` : item.productName,
      item.productId,
      item.unitQuantity ?? item.quantity,
      roundMoney(item.purchasePricePerUnit),
      roundMoney(item.lineTotal),
    ]);
}

export function mapExpensesRows(expenses: Expense[]): SheetCellValue[][] {
  return [...expenses]
    .sort((a, b) => a.expenseDate.localeCompare(b.expenseDate))
    .map((e) => [
      e.id,
      formatDateDDMMYYYY(e.expenseDate),
      e.title,
      e.categoryName || '',
      roundMoney(e.amount),
      e.paymentMethod,
      e.notes || '',
      formatTsDateTime(e.createdAt) || formatDateDDMMYYYY(e.expenseDate),
      'Active',
    ]);
}

export function mapStockMovementsRows(stockMovements: StockMovement[]): SheetCellValue[][] {
  return [...stockMovements]
    .sort((a, b) => a.movementDate.localeCompare(b.movementDate))
    .map((m) => [
      m.id,
      formatDateDDMMYYYY(m.movementDate),
      m.productId,
      m.productName,
      formatMovementTypeLabel(m.movementType),
      m.quantityChange > 0 ? m.quantityChange : 0,
      m.quantityChange < 0 ? Math.abs(m.quantityChange) : 0,
      m.previousStock,
      m.newStock,
      m.notes || '',
      m.referenceId || '',
    ]);
}

export function mapStockAdjustmentsRows(stockAdjustments: StockAdjustment[]): SheetCellValue[][] {
  return [...stockAdjustments]
    .sort((a, b) => a.adjustmentDate.localeCompare(b.adjustmentDate))
    .map((a) => [
      a.id,
      formatDateDDMMYYYY(a.adjustmentDate),
      a.productName,
      a.adjustmentType,
      a.quantity,
      a.reason || '',
      a.notes || '',
    ]);
}

export function mapSuppliersRows(suppliers: Supplier[]): SheetCellValue[][] {
  return [...suppliers]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((s) => [
      s.id,
      s.name,
      '',
      s.phone || '',
      s.address || '',
      roundMoney(s.totalPurchased),
      roundMoney(s.totalPaid),
      roundMoney(s.outstandingBalance),
    ]);
}

export function mapCustomersRows(
  customers: Customer[],
  sales: Sale[] = [],
  customerPayments: CustomerPayment[] = []
): SheetCellValue[][] {
  const lastPurchaseByCustomer = new Map<string, string>();
  for (const s of sales) {
    if (s.status === 'cancelled' || !s.customerId || !s.saleDate) continue;
    const prev = lastPurchaseByCustomer.get(s.customerId) || '';
    if (s.saleDate > prev) {
      lastPurchaseByCustomer.set(s.customerId, s.saleDate);
    }
  }

  const lastPaymentByCustomer = new Map<string, string>();
  for (const cp of customerPayments) {
    if (!cp.customerId || !cp.paymentDate) continue;
    const prev = lastPaymentByCustomer.get(cp.customerId) || '';
    if (cp.paymentDate > prev) {
      lastPaymentByCustomer.set(cp.customerId, cp.paymentDate);
    }
  }

  return [...customers]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => {
      const lastPurchaseIso = lastPurchaseByCustomer.get(c.id) || '';
      const lastPaymentIso = lastPaymentByCustomer.get(c.id) || '';
      return [
        c.id,
        c.name,
        c.phone || '',
        c.address || '',
        typeof c.creditLimit === 'number' && c.creditLimit > 0 ? roundMoney(c.creditLimit) : '',
        roundMoney(c.totalBilled),
        roundMoney(c.totalPaid),
        roundMoney(c.outstandingBalance),
        lastPurchaseIso ? formatDateDDMMYYYY(lastPurchaseIso) : '',
        lastPaymentIso ? formatDateDDMMYYYY(lastPaymentIso) : '',
        c.isActive === false ? 'Inactive' : 'Active',
      ];
    });
}

export function mapCustomerPaymentsRows(customerPayments: CustomerPayment[]): SheetCellValue[][] {
  return [...customerPayments]
    .sort(
      (a, b) =>
        a.paymentDate.localeCompare(b.paymentDate) ||
        (a.paymentNumber || a.id).localeCompare(b.paymentNumber || b.id)
    )
    .map((p) => {
      const appliedLabel =
        p.allocations && p.allocations.length > 0
          ? p.allocations
              .map((a) => `${a.saleNumber} (${roundMoney(a.amountApplied)})`)
              .join(', ')
          : p.saleNumber
          ? `Bill ${p.saleNumber}`
          : 'FIFO Balance Payment';
      return [
        p.id,
        formatDateDDMMYYYY(p.paymentDate),
        p.customerId,
        p.customerName,
        roundMoney(p.amount),
        p.paymentMethod,
        appliedLabel,
        p.recordedBy || '',
        p.notes || '',
      ];
    });
}

export function mapCategoriesAndBrandsRows(
  categories: Category[],
  brands: Brand[]
): SheetCellValue[][] {
  const catRows: SheetCellValue[][] = [...categories]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((c) => [`cat_${c.id}`, 'Category', c.name, formatTsDate(c.createdAt), 'Active']);

  const brandRows: SheetCellValue[][] = [...brands]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((b) => [`brand_${b.id}`, 'Brand', b.name, formatTsDate(b.createdAt), 'Active']);

  return [...catRows, ...brandRows];
}

export function mapDailySummaryRows(data: ShopSnapshotData): SheetCellValue[][] {
  const activeSales = data.sales.filter((s) => s.status !== 'cancelled');
  const activePurchases = data.purchases.filter((p) => p.status !== 'cancelled');
  const writeOffAdjustments = data.stockAdjustments.filter((a) =>
    isWriteOffAdjustmentType(a.adjustmentType)
  );
  const salesReturns = data.salesReturns || [];

  const dateSet = new Set<string>();
  const todayIso = getKarachiDateIso();
  if (
    activeSales.length > 0 ||
    activePurchases.length > 0 ||
    data.expenses.length > 0 ||
    writeOffAdjustments.length > 0 ||
    salesReturns.length > 0 ||
    data.products.length > 0
  ) {
    dateSet.add(todayIso);
  }
  for (const s of activeSales) dateSet.add(s.saleDate);
  for (const p of activePurchases) dateSet.add(p.purchaseDate);
  for (const e of data.expenses) dateSet.add(e.expenseDate);
  for (const a of writeOffAdjustments) dateSet.add(a.adjustmentDate);
  if (salesReturns.length > 0) {
    for (const r of salesReturns) {
      if ((Number(r.totalDamagedCost) || 0) > 0 && r.returnDate) {
        dateSet.add(r.returnDate);
      }
    }
  }

  if (dateSet.size === 0) return [];

  const productCostMap = new Map<string, number>();
  let currentTotalInventoryValue = 0;
  for (const p of data.products) {
    productCostMap.set(p.id, p.purchasePrice);
    currentTotalInventoryValue = roundMoney(
      currentTotalInventoryValue + p.currentStock * p.purchasePrice
    );
  }

  // Compute daily net stock value deltas from stockMovements to reconstruct historical closing stock value
  const dailyStockValueDelta = new Map<string, number>();
  for (const m of data.stockMovements) {
    const unitCost = productCostMap.get(m.productId) ?? 0;
    const prev = dailyStockValueDelta.get(m.movementDate) ?? 0;
    dailyStockValueDelta.set(m.movementDate, roundMoney(prev + m.quantityChange * unitCost));
  }

  const datesAsc = Array.from(dateSet).sort((a, b) => a.localeCompare(b));

  // Walk backwards from latest date using known currentTotalInventoryValue
  const closingStockByDate = new Map<string, number>();
  let runningClosingValue = currentTotalInventoryValue;
  for (let i = datesAsc.length - 1; i >= 0; i -= 1) {
    const dt = datesAsc[i];
    closingStockByDate.set(dt, Math.max(0, roundMoney(runningClosingValue)));
    const delta = dailyStockValueDelta.get(dt) ?? 0;
    runningClosingValue = roundMoney(runningClosingValue - delta);
  }

  const dailyBuckets = new Map<
    string,
    {
      totalSales: number;
      cashSales: number;
      onlineSales: number;
      totalPurchases: number;
      totalExpenses: number;
      totalWriteOffs: number;
      totalCost: number;
      productsSold: number;
    }
  >();

  for (const dt of datesAsc) {
    dailyBuckets.set(dt, {
      totalSales: 0,
      cashSales: 0,
      onlineSales: 0,
      totalPurchases: 0,
      totalExpenses: 0,
      totalWriteOffs: 0,
      totalCost: 0,
      productsSold: 0,
    });
  }

  const hasExplicitSalesReturns = salesReturns.length > 0;
  for (const s of activeSales) {
    const b = dailyBuckets.get(s.saleDate);
    if (!b) continue;
    const netAmt = getNetSaleAmount(s);
    const netCost = getNetSaleCost(s);
    const netQty = getNetSaleQuantity(s);
    b.totalSales = roundMoney(b.totalSales + netAmt);
    if (s.paymentMethod === 'Cash') {
      b.cashSales = roundMoney(b.cashSales + netAmt);
    } else {
      b.onlineSales = roundMoney(b.onlineSales + netAmt);
    }
    b.totalCost = roundMoney(b.totalCost + netCost);
    b.productsSold = roundStockQty(b.productsSold + netQty);
    if (!hasExplicitSalesReturns) {
      b.totalWriteOffs = roundMoney(b.totalWriteOffs + getNetSaleDamagedWriteOffCost(s));
    }
  }

  if (hasExplicitSalesReturns) {
    for (const r of salesReturns) {
      const dmg = roundMoney(Number(r.totalDamagedCost) || 0);
      if (dmg <= 0) continue;
      const b = dailyBuckets.get(r.returnDate);
      if (!b) continue;
      b.totalWriteOffs = roundMoney(b.totalWriteOffs + dmg);
    }
  }

  for (const p of activePurchases) {
    const b = dailyBuckets.get(p.purchaseDate);
    if (!b) continue;
    b.totalPurchases = roundMoney(b.totalPurchases + p.totalAmount);
  }

  for (const e of data.expenses) {
    const b = dailyBuckets.get(e.expenseDate);
    if (!b) continue;
    b.totalExpenses = roundMoney(b.totalExpenses + e.amount);
  }

  for (const a of writeOffAdjustments) {
    const b = dailyBuckets.get(a.adjustmentDate);
    if (!b) continue;
    b.totalWriteOffs = roundMoney(
      b.totalWriteOffs + getStockAdjustmentWriteOffCost(a)
    );
  }

  return datesAsc.map((dt) => {
    const b = dailyBuckets.get(dt)!;
    const grossProfit = roundMoney(b.totalSales - b.totalCost);
    const netProfit = roundMoney(grossProfit - b.totalExpenses - b.totalWriteOffs);
    return [
      formatDateDDMMYYYY(dt),
      b.totalSales,
      b.cashSales,
      b.onlineSales,
      b.totalPurchases,
      b.totalExpenses,
      grossProfit,
      netProfit,
      b.productsSold,
      closingStockByDate.get(dt) ?? currentTotalInventoryValue,
    ];
  });
}

export function mapMonthlySummaryRows(data: ShopSnapshotData): SheetCellValue[][] {
  const activeSales = data.sales.filter((s) => s.status !== 'cancelled');
  const activePurchases = data.purchases.filter((p) => p.status !== 'cancelled');
  const writeOffAdjustments = data.stockAdjustments.filter((a) =>
    isWriteOffAdjustmentType(a.adjustmentType)
  );
  const salesReturns = data.salesReturns || [];

  const monthSet = new Set<string>();
  for (const s of activeSales) monthSet.add(getMonthKey(s.saleDate));
  for (const p of activePurchases) monthSet.add(getMonthKey(p.purchaseDate));
  for (const e of data.expenses) monthSet.add(getMonthKey(e.expenseDate));
  for (const a of writeOffAdjustments) monthSet.add(getMonthKey(a.adjustmentDate));
  for (const r of salesReturns) {
    if ((Number(r.totalDamagedCost) || 0) > 0 && r.returnDate) {
      monthSet.add(getMonthKey(r.returnDate));
    }
  }

  if (monthSet.size === 0) {
    monthSet.add(getMonthKey(getKarachiDateIso()));
  }

  const monthsAsc = Array.from(monthSet).sort((a, b) => a.localeCompare(b));

  const totalsByMonth = new Map<
    string,
    {
      totalSales: number;
      totalPurchases: number;
      totalExpenses: number;
      totalWriteOffs: number;
      totalCost: number;
      grossProfit: number;
      netProfit: number;
      unitsSold: number;
    }
  >();

  for (const mk of monthsAsc) {
    totalsByMonth.set(mk, {
      totalSales: 0,
      totalPurchases: 0,
      totalExpenses: 0,
      totalWriteOffs: 0,
      totalCost: 0,
      grossProfit: 0,
      netProfit: 0,
      unitsSold: 0,
    });
  }

  const hasExplicitSalesReturns = salesReturns.length > 0;
  for (const s of activeSales) {
    const b = totalsByMonth.get(getMonthKey(s.saleDate));
    if (!b) continue;
    b.totalSales = roundMoney(b.totalSales + getNetSaleAmount(s));
    b.totalCost = roundMoney(b.totalCost + getNetSaleCost(s));
    b.unitsSold = roundStockQty(b.unitsSold + getNetSaleQuantity(s));
    if (!hasExplicitSalesReturns) {
      b.totalWriteOffs = roundMoney(b.totalWriteOffs + getNetSaleDamagedWriteOffCost(s));
    }
  }

  if (hasExplicitSalesReturns) {
    for (const r of salesReturns) {
      const dmg = roundMoney(Number(r.totalDamagedCost) || 0);
      if (dmg <= 0) continue;
      const b = totalsByMonth.get(getMonthKey(r.returnDate));
      if (!b) continue;
      b.totalWriteOffs = roundMoney(b.totalWriteOffs + dmg);
    }
  }

  for (const p of activePurchases) {
    const b = totalsByMonth.get(getMonthKey(p.purchaseDate));
    if (!b) continue;
    b.totalPurchases = roundMoney(b.totalPurchases + p.totalAmount);
  }

  for (const e of data.expenses) {
    const b = totalsByMonth.get(getMonthKey(e.expenseDate));
    if (!b) continue;
    b.totalExpenses = roundMoney(b.totalExpenses + e.amount);
  }

  for (const a of writeOffAdjustments) {
    const b = totalsByMonth.get(getMonthKey(a.adjustmentDate));
    if (!b) continue;
    b.totalWriteOffs = roundMoney(
      b.totalWriteOffs + getStockAdjustmentWriteOffCost(a)
    );
  }

  for (const b of totalsByMonth.values()) {
    b.grossProfit = roundMoney(b.totalSales - b.totalCost);
    b.netProfit = roundMoney(b.grossProfit - b.totalExpenses - b.totalWriteOffs);
  }

  return monthsAsc.map((mk) => {
    const cur = totalsByMonth.get(mk)!;
    const prevKey = getPreviousMonthKey(mk);
    const prev = totalsByMonth.get(prevKey) || {
      totalSales: 0,
      netProfit: 0,
    };

    const revGrowth = calcGrowthPct(cur.totalSales, prev.totalSales);
    const profitGrowth = calcGrowthPct(cur.netProfit, prev.netProfit);

    const [yearStr, monthStr] = mk.split('-');
    const monthNum = Number(monthStr);
    const monthName = MONTH_NAMES[monthNum - 1] || monthStr;

    return [
      monthName,
      Number(yearStr) || 0,
      cur.totalSales,
      cur.totalPurchases,
      cur.totalExpenses,
      cur.grossProfit,
      cur.netProfit,
      revGrowth === null ? 'N/A' : revGrowth,
      profitGrowth === null ? 'N/A' : profitGrowth,
      cur.unitsSold,
    ];
  });
}

export function mapStaffPerformanceRows(data: ShopSnapshotData): SheetCellValue[][] {
  const activeSales = data.sales.filter((s) => s.status !== 'cancelled');
  const staffNameLookup = new Map<string, string>();
  for (const st of data.staffMembers) {
    staffNameLookup.set(st.id, st.name);
  }

  const buckets = new Map<
    string,
    {
      staffId: string;
      staffName: string;
      isoDate: string;
      totalSales: number;
      cashSales: number;
      onlineSales: number;
      productsSold: number;
      txCount: number;
    }
  >();

  for (const s of activeSales) {
    const staffId = getSaleSellerKey(s);
    const formatted = formatSaleSellerLabel(s);
    const staffName =
      formatted !== 'Sales Staff' ? formatted : staffNameLookup.get(staffId) || 'Sales Staff';
    const key = `${s.saleDate}__${staffId}`;

    const cur = buckets.get(key) || {
      staffId,
      staffName,
      isoDate: s.saleDate,
      totalSales: 0,
      cashSales: 0,
      onlineSales: 0,
      productsSold: 0,
      txCount: 0,
    };

    const netAmt = getNetSaleAmount(s);
    const netQty = getNetSaleQuantity(s);
    cur.totalSales = roundMoney(cur.totalSales + netAmt);
    if (s.paymentMethod === 'Cash') {
      cur.cashSales = roundMoney(cur.cashSales + netAmt);
    } else {
      cur.onlineSales = roundMoney(cur.onlineSales + netAmt);
    }
    cur.productsSold = roundStockQty(cur.productsSold + netQty);
    cur.txCount += 1;
    buckets.set(key, cur);
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.isoDate.localeCompare(b.isoDate) || a.staffName.localeCompare(b.staffName))
    .map((r) => [
      r.staffId,
      r.staffName,
      formatDateDDMMYYYY(r.isoDate),
      r.totalSales,
      r.cashSales,
      r.onlineSales,
      r.productsSold,
      r.txCount,
    ]);
}

export function getNextMonthKey(monthKey: string): string {
  const [yStr, mStr] = monthKey.split('-');
  const year = Number(yStr);
  const month = Number(mStr);
  if (!Number.isInteger(year) || !Number.isInteger(month) || month < 1 || month > 12) {
    return monthKey;
  }
  if (month === 12) {
    return `${year + 1}-01`;
  }
  return `${year}-${String(month + 1).padStart(2, '0')}`;
}

export function buildDeltaDailySummaryRows(params: {
  products: Product[];
  sales: Sale[];
  salesReturns?: SaleReturn[];
  purchases: Purchase[];
  expenses: Expense[];
  stockMovements: StockMovement[];
  stockAdjustments?: StockAdjustment[];
  targetDates: string[];
  todayIso?: string;
}): SheetCellValue[][] {
  const cleanTargetDates = Array.from(
    new Set(params.targetDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)))
  ).sort((a, b) => a.localeCompare(b));
  if (cleanTargetDates.length === 0) return [];

  const minTargetDate = cleanTargetDates[0];
  const activeSales = params.sales.filter((s) => s.status !== 'cancelled');
  const activePurchases = params.purchases.filter((p) => p.status !== 'cancelled');
  const writeOffAdjustments = (params.stockAdjustments || []).filter((a) =>
    isWriteOffAdjustmentType(a.adjustmentType)
  );
  const salesReturns = params.salesReturns || [];
  const todayIso = params.todayIso || getKarachiDateIso();

  const dateSet = new Set<string>(cleanTargetDates);
  if (
    activeSales.length > 0 ||
    activePurchases.length > 0 ||
    params.expenses.length > 0 ||
    writeOffAdjustments.length > 0 ||
    salesReturns.length > 0 ||
    params.products.length > 0
  ) {
    dateSet.add(todayIso);
  }
  for (const s of activeSales) {
    if (s.saleDate >= minTargetDate) dateSet.add(s.saleDate);
  }
  for (const p of activePurchases) {
    if (p.purchaseDate >= minTargetDate) dateSet.add(p.purchaseDate);
  }
  for (const e of params.expenses) {
    if (e.expenseDate >= minTargetDate) dateSet.add(e.expenseDate);
  }
  for (const a of writeOffAdjustments) {
    if (a.adjustmentDate >= minTargetDate) dateSet.add(a.adjustmentDate);
  }
  for (const r of salesReturns) {
    if ((Number(r.totalDamagedCost) || 0) > 0 && r.returnDate >= minTargetDate) {
      dateSet.add(r.returnDate);
    }
  }

  const productCostMap = new Map<string, number>();
  let currentTotalInventoryValue = 0;
  for (const p of params.products) {
    productCostMap.set(p.id, p.purchasePrice);
    currentTotalInventoryValue = roundMoney(
      currentTotalInventoryValue + p.currentStock * p.purchasePrice
    );
  }

  const dailyStockValueDelta = new Map<string, number>();
  for (const m of params.stockMovements) {
    if (m.movementDate < minTargetDate) continue;
    const unitCost = productCostMap.get(m.productId) ?? 0;
    const prev = dailyStockValueDelta.get(m.movementDate) ?? 0;
    dailyStockValueDelta.set(m.movementDate, roundMoney(prev + m.quantityChange * unitCost));
  }

  const datesAsc = Array.from(dateSet).sort((a, b) => a.localeCompare(b));
  const closingStockByDate = new Map<string, number>();
  let runningClosingValue = currentTotalInventoryValue;
  for (let i = datesAsc.length - 1; i >= 0; i -= 1) {
    const dt = datesAsc[i];
    closingStockByDate.set(dt, Math.max(0, roundMoney(runningClosingValue)));
    const delta = dailyStockValueDelta.get(dt) ?? 0;
    runningClosingValue = roundMoney(runningClosingValue - delta);
  }

  const targetDateSet = new Set<string>(cleanTargetDates);
  const dailyBuckets = new Map<
    string,
    {
      totalSales: number;
      cashSales: number;
      onlineSales: number;
      totalPurchases: number;
      totalExpenses: number;
      totalWriteOffs: number;
      totalCost: number;
      productsSold: number;
    }
  >();

  for (const dt of cleanTargetDates) {
    dailyBuckets.set(dt, {
      totalSales: 0,
      cashSales: 0,
      onlineSales: 0,
      totalPurchases: 0,
      totalExpenses: 0,
      totalWriteOffs: 0,
      totalCost: 0,
      productsSold: 0,
    });
  }

  const hasExplicitSalesReturns = salesReturns.length > 0;
  for (const s of activeSales) {
    if (!targetDateSet.has(s.saleDate)) continue;
    const b = dailyBuckets.get(s.saleDate)!;
    const netAmt = getNetSaleAmount(s);
    const netCost = getNetSaleCost(s);
    const netQty = getNetSaleQuantity(s);
    b.totalSales = roundMoney(b.totalSales + netAmt);
    if (s.paymentMethod === 'Cash') {
      b.cashSales = roundMoney(b.cashSales + netAmt);
    } else {
      b.onlineSales = roundMoney(b.onlineSales + netAmt);
    }
    b.totalCost = roundMoney(b.totalCost + netCost);
    b.productsSold = roundStockQty(b.productsSold + netQty);
    if (!hasExplicitSalesReturns) {
      b.totalWriteOffs = roundMoney(b.totalWriteOffs + getNetSaleDamagedWriteOffCost(s));
    }
  }

  if (hasExplicitSalesReturns) {
    for (const r of salesReturns) {
      if (!targetDateSet.has(r.returnDate)) continue;
      const dmg = roundMoney(Number(r.totalDamagedCost) || 0);
      if (dmg <= 0) continue;
      const b = dailyBuckets.get(r.returnDate)!;
      b.totalWriteOffs = roundMoney(b.totalWriteOffs + dmg);
    }
  }

  for (const p of activePurchases) {
    if (!targetDateSet.has(p.purchaseDate)) continue;
    const b = dailyBuckets.get(p.purchaseDate)!;
    b.totalPurchases = roundMoney(b.totalPurchases + p.totalAmount);
  }

  for (const e of params.expenses) {
    if (!targetDateSet.has(e.expenseDate)) continue;
    const b = dailyBuckets.get(e.expenseDate)!;
    b.totalExpenses = roundMoney(b.totalExpenses + e.amount);
  }

  for (const a of writeOffAdjustments) {
    if (!targetDateSet.has(a.adjustmentDate)) continue;
    const b = dailyBuckets.get(a.adjustmentDate)!;
    b.totalWriteOffs = roundMoney(
      b.totalWriteOffs + getStockAdjustmentWriteOffCost(a)
    );
  }

  return cleanTargetDates.map((dt) => {
    const b = dailyBuckets.get(dt)!;
    const grossProfit = roundMoney(b.totalSales - b.totalCost);
    const netProfit = roundMoney(grossProfit - b.totalExpenses - b.totalWriteOffs);
    return [
      formatDateDDMMYYYY(dt),
      b.totalSales,
      b.cashSales,
      b.onlineSales,
      b.totalPurchases,
      b.totalExpenses,
      grossProfit,
      netProfit,
      b.productsSold,
      closingStockByDate.get(dt) ?? currentTotalInventoryValue,
    ];
  });
}

export function buildDeltaMonthlySummaryRows(params: {
  targetMonthKeys: string[];
  totalsByMonth: Map<
    string,
    {
      sales: number;
      purchases: number;
      expenses: number;
      grossProfit: number;
      netProfit: number;
      units: number;
    }
  >;
}): SheetCellValue[][] {
  const uniqueMonths = Array.from(
    new Set(params.targetMonthKeys.filter((mk) => /^\d{4}-\d{2}$/.test(mk)))
  ).sort((a, b) => a.localeCompare(b));
  if (uniqueMonths.length === 0) return [];

  return uniqueMonths.map((mk) => {
    const cur = params.totalsByMonth.get(mk) || {
      sales: 0,
      purchases: 0,
      expenses: 0,
      grossProfit: 0,
      netProfit: 0,
      units: 0,
    };
    const prevKey = getPreviousMonthKey(mk);
    const prev = params.totalsByMonth.get(prevKey) || {
      sales: 0,
      netProfit: 0,
    };

    const revGrowth = calcGrowthPct(cur.sales, prev.sales);
    const profitGrowth = calcGrowthPct(cur.netProfit, prev.netProfit);

    const [yearStr, monthStr] = mk.split('-');
    const monthNum = Number(monthStr);
    const monthName = MONTH_NAMES[monthNum - 1] || monthStr;

    return [
      monthName,
      Number(yearStr) || 0,
      roundMoney(cur.sales),
      roundMoney(cur.purchases),
      roundMoney(cur.expenses),
      roundMoney(cur.grossProfit),
      roundMoney(cur.netProfit),
      revGrowth === null ? 'N/A' : revGrowth,
      profitGrowth === null ? 'N/A' : profitGrowth,
      cur.units,
    ];
  });
}

export function buildDeltaStaffPerformanceRows(params: {
  sales: Sale[];
  staffMembers: StaffMember[];
  targetDates: string[];
}): SheetCellValue[][] {
  const targetDateSet = new Set(
    params.targetDates.filter((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))
  );
  if (targetDateSet.size === 0) return [];

  const staffNameLookup = new Map<string, string>();
  for (const st of params.staffMembers) {
    staffNameLookup.set(st.id, st.name);
  }

  const buckets = new Map<
    string,
    {
      staffId: string;
      staffName: string;
      isoDate: string;
      totalSales: number;
      cashSales: number;
      onlineSales: number;
      productsSold: number;
      txCount: number;
    }
  >();

  // Seed buckets for all sales (including cancelled) on targetDates so cancelling the last
  // sale for a staff/date zeroes the sheet row in place instead of leaving stale totals.
  for (const s of params.sales) {
    if (!targetDateSet.has(s.saleDate)) continue;
    const staffId = getSaleSellerKey(s);
    const formatted = formatSaleSellerLabel(s);
    const staffName =
      formatted !== 'Sales Staff' ? formatted : staffNameLookup.get(staffId) || 'Sales Staff';
    const key = `${s.saleDate}__${staffId}`;

    const cur = buckets.get(key) || {
      staffId,
      staffName,
      isoDate: s.saleDate,
      totalSales: 0,
      cashSales: 0,
      onlineSales: 0,
      productsSold: 0,
      txCount: 0,
    };

    if (s.status !== 'cancelled') {
      const netAmt = getNetSaleAmount(s);
      const netQty = getNetSaleQuantity(s);
      cur.totalSales = roundMoney(cur.totalSales + netAmt);
      if (s.paymentMethod === 'Cash') {
        cur.cashSales = roundMoney(cur.cashSales + netAmt);
      } else {
        cur.onlineSales = roundMoney(cur.onlineSales + netAmt);
      }
      cur.productsSold = roundStockQty(cur.productsSold + netQty);
      cur.txCount += 1;
    }

    buckets.set(key, cur);
  }

  return Array.from(buckets.values())
    .sort((a, b) => a.isoDate.localeCompare(b.isoDate) || a.staffName.localeCompare(b.staffName))
    .map((r) => [
      r.staffId,
      r.staffName,
      formatDateDDMMYYYY(r.isoDate),
      r.totalSales,
      r.cashSales,
      r.onlineSales,
      r.productsSold,
      r.txCount,
    ]);
}

export function buildSheetSyncPayload(
  data: ShopSnapshotData,
  targetTabs?: SheetTabName[]
): SheetSyncPayload {
  const tabSet = targetTabs ? new Set<SheetTabName>(targetTabs) : null;
  const include = (tab: SheetTabName) => !tabSet || tabSet.has(tab);

  const payload: SheetSyncPayload = {};

  if (include('Products')) payload['Products'] = mapProductsRows(data.products);
  if (include('Sales')) payload['Sales'] = mapSalesRows(data.sales);
  if (include('Sales Details')) {
    payload['Sales Details'] = mapSalesDetailsRows(data.saleItems, data.sales);
  }
  if (include('Purchases')) payload['Purchases'] = mapPurchasesRows(data.purchases);
  if (include('Purchase Details')) {
    payload['Purchase Details'] = mapPurchaseDetailsRows(data.purchaseItems);
  }
  if (include('Expenses')) payload['Expenses'] = mapExpensesRows(data.expenses);
  if (include('Inventory')) payload['Inventory'] = mapInventoryRows(data.products);
  if (include('Stock Movements')) {
    payload['Stock Movements'] = mapStockMovementsRows(data.stockMovements);
  }
  if (include('Stock Adjustments')) {
    payload['Stock Adjustments'] = mapStockAdjustmentsRows(data.stockAdjustments);
  }
  if (include('Suppliers')) payload['Suppliers'] = mapSuppliersRows(data.suppliers);
  if (include('Customers')) {
    payload['Customers'] = mapCustomersRows(
      data.customers || [],
      data.sales,
      data.customerPayments || []
    );
  }
  if (include('Customer Payments')) {
    payload['Customer Payments'] = mapCustomerPaymentsRows(data.customerPayments || []);
  }
  if (include('Categories & Brands')) {
    payload['Categories & Brands'] = mapCategoriesAndBrandsRows(data.categories, data.brands);
  }
  if (include('Daily Summary')) payload['Daily Summary'] = mapDailySummaryRows(data);
  if (include('Monthly Summary')) payload['Monthly Summary'] = mapMonthlySummaryRows(data);
  if (include('Staff Performance')) {
    payload['Staff Performance'] = mapStaffPerformanceRows(data);
  }

  return payload;
}

export function countSheetSyncRecords(
  data: ShopSnapshotData,
  targetTabs?: SheetTabName[]
): number {
  const tabSet = targetTabs ? new Set<SheetTabName>(targetTabs) : null;
  const include = (tab: SheetTabName) => !tabSet || tabSet.has(tab);

  let total = 0;
  if (include('Products')) total += data.products.length;
  if (include('Sales')) total += data.sales.length;
  if (include('Sales Details')) total += data.saleItems.length;
  if (include('Purchases')) total += data.purchases.length;
  if (include('Purchase Details')) total += data.purchaseItems.length;
  if (include('Expenses')) total += data.expenses.length;
  if (include('Inventory')) total += data.products.length;
  if (include('Stock Movements')) total += data.stockMovements.length;
  if (include('Stock Adjustments')) total += data.stockAdjustments.length;
  if (include('Suppliers')) total += data.suppliers.length;
  if (include('Customers')) total += (data.customers || []).length;
  if (include('Customer Payments')) total += (data.customerPayments || []).length;
  if (include('Categories & Brands')) total += data.categories.length + data.brands.length;

  const needDaily = include('Daily Summary');
  const needMonthly = include('Monthly Summary');
  const needStaff = include('Staff Performance');
  if (!needDaily && !needMonthly && !needStaff) {
    return total;
  }

  const dailyDates = needDaily ? new Set<string>() : null;
  const monthlyKeys = needMonthly ? new Set<string>() : null;
  const staffKeys = needStaff ? new Set<string>() : null;
  let hasActiveDaily = false;

  for (let i = 0; i < data.sales.length; i += 1) {
    const s = data.sales[i];
    if (s.status === 'cancelled') continue;
    hasActiveDaily = true;
    if (dailyDates) dailyDates.add(s.saleDate);
    if (monthlyKeys) monthlyKeys.add(getMonthKey(s.saleDate));
    if (staffKeys) staffKeys.add(`${s.saleDate}__${getSaleSellerKey(s)}`);
  }

  if (dailyDates || monthlyKeys) {
    for (let i = 0; i < data.purchases.length; i += 1) {
      const p = data.purchases[i];
      if (p.status === 'cancelled') continue;
      hasActiveDaily = true;
      if (dailyDates) dailyDates.add(p.purchaseDate);
      if (monthlyKeys) monthlyKeys.add(getMonthKey(p.purchaseDate));
    }
    for (let i = 0; i < data.expenses.length; i += 1) {
      const e = data.expenses[i];
      hasActiveDaily = true;
      if (dailyDates) dailyDates.add(e.expenseDate);
      if (monthlyKeys) monthlyKeys.add(getMonthKey(e.expenseDate));
    }
    for (let i = 0; i < data.stockAdjustments.length; i += 1) {
      const a = data.stockAdjustments[i];
      if (!isWriteOffAdjustmentType(a.adjustmentType)) continue;
      hasActiveDaily = true;
      if (dailyDates) dailyDates.add(a.adjustmentDate);
      if (monthlyKeys) monthlyKeys.add(getMonthKey(a.adjustmentDate));
    }
    const returnsList = data.salesReturns || [];
    for (let i = 0; i < returnsList.length; i += 1) {
      const r = returnsList[i];
      if ((Number(r.totalDamagedCost) || 0) <= 0 || !r.returnDate) continue;
      hasActiveDaily = true;
      if (dailyDates) dailyDates.add(r.returnDate);
      if (monthlyKeys) monthlyKeys.add(getMonthKey(r.returnDate));
    }
  }

  if (dailyDates) {
    if (hasActiveDaily || data.products.length > 0) {
      dailyDates.add(getKarachiDateIso());
    }
    total += dailyDates.size;
  }
  if (monthlyKeys) {
    total += monthlyKeys.size > 0 ? monthlyKeys.size : 1;
  }
  if (staffKeys) {
    total += staffKeys.size;
  }

  return total;
}
