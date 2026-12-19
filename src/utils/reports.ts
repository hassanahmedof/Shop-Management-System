import type {
  AdminMember,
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
  ShopSettings,
  StaffMember,
  StockAdjustment,
  StockMovement,
  Supplier,
  SupplierCredit,
} from '../types/shop';
import {
  buildSaleIdsWithReturnDocs,
  computeProductPerformance,
  getNetSaleAmount,
  getNetSaleCost,
  getNetSaleDamagedWriteOffCost,
  getNetSaleItemStats,
  getNetSaleProfit,
  getNetSaleQuantity,
  getStockAdjustmentWriteOffCost,
} from './analytics';
import {
  formatDateDDMMYYYY,
  formatMonthLabel,
  formatPKR,
  getKarachiDateIso,
  getMonthKey,
  roundMoney,
  roundMoneyUp,
} from './formatters';
import {
  computeInventoryValuationSummary,
  formatStockBreakdown,
  getEffectiveBaseUnit,
  roundStockQty,
} from './packaging';
import {
  type AuthUserSummary,
  computeSellerPerformanceBreakdown,
  formatSaleSellerLabel,
} from './sellerAttribution';

export type ReportType =
  | 'sales'
  | 'sales_returns'
  | 'seller_performance'
  | 'customer_receivables'
  | 'purchases'
  | 'purchase_returns'
  | 'owner_withdrawals'
  | 'expenses'
  | 'inventory'
  | 'stock_movements'
  | 'profit_loss'
  | 'product_performance'
  | 'monthly_business'
  | 'yearly_business';

export interface ReportTableData {
  title: string;
  subtitle: string;
  columns: string[];
  rows: (string | number)[][];
  summaryLines: Array<{ label: string; value: string }>;
}

export function buildReportData(
  type: ReportType,
  params: {
    fromDate: string;
    toDate: string;
    settings: ShopSettings | null;
    products: Product[];
    sales: Sale[];
    saleItems: SaleItem[];
    purchases: Purchase[];
    expenses: Expense[];
    stockMovements: StockMovement[];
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
    staffMembers?: StaffMember[];
    adminMembers?: AdminMember[];
    user?: AuthUserSummary | null;
    shopId?: string | null;
  }
): ReportTableData {
  const {
    fromDate,
    toDate,
    settings,
    products,
    sales,
    saleItems,
    purchases,
    expenses,
    stockMovements,
    inventoryBatches = [],
    purchaseReturns = [],
    supplierCredits = [],
    ownerWithdrawals = [],
    stockAdjustments = [],
    customers = [],
    customerPayments = [],
    salesReturns = [],
    customerCredits = [],
    staffMembers = [],
    adminMembers = [],
    user = null,
    shopId = null,
  } = params;
  const rangeLabel = `${formatDateDDMMYYYY(fromDate)} to ${formatDateDDMMYYYY(toDate)}`;
  const inRange = (d: string) => (!fromDate || d >= fromDate) && (!toDate || d <= toDate);

  switch (type) {
    case 'sales': {
      const filtered = sales
        .filter((s) => inRange(s.saleDate))
        .sort((a, b) => b.saleDate.localeCompare(a.saleDate));
      const active = filtered.filter((s) => s.status !== 'cancelled');
      const totalRev = active.reduce((acc, s) => roundMoney(acc + getNetSaleAmount(s)), 0);
      const retailRev = active
        .filter((s) => (s.saleType || 'retail') !== 'wholesale')
        .reduce((acc, s) => roundMoney(acc + getNetSaleAmount(s)), 0);
      const wholesaleRev = active
        .filter((s) => s.saleType === 'wholesale')
        .reduce((acc, s) => roundMoney(acc + getNetSaleAmount(s)), 0);
      const totalCogs = active.reduce((acc, s) => roundMoney(acc + getNetSaleCost(s)), 0);
      const totalProfit = active.reduce((acc, s) => roundMoney(acc + getNetSaleProfit(s)), 0);
      const totalReturned = active.reduce(
        (acc, s) => roundMoney(acc + Math.max(0, Number(s.returnedAmount) || 0)),
        0
      );
      const totalBalanceDue = active.reduce(
        (acc, s) => roundMoney(acc + Math.max(0, Number(s.balanceDue) || 0)),
        0
      );
      return {
        title: 'Sales Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: [
          'Date',
          'Sale #',
          'Sale Type',
          'Customer',
          'Recorded By',
          'Payment',
          'Items',
          'Qty',
          'Total (PKR)',
          'Cost (PKR)',
          'Profit (PKR)',
          'Paid (PKR)',
          'Due (PKR)',
          'Pay Status',
          'Status',
        ],
        rows: filtered.map((s) => {
          const isCancelled = s.status === 'cancelled';
          const netTotal = isCancelled ? roundMoney(s.totalAmount) : getNetSaleAmount(s);
          const netCost = isCancelled ? roundMoney(s.totalCost) : getNetSaleCost(s);
          const netProfit = isCancelled ? roundMoney(s.totalProfit) : getNetSaleProfit(s);
          const netQty = isCancelled ? s.totalQuantity : getNetSaleQuantity(s);
          const amountPaid =
            typeof s.amountPaid === 'number' && Number.isFinite(s.amountPaid)
              ? roundMoney(s.amountPaid)
              : isCancelled
                ? 0
                : roundMoney(s.totalAmount);
          const balanceDue =
            typeof s.balanceDue === 'number' && Number.isFinite(s.balanceDue)
              ? roundMoney(s.balanceDue)
              : 0;
          const payStatus =
            balanceDue <= 0
              ? 'Paid'
              : s.paymentStatus === 'partial'
                ? 'Partial'
                : s.paymentStatus === 'unpaid'
                  ? 'Unpaid'
                  : amountPaid > 0
                    ? 'Partial'
                    : 'Unpaid';
          return [
            formatDateDDMMYYYY(s.saleDate),
            s.saleNumber,
            s.saleType === 'wholesale' ? 'Wholesale' : 'Retail',
            s.customerName || 'Walk-in',
            formatSaleSellerLabel(s),
            s.paymentMethod,
            s.itemCount,
            netQty,
            netTotal,
            netCost,
            netProfit,
            amountPaid,
            balanceDue,
            payStatus,
            isCancelled ? 'Cancelled' : 'Completed',
          ];
        }),
        summaryLines: [
          { label: 'Active Sales Count', value: String(active.length) },
          { label: 'Total Revenue', value: formatPKR(totalRev) },
          { label: 'Retail Revenue', value: formatPKR(retailRev) },
          { label: 'Wholesale Revenue', value: formatPKR(wholesaleRev) },
          { label: 'Returns Deducted', value: formatPKR(totalReturned) },
          { label: 'Cost of Goods Sold', value: formatPKR(totalCogs) },
          { label: 'Gross Profit', value: formatPKR(totalProfit) },
          { label: 'Total Balance Due', value: formatPKR(totalBalanceDue) },
        ],
      };
    }

    case 'sales_returns': {
      const filteredReturns = salesReturns
        .filter((r) => inRange(r.returnDate))
        .sort((a, b) => b.returnDate.localeCompare(a.returnDate));
      const totalReturned = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.totalReturnAmount) || 0)),
        0
      );
      const totalDueReduction = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.dueReductionAmount) || 0)),
        0
      );
      const totalCashRefund = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.cashRefundAmount) || 0)),
        0
      );
      const totalCreditIssued = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.customerCreditAmount) || 0)),
        0
      );
      const totalDamagedCost = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.totalDamagedCost) || 0)),
        0
      );
      const openCredits = customerCredits.reduce(
        (acc, c) =>
          c.status !== 'exhausted' ? roundMoney(acc + (Number(c.remainingAmount) || 0)) : acc,
        0
      );

      return {
        title: 'Sales Returns & Customer Credits Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: [
          'Return Date',
          'Return #',
          'Sale #',
          'Customer',
          'Items',
          'Saleable Qty',
          'Damaged Qty',
          'Refund Mode',
          'Due Reduced (PKR)',
          'Cash Refund (PKR)',
          'Credit Issued (PKR)',
          'Damaged Loss (PKR)',
          'Total Return (PKR)',
        ],
        rows: filteredReturns.map((r) => [
          formatDateDDMMYYYY(r.returnDate),
          r.returnNumber,
          r.saleNumber,
          r.customerName || 'Walk-in',
          r.itemCount,
          roundStockQty(r.saleableBaseQuantity || 0),
          roundStockQty(r.damagedBaseQuantity || 0),
          r.refundMethod.replace(/_/g, ' '),
          roundMoney(r.dueReductionAmount),
          roundMoney(r.cashRefundAmount),
          roundMoney(r.customerCreditAmount),
          roundMoney(r.totalDamagedCost),
          roundMoney(r.totalReturnAmount),
        ]),
        summaryLines: [
          { label: 'Returns Recorded', value: String(filteredReturns.length) },
          { label: 'Total Returned Value', value: formatPKR(totalReturned) },
          { label: 'Due Reductions', value: formatPKR(totalDueReduction) },
          { label: 'Cash Refunds Issued', value: formatPKR(totalCashRefund) },
          { label: 'Store Credits Issued (Period)', value: formatPKR(totalCreditIssued) },
          { label: 'Open Customer Credits (All)', value: formatPKR(openCredits) },
          { label: 'Damaged Return Loss (FIFO)', value: formatPKR(totalDamagedCost) },
        ],
      };
    }

    case 'seller_performance': {
      const breakdown = computeSellerPerformanceBreakdown({
        sales,
        staffMembers,
        adminMembers,
        settings,
        user,
        shopId,
        fromDate,
        toDate,
      });
      const totalBills = breakdown.reduce((acc, r) => acc + r.orders, 0);
      const totalRev = breakdown.reduce((acc, r) => roundMoney(acc + r.revenue), 0);
      const totalProfit = breakdown.reduce((acc, r) => roundMoney(acc + r.grossProfit), 0);
      return {
        title: 'Admin & Staff Sales Performance Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: [
          'Seller / Admin',
          'Bills',
          'Base Units',
          'Cash (PKR)',
          'Online (PKR)',
          'Total Sales (PKR)',
          'Gross Profit (PKR)',
          'Avg Bill (PKR)',
        ],
        rows: breakdown.map((r) => [
          r.sellerLabel,
          r.orders,
          r.unitsSold,
          roundMoney(r.cashTotal),
          roundMoney(r.onlineTotal),
          roundMoney(r.revenue),
          roundMoney(r.grossProfit),
          roundMoney(r.avgBill),
        ]),
        summaryLines: [
          { label: 'Sellers Tracked', value: String(breakdown.length) },
          { label: 'Total Bills', value: String(totalBills) },
          { label: 'Total Sales', value: formatPKR(totalRev) },
          { label: 'Total Gross Profit', value: formatPKR(totalProfit) },
        ],
      };
    }

    case 'customer_receivables': {
      const periodPayments = customerPayments.filter((p) => inRange(p.paymentDate));
      const collectionsByCustomer = new Map<string, number>();
      let totalCollectionsPeriod = 0;
      for (const p of periodPayments) {
        const amt = Math.max(0, Number(p.amount) || 0);
        totalCollectionsPeriod = roundMoney(totalCollectionsPeriod + amt);
        collectionsByCustomer.set(
          p.customerId,
          roundMoney((collectionsByCustomer.get(p.customerId) || 0) + amt)
        );
      }
      const openInvoicesByCustomer = new Map<string, number>();
      for (const s of sales) {
        if (s.status === 'cancelled' || !s.customerId) continue;
        const due =
          s.balanceDue !== undefined
            ? roundMoneyUp(Math.max(0, Number(s.balanceDue) || 0))
            : roundMoneyUp(
                Math.max(
                  0,
                  (Number(s.totalAmount) || 0) -
                    (s.amountPaid !== undefined
                      ? Number(s.amountPaid) || 0
                      : Number(s.totalAmount) || 0)
                )
              );
        if (due > 0) {
          openInvoicesByCustomer.set(
            s.customerId,
            (openInvoicesByCustomer.get(s.customerId) || 0) + 1
          );
        }
      }

      const sortedCustomers = [...customers].sort(
        (a, b) =>
          (Number(b.outstandingBalance) || 0) - (Number(a.outstandingBalance) || 0) ||
          a.name.localeCompare(b.name)
      );
      const totalReceivables = sortedCustomers.reduce(
        (acc, c) => roundMoney(acc + Math.max(0, Number(c.outstandingBalance) || 0)),
        0
      );
      const withBalanceCount = sortedCustomers.filter(
        (c) => Math.max(0, Number(c.outstandingBalance) || 0) > 0
      ).length;

      const totalReturnedAll = sortedCustomers.reduce(
        (acc, c) => roundMoney(acc + Math.max(0, Number(c.totalReturned) || 0)),
        0
      );
      const totalStoreCreditsAll = sortedCustomers.reduce(
        (acc, c) => roundMoney(acc + Math.max(0, Number(c.creditBalance) || 0)),
        0
      );

      return {
        title: 'Customer Receivables Report',
        subtitle: `Period Collections: ${rangeLabel} · Open Balances As of Today`,
        columns: [
          'Customer',
          'Phone',
          'Credit Limit (PKR)',
          'Total Billed (PKR)',
          'Total Paid (PKR)',
          'Outstanding (PKR)',
          'Collections in Period (PKR)',
          'Open Bills',
          'Status',
          'Total Returned (PKR)',
          'Store Credit (PKR)',
        ],
        rows: sortedCustomers.map((c) => [
          c.name,
          c.phone || '—',
          typeof c.creditLimit === 'number' && Number.isFinite(c.creditLimit)
            ? roundMoney(c.creditLimit)
            : 'No Limit',
          roundMoney(c.totalBilled),
          roundMoney(c.totalPaid),
          roundMoney(c.outstandingBalance),
          collectionsByCustomer.get(c.id) || 0,
          openInvoicesByCustomer.get(c.id) || 0,
          c.isActive === false ? 'Inactive' : 'Active',
          roundMoney(Number(c.totalReturned) || 0),
          roundMoney(Number(c.creditBalance) || 0),
        ]),
        summaryLines: [
          { label: 'Total Customers', value: String(sortedCustomers.length) },
          { label: 'Customers With Balance', value: String(withBalanceCount) },
          { label: 'Total Outstanding Receivables', value: formatPKR(totalReceivables) },
          { label: 'Collections in Period', value: formatPKR(totalCollectionsPeriod) },
          { label: 'Total Returned (All Customers)', value: formatPKR(totalReturnedAll) },
          { label: 'Available Store Credits', value: formatPKR(totalStoreCreditsAll) },
        ],
      };
    }

    case 'purchases': {
      const filtered = purchases
        .filter((p) => inRange(p.purchaseDate))
        .sort((a, b) => b.purchaseDate.localeCompare(a.purchaseDate));
      const active = filtered.filter((p) => p.status !== 'cancelled');
      const totalAmt = active.reduce((acc, p) => roundMoney(acc + p.totalAmount), 0);
      const totalPaid = active.reduce((acc, p) => roundMoney(acc + p.amountPaid), 0);
      const totalCreditApplied = active.reduce((acc, p) => roundMoney(acc + (Number(p.creditApplied) || 0)), 0);
      const totalReturned = active.reduce((acc, p) => roundMoney(acc + (Number(p.returnedAmount) || 0)), 0);
      const netPurchased = roundMoney(Math.max(0, totalAmt - totalReturned));
      const totalDue = active.reduce((acc, p) => roundMoney(acc + p.balanceDue), 0);
      return {
        title: 'Purchase Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: [
          'Date',
          'PO #',
          'Supplier',
          'Payment',
          'Qty',
          'Total (PKR)',
          'Paid (PKR)',
          'Credit Applied (PKR)',
          'Returned (PKR)',
          'Balance Due (PKR)',
          'Status',
        ],
        rows: filtered.map((p) => [
          formatDateDDMMYYYY(p.purchaseDate),
          p.purchaseNumber,
          p.supplierName,
          p.paymentMethod,
          p.totalQuantity,
          roundMoney(p.totalAmount),
          roundMoney(p.amountPaid),
          roundMoney(Number(p.creditApplied) || 0),
          roundMoney(Number(p.returnedAmount) || 0),
          roundMoney(p.balanceDue),
          p.status === 'cancelled' ? 'Cancelled' : 'Completed',
        ]),
        summaryLines: [
          { label: 'Active Purchases', value: String(active.length) },
          { label: 'Gross Purchased', value: formatPKR(totalAmt) },
          { label: 'Returned to Suppliers', value: formatPKR(totalReturned) },
          { label: 'Net Purchases', value: formatPKR(netPurchased) },
          { label: 'Cash/Online Paid', value: formatPKR(totalPaid) },
          { label: 'Credits Applied', value: formatPKR(totalCreditApplied) },
          { label: 'Total Balance Due', value: formatPKR(totalDue) },
        ],
      };
    }

    case 'purchase_returns': {
      const filteredReturns = purchaseReturns
        .filter((r) => inRange(r.returnDate))
        .sort((a, b) => b.returnDate.localeCompare(a.returnDate));
      const totalReturned = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.totalReturnAmount) || 0)),
        0
      );
      const totalPayableReduction = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.payableReductionAmount) || 0)),
        0
      );
      const totalCashRefund = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.cashRefundAmount) || 0)),
        0
      );
      const totalCreditIssued = filteredReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.supplierCreditAmount) || 0)),
        0
      );
      const openCredits = supplierCredits.reduce(
        (acc, c) =>
          c.status !== 'exhausted' ? roundMoney(acc + (Number(c.remainingAmount) || 0)) : acc,
        0
      );

      return {
        title: 'Purchase Returns & Supplier Credits Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: [
          'Return Date',
          'Return #',
          'PO #',
          'Supplier',
          'Items',
          'Base Units',
          'Refund Mode',
          'Payable Reduced (PKR)',
          'Cash Refund (PKR)',
          'Credit Issued (PKR)',
          'Total Return (PKR)',
        ],
        rows: filteredReturns.map((r) => [
          formatDateDDMMYYYY(r.returnDate),
          r.returnNumber,
          r.purchaseNumber,
          r.supplierName,
          r.itemCount,
          r.totalBaseQuantity,
          r.refundMethod.replace(/_/g, ' '),
          roundMoney(r.payableReductionAmount),
          roundMoney(r.cashRefundAmount),
          roundMoney(r.supplierCreditAmount),
          roundMoney(r.totalReturnAmount),
        ]),
        summaryLines: [
          { label: 'Returns Recorded', value: String(filteredReturns.length) },
          { label: 'Total Returned Value', value: formatPKR(totalReturned) },
          { label: 'Payable Reductions', value: formatPKR(totalPayableReduction) },
          { label: 'Cash Refunds Received', value: formatPKR(totalCashRefund) },
          { label: 'Credits Issued (Period)', value: formatPKR(totalCreditIssued) },
          { label: 'Open Supplier Credits (All)', value: formatPKR(openCredits) },
        ],
      };
    }

    case 'owner_withdrawals': {
      const filtered = ownerWithdrawals
        .filter((w) => inRange(w.withdrawalDate))
        .sort((a, b) => b.withdrawalDate.localeCompare(a.withdrawalDate));
      const totalUnits = roundStockQty(
        filtered.reduce((acc, w) => acc + (Number(w.baseQuantity) || 0), 0)
      );
      const totalDrawingsValue = filtered.reduce(
        (acc, w) => roundMoney(acc + (Number(w.totalCost) || 0)),
        0
      );
      return {
        title: 'Owner Personal Use Withdrawals Report (Drawings)',
        subtitle: `Period: ${rangeLabel} — Excluded from Sales Revenue & Business Expenses`,
        columns: [
          'Date',
          'Ref #',
          'Product',
          'Qty & Unit',
          'Base Units',
          'FIFO Unit Cost (PKR)',
          'Total Cost (PKR)',
          'Withdrawn By',
          'Reason',
          'Notes',
        ],
        rows: filtered.map((w) => [
          formatDateDDMMYYYY(w.withdrawalDate),
          w.withdrawalNumber,
          w.productName,
          `${w.unitQuantity} ${w.unitName}`,
          w.baseQuantity,
          roundMoney(w.unitCost),
          roundMoney(w.totalCost),
          w.withdrawnBy,
          w.reason,
          w.notes || '—',
        ]),
        summaryLines: [
          { label: 'Withdrawals Count', value: String(filtered.length) },
          { label: 'Total Base Units Withdrawn', value: String(totalUnits) },
          { label: 'Total Personal Use Cost (FIFO)', value: formatPKR(totalDrawingsValue) },
          { label: 'Accounting Treatment', value: 'Owner Drawings (Excluded from Sales & P&L Expenses)' },
        ],
      };
    }

    case 'expenses': {
      const filtered = expenses
        .filter((e) => inRange(e.expenseDate))
        .sort((a, b) => b.expenseDate.localeCompare(a.expenseDate));
      const totalExp = filtered.reduce((acc, e) => roundMoney(acc + e.amount), 0);
      return {
        title: 'Expense Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: ['Date', 'Title', 'Category', 'Payment', 'Amount (PKR)', 'Notes'],
        rows: filtered.map((e) => [
          formatDateDDMMYYYY(e.expenseDate),
          e.title,
          e.categoryName,
          e.paymentMethod,
          roundMoney(e.amount),
          e.notes || '—',
        ]),
        summaryLines: [
          { label: 'Expense Entries', value: String(filtered.length) },
          { label: 'Total Expenses', value: formatPKR(totalExp) },
        ],
      };
    }

    case 'inventory': {
      const sorted = [...products].sort((a, b) => a.name.localeCompare(b.name));
      const valuation = computeInventoryValuationSummary(sorted, inventoryBatches);
      return {
        title: 'Inventory Valuation Report (FIFO Cost)',
        subtitle: `As of ${formatDateDDMMYYYY(getKarachiDateIso())}`,
        columns: [
          'Product',
          'Category',
          'Brand',
          'Stock',
          'Base Unit',
          'Packaging Breakdown',
          'Active Batches',
          'Avg FIFO Unit Cost',
          'Sale Price',
          'FIFO Stock Value (PKR)',
          'Margin %',
          'Expiry',
        ],
        rows: sorted.map((p) => {
          const breakdown = formatStockBreakdown(p.currentStock, p);
          const pv = valuation.byProductId.get(p.id);
          return [
            p.name,
            p.categoryName,
            p.brandName,
            p.currentStock,
            getEffectiveBaseUnit(p),
            breakdown.packageBreakdownText || '—',
            pv?.activeBatchCount ?? 0,
            roundMoney(pv?.effectiveUnitCost ?? p.purchasePrice),
            roundMoney(p.salePrice),
            roundMoney(pv?.totalValue ?? p.currentStock * p.purchasePrice),
            `${p.profitMarginPct}%`,
            p.expiryDate ? formatDateDDMMYYYY(p.expiryDate) : '—',
          ];
        }),
        summaryLines: [
          { label: 'Total SKUs', value: String(sorted.length) },
          { label: 'Total Base Units in Stock', value: String(valuation.totalBaseUnits) },
          { label: 'Active FIFO Batch Units', value: String(valuation.totalActiveBatchUnits) },
          { label: 'Inventory Value (Exact FIFO Cost)', value: formatPKR(valuation.totalFifoCostValue) },
          { label: 'Potential Retail Value', value: formatPKR(valuation.totalRetailValue) },
        ],
      };
    }

    case 'stock_movements': {
      const filtered = stockMovements
        .filter((m) => inRange(m.movementDate))
        .sort((a, b) => b.movementDate.localeCompare(a.movementDate));
      return {
        title: 'Stock Movement Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: ['Date', 'Product', 'Type', 'Unit Qty', 'Base Change', 'Prev Stock', 'New Stock', 'Notes'],
        rows: filtered.map((m) => [
          formatDateDDMMYYYY(m.movementDate),
          m.productName,
          m.movementType.replace(/_/g, ' '),
          m.unitName && m.unitQuantity ? `${m.unitQuantity} ${m.unitName}` : '—',
          m.quantityChange > 0 ? `+${m.quantityChange}` : String(m.quantityChange),
          m.previousStock,
          m.newStock,
          m.notes || '—',
        ]),
        summaryLines: [{ label: 'Total Movements Logged', value: String(filtered.length) }],
      };
    }

    case 'profit_loss': {
      const activeSales = sales.filter((s) => s.status !== 'cancelled' && inRange(s.saleDate));
      const activeItems = saleItems.filter((i) => i.status !== 'cancelled' && inRange(i.saleDate));
      const periodExpenses = expenses.filter((e) => inRange(e.expenseDate));
      const periodPurchases = purchases.filter(
        (p) => p.status !== 'cancelled' && inRange(p.purchaseDate)
      );
      const periodReturns = purchaseReturns.filter((r) => inRange(r.returnDate));
      const periodCredits = supplierCredits.filter((c) => inRange(c.creditDate));
      const periodSalesReturns = salesReturns.filter((r) => inRange(r.returnDate));
      const periodCustomerCredits = customerCredits.filter((c) => inRange(c.creditDate));
      const periodWithdrawals = ownerWithdrawals.filter((w) => inRange(w.withdrawalDate));
      const periodAdjustments = stockAdjustments.filter((a) => inRange(a.adjustmentDate));

      const revenue = activeSales.reduce((acc, s) => roundMoney(acc + getNetSaleAmount(s)), 0);
      const retailRevenue = activeSales
        .filter((s) => (s.saleType || 'retail') !== 'wholesale')
        .reduce((acc, s) => roundMoney(acc + getNetSaleAmount(s)), 0);
      const wholesaleRevenue = activeSales
        .filter((s) => s.saleType === 'wholesale')
        .reduce((acc, s) => roundMoney(acc + getNetSaleAmount(s)), 0);
      const cogs = activeItems.reduce(
        (acc, i) => roundMoney(acc + getNetSaleItemStats(i).netLineCost),
        0
      );
      const retailCogs = activeItems
        .filter((i) => (i.saleType || 'retail') !== 'wholesale')
        .reduce((acc, i) => roundMoney(acc + getNetSaleItemStats(i).netLineCost), 0);
      const wholesaleCogs = activeItems
        .filter((i) => i.saleType === 'wholesale')
        .reduce((acc, i) => roundMoney(acc + getNetSaleItemStats(i).netLineCost), 0);
      const grossProfit = roundMoney(revenue - cogs);
      const totalExp = periodExpenses.reduce((acc, e) => roundMoney(acc + e.amount), 0);
      const customerCollectionsPeriod = customerPayments
        .filter((p) => inRange(p.paymentDate))
        .reduce((acc, p) => roundMoney(acc + Math.max(0, Number(p.amount) || 0)), 0);
      const openCustomerReceivables =
        customers.length > 0
          ? customers.reduce(
              (acc, c) => roundMoney(acc + Math.max(0, Number(c.outstandingBalance) || 0)),
              0
            )
          : activeSales.reduce(
              (acc, s) => roundMoney(acc + Math.max(0, Number(s.balanceDue) || 0)),
              0
            );

      const saleIdsWithReturnDocs = buildSaleIdsWithReturnDocs(salesReturns);
      const salesReturnsTotalPeriod = roundMoney(
        periodSalesReturns.reduce(
          (acc, r) => roundMoney(acc + Math.max(0, Number(r.totalReturnAmount) || 0)),
          0
        ) +
          activeSales.reduce(
            (acc, s) =>
              saleIdsWithReturnDocs.has(s.id)
                ? acc
                : roundMoney(acc + Math.max(0, Number(s.returnedAmount) || 0)),
            0
          )
      );
      const customerCashRefundsPeriod = roundMoney(
        periodSalesReturns.reduce(
          (acc, r) => roundMoney(acc + Math.max(0, Number(r.cashRefundAmount) || 0)),
          0
        ) +
          activeSales.reduce(
            (acc, s) =>
              saleIdsWithReturnDocs.has(s.id)
                ? acc
                : roundMoney(acc + Math.max(0, Number(s.cashRefunded) || 0)),
            0
          )
      );
      const customerCreditsIssuedPeriod = periodCustomerCredits.reduce(
        (acc, c) => roundMoney(acc + (Number(c.originalAmount) || 0)),
        0
      );
      const availableCustomerCreditsTotal =
        customerCredits.length > 0
          ? customerCredits.reduce(
              (acc, c) =>
                c.status !== 'exhausted' ? roundMoney(acc + (Number(c.remainingAmount) || 0)) : acc,
              0
            )
          : customers.reduce(
              (acc, c) => roundMoney(acc + Math.max(0, Number(c.creditBalance) || 0)),
              0
            );
      const damagedSalesReturnLoss = roundMoney(
        periodSalesReturns.reduce(
          (acc, r) => roundMoney(acc + Math.max(0, Number(r.totalDamagedCost) || 0)),
          0
        ) +
          activeSales.reduce(
            (acc, s) =>
              saleIdsWithReturnDocs.has(s.id)
                ? acc
                : roundMoney(acc + getNetSaleDamagedWriteOffCost(s)),
            0
          )
      );

      const grossPurchases = periodPurchases.reduce(
        (acc, p) => roundMoney(acc + p.totalAmount),
        0
      );
      const totalReturns = periodReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.totalReturnAmount) || 0)),
        0
      );
      const netPurchases = roundMoney(Math.max(0, grossPurchases - totalReturns));
      const cashRefundsFromSuppliers = periodReturns.reduce(
        (acc, r) => roundMoney(acc + (Number(r.cashRefundAmount) || 0)),
        0
      );
      const creditsIssuedPeriod = periodCredits.reduce(
        (acc, c) => roundMoney(acc + (Number(c.originalAmount) || 0)),
        0
      );
      const creditsAppliedPeriod = periodPurchases.reduce(
        (acc, p) => roundMoney(acc + (Number(p.creditApplied) || 0)),
        0
      );
      const availableCreditsTotal = supplierCredits.reduce(
        (acc, c) =>
          c.status !== 'exhausted' ? roundMoney(acc + (Number(c.remainingAmount) || 0)) : acc,
        0
      );

      const damagedExpiredMissingLoss = periodAdjustments.reduce(
        (acc, a) => roundMoney(acc + getStockAdjustmentWriteOffCost(a)),
        0
      );
      const netProfit = roundMoney(
        grossProfit - totalExp - damagedExpiredMissingLoss - damagedSalesReturnLoss
      );

      const ownerPersonalUseCost = periodWithdrawals.reduce(
        (acc, w) => roundMoney(acc + (Number(w.totalCost) || 0)),
        0
      );
      const closingFifoInventoryValue = computeInventoryValuationSummary(
        products,
        inventoryBatches
      ).totalFifoCostValue;

      const expByCat = new Map<string, number>();
      for (const e of periodExpenses) {
        expByCat.set(e.categoryName, roundMoney((expByCat.get(e.categoryName) || 0) + e.amount));
      }

      const rows: (string | number)[][] = [
        ['Total Sales Revenue', formatPKR(revenue)],
        ['  Retail Sales Revenue', formatPKR(retailRevenue)],
        ['  Wholesale Sales Revenue', formatPKR(wholesaleRevenue)],
        ['Less: Cost of Goods Sold (Historical Purchase Cost)', formatPKR(cogs)],
        ['  Retail COGS', formatPKR(retailCogs)],
        ['  Wholesale COGS', formatPKR(wholesaleCogs)],
        ['Gross Profit', formatPKR(grossProfit)],
        ['Gross Profit Margin', revenue > 0 ? `${((grossProfit / revenue) * 100).toFixed(2)}%` : '0.00%'],
        ['--- Operating Expenses & Inventory Write-Offs ---', ''],
        ...Array.from(expByCat.entries()).map(([cat, amt]) => [`Expense: ${cat}`, formatPKR(amt)]),
        ['Total Business Expenses', formatPKR(totalExp)],
        ['Less: Damaged / Expired / Missing Stock Loss (FIFO Cost)', formatPKR(damagedExpiredMissingLoss)],
        ['Less: Damaged Sales Return Write-Off Loss (FIFO Cost)', formatPKR(damagedSalesReturnLoss)],
        ['Net Profit / (Loss)', formatPKR(netProfit)],
        ['Net Profit Margin', revenue > 0 ? `${((netProfit / revenue) * 100).toFixed(2)}%` : '0.00%'],
        ['--- Customer Receivables, Returns & Store Credits (Non-P&L Cash Flow) ---', ''],
        ['Customer Collections Received (Period)', formatPKR(customerCollectionsPeriod)],
        ['Open Customer Receivables (All Time)', formatPKR(openCustomerReceivables)],
        ['Sales Returns Recorded (Period)', formatPKR(salesReturnsTotalPeriod)],
        ['Customer Cash Refunds Issued (Period)', formatPKR(customerCashRefundsPeriod)],
        ['Customer Store Credits Issued (Period)', formatPKR(customerCreditsIssuedPeriod)],
        ['Customer Store Credits Available (Open Balance)', formatPKR(availableCustomerCreditsTotal)],
        ['--- Purchases, Returns & Supplier Account (Non-P&L) ---', ''],
        ['Gross Purchases (Completed)', formatPKR(grossPurchases)],
        ['Less: Purchase Returns', formatPKR(totalReturns)],
        ['Net Purchases', formatPKR(netPurchases)],
        ['Cash Refunds Received from Suppliers', formatPKR(cashRefundsFromSuppliers)],
        ['Supplier Credits Issued (Period)', formatPKR(creditsIssuedPeriod)],
        ['Supplier Credits Applied to Purchases', formatPKR(creditsAppliedPeriod)],
        ['Available Supplier Credits (Open Balance)', formatPKR(availableCreditsTotal)],
        ['--- Owner Drawings & Inventory Valuation (Excluded from P&L Expenses) ---', ''],
        ['Owner Personal Use Withdrawals (Drawings @ FIFO Cost)', formatPKR(ownerPersonalUseCost)],
        ['Closing Inventory Value (Exact FIFO Cost)', formatPKR(closingFifoInventoryValue)],
      ];

      return {
        title: 'Profit & Loss Statement',
        subtitle: `Period: ${rangeLabel}`,
        columns: ['Line Item', 'Amount / Value'],
        rows,
        summaryLines: [
          { label: 'Revenue', value: formatPKR(revenue) },
          { label: 'Retail Sales', value: formatPKR(retailRevenue) },
          { label: 'Wholesale Sales', value: formatPKR(wholesaleRevenue) },
          { label: 'COGS', value: formatPKR(cogs) },
          { label: 'Gross Profit', value: formatPKR(grossProfit) },
          {
            label: 'Write-Off Loss',
            value: formatPKR(roundMoney(damagedExpiredMissingLoss + damagedSalesReturnLoss)),
          },
          { label: 'Net Profit', value: formatPKR(netProfit) },
          { label: 'Customer Collections', value: formatPKR(customerCollectionsPeriod) },
          { label: 'Open Receivables', value: formatPKR(openCustomerReceivables) },
          { label: 'Net Purchases', value: formatPKR(netPurchases) },
          { label: 'Owner Drawings (FIFO)', value: formatPKR(ownerPersonalUseCost) },
          { label: 'Closing FIFO Inventory', value: formatPKR(closingFifoInventoryValue) },
        ],
      };
    }

    case 'product_performance': {
      const perf = computeProductPerformance(products, saleItems, { fromDate, toDate });
      return {
        title: 'Product Performance Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: ['Product Name', 'Category', 'Brand', 'Qty Sold', 'Revenue (PKR)', 'Cost (PKR)', 'Gross Profit (PKR)', 'Margin %'],
        rows: perf.rows.map((r) => [
          r.productName,
          r.categoryName,
          r.brandName,
          r.quantitySold,
          roundMoney(r.revenue),
          roundMoney(r.cost),
          roundMoney(r.grossProfit),
          `${r.profitMarginPct}%`,
        ]),
        summaryLines: [
          { label: 'Products Evaluated', value: String(perf.rows.length) },
          {
            label: 'Total Units Sold',
            value: String(perf.rows.reduce((a, b) => a + b.quantitySold, 0)),
          },
          {
            label: 'Total Gross Profit',
            value: formatPKR(perf.rows.reduce((a, b) => roundMoney(a + b.grossProfit), 0)),
          },
        ],
      };
    }

    case 'monthly_business': {
      const monthBuckets = new Map<
        string,
        { sales: number; cogs: number; expenses: number; writeOffs: number; purchases: number; units: number }
      >();
      const ensure = (mk: string) => {
        if (!monthBuckets.has(mk)) {
          monthBuckets.set(mk, { sales: 0, cogs: 0, expenses: 0, writeOffs: 0, purchases: 0, units: 0 });
        }
        return monthBuckets.get(mk)!;
      };
      const saleIdsWithReturnDocs = buildSaleIdsWithReturnDocs(salesReturns);

      for (const s of sales) {
        if (s.status === 'cancelled' || !inRange(s.saleDate)) continue;
        const b = ensure(getMonthKey(s.saleDate));
        b.sales = roundMoney(b.sales + getNetSaleAmount(s));
        b.cogs = roundMoney(b.cogs + getNetSaleCost(s));
        b.units = roundStockQty(b.units + getNetSaleQuantity(s));
        if (!saleIdsWithReturnDocs.has(s.id)) {
          const dmgCost = getNetSaleDamagedWriteOffCost(s);
          if (dmgCost > 0) b.writeOffs = roundMoney(b.writeOffs + dmgCost);
        }
      }
      for (const sr of salesReturns) {
        if (!inRange(sr.returnDate)) continue;
        const cost = roundMoney(Math.max(0, Number(sr.totalDamagedCost) || 0));
        if (cost <= 0) continue;
        const b = ensure(getMonthKey(sr.returnDate));
        b.writeOffs = roundMoney(b.writeOffs + cost);
      }
      for (const e of expenses) {
        if (!inRange(e.expenseDate)) continue;
        const b = ensure(getMonthKey(e.expenseDate));
        b.expenses = roundMoney(b.expenses + e.amount);
      }
      for (const p of purchases) {
        if (p.status === 'cancelled' || !inRange(p.purchaseDate)) continue;
        const b = ensure(getMonthKey(p.purchaseDate));
        b.purchases = roundMoney(b.purchases + p.totalAmount);
      }
      for (const a of stockAdjustments) {
        if (!inRange(a.adjustmentDate)) continue;
        const cost = getStockAdjustmentWriteOffCost(a);
        if (cost <= 0) continue;
        const b = ensure(getMonthKey(a.adjustmentDate));
        b.writeOffs = roundMoney(b.writeOffs + cost);
      }

      const sortedKeys = Array.from(monthBuckets.keys()).sort();
      return {
        title: 'Monthly Business Summary Report',
        subtitle: `Period: ${rangeLabel}`,
        columns: ['Month', 'Units Sold', 'Sales (PKR)', 'COGS (PKR)', 'Gross Profit (PKR)', 'Expenses (PKR)', 'Net Profit (PKR)', 'Purchases (PKR)'],
        rows: sortedKeys.map((mk) => {
          const b = monthBuckets.get(mk)!;
          const gp = roundMoney(b.sales - b.cogs);
          const np = roundMoney(gp - b.expenses - b.writeOffs);
          return [
            formatMonthLabel(mk),
            b.units,
            b.sales,
            b.cogs,
            gp,
            b.expenses,
            np,
            b.purchases,
          ];
        }),
        summaryLines: [{ label: 'Months Included', value: String(sortedKeys.length) }],
      };
    }

    case 'yearly_business': {
      const yearBuckets = new Map<
        string,
        { sales: number; cogs: number; expenses: number; writeOffs: number; purchases: number; units: number }
      >();
      const ensure = (yr: string) => {
        if (!yearBuckets.has(yr)) {
          yearBuckets.set(yr, { sales: 0, cogs: 0, expenses: 0, writeOffs: 0, purchases: 0, units: 0 });
        }
        return yearBuckets.get(yr)!;
      };
      const saleIdsWithReturnDocs = buildSaleIdsWithReturnDocs(salesReturns);

      for (const s of sales) {
        if (s.status === 'cancelled') continue;
        const b = ensure(s.saleDate.slice(0, 4));
        b.sales = roundMoney(b.sales + getNetSaleAmount(s));
        b.cogs = roundMoney(b.cogs + getNetSaleCost(s));
        b.units = roundStockQty(b.units + getNetSaleQuantity(s));
        if (!saleIdsWithReturnDocs.has(s.id)) {
          const dmgCost = getNetSaleDamagedWriteOffCost(s);
          if (dmgCost > 0) b.writeOffs = roundMoney(b.writeOffs + dmgCost);
        }
      }
      for (const sr of salesReturns) {
        const cost = roundMoney(Math.max(0, Number(sr.totalDamagedCost) || 0));
        if (cost <= 0) continue;
        const b = ensure(sr.returnDate.slice(0, 4));
        b.writeOffs = roundMoney(b.writeOffs + cost);
      }
      for (const e of expenses) {
        const b = ensure(e.expenseDate.slice(0, 4));
        b.expenses = roundMoney(b.expenses + e.amount);
      }
      for (const p of purchases) {
        if (p.status === 'cancelled') continue;
        const b = ensure(p.purchaseDate.slice(0, 4));
        b.purchases = roundMoney(b.purchases + p.totalAmount);
      }
      for (const a of stockAdjustments) {
        const cost = getStockAdjustmentWriteOffCost(a);
        if (cost <= 0) continue;
        const b = ensure(a.adjustmentDate.slice(0, 4));
        b.writeOffs = roundMoney(b.writeOffs + cost);
      }

      const sortedYears = Array.from(yearBuckets.keys()).sort();
      return {
        title: 'Yearly Business Summary Report',
        subtitle: 'All Recorded Fiscal Years',
        columns: ['Year', 'Units Sold', 'Sales (PKR)', 'COGS (PKR)', 'Gross Profit (PKR)', 'Expenses (PKR)', 'Net Profit (PKR)', 'Purchases (PKR)'],
        rows: sortedYears.map((yr) => {
          const b = yearBuckets.get(yr)!;
          const gp = roundMoney(b.sales - b.cogs);
          const np = roundMoney(gp - b.expenses - b.writeOffs);
          return [yr, b.units, b.sales, b.cogs, gp, b.expenses, np, b.purchases];
        }),
        summaryLines: [{ label: 'Years Included', value: String(sortedYears.length) }],
      };
    }
  }
}

export async function exportReportPDF(report: ReportTableData, shopName: string): Promise<void> {
  const [{ default: jsPDF }, { default: autoTable }] = await Promise.all([
    import('jspdf'),
    import('jspdf-autotable'),
  ]);
  const doc = new jsPDF({ orientation: report.columns.length > 7 ? 'landscape' : 'portrait' });
  doc.setFontSize(16);
  doc.text(shopName || 'CareMart Shop Manager', 14, 16);
  doc.setFontSize(12);
  doc.text(report.title, 14, 24);
  doc.setFontSize(9);
  doc.setTextColor(100);
  doc.text(
    `${report.subtitle}  |  Generated: ${formatDateDDMMYYYY(getKarachiDateIso())} (Asia/Karachi)  |  Currency: PKR`,
    14,
    30
  );

  let startY = 36;
  if (report.summaryLines.length > 0) {
    doc.setTextColor(30);
    doc.setFontSize(9);
    const summaryText = report.summaryLines.map((s) => `${s.label}: ${s.value}`).join('   |   ');
    doc.text(summaryText, 14, 36);
    startY = 42;
  }

  autoTable(doc, {
    head: [report.columns],
    body: report.rows,
    startY,
    styles: { fontSize: 8, cellPadding: 2.5 },
    headStyles: { fillColor: [13, 148, 136], textColor: 255, fontStyle: 'bold' },
    alternateRowStyles: { fillColor: [248, 250, 252] },
  });

  const slug = report.title.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  doc.save(`${slug}_${getKarachiDateIso()}.pdf`);
}

export async function exportReportExcel(report: ReportTableData, shopName: string): Promise<void> {
  const XLSX = await import('xlsx');
  const headerRows: (string | number)[][] = [
    [shopName || 'CareMart Shop Manager'],
    [report.title],
    [report.subtitle],
    [`Generated: ${formatDateDDMMYYYY(getKarachiDateIso())} (Asia/Karachi)`, 'Currency: PKR'],
    [],
    ...report.summaryLines.map((s) => [s.label, s.value]),
    [],
    report.columns,
    ...report.rows,
  ];

  const ws = XLSX.utils.aoa_to_sheet(headerRows);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, report.title.slice(0, 31));
  const slug = report.title.toLowerCase().replace(/[^a-z0-9]+/g, '_');
  XLSX.writeFile(wb, `${slug}_${getKarachiDateIso()}.xlsx`);
}
