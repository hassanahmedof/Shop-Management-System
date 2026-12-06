# Care Mart (Hifazat Shop Management System) — Group 2 Scalability Implementation Plan (Consolidated Final Verification)

**Target Environment:**
- Firebase Project ID: `gen-lang-client-0942179409`
- Firestore Database ID: `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` (**REAL PRODUCTION DATA**)
- Status: **PLAN & CODE VERIFICATION ONLY — NO CODE, RULES, INDEXES, DATA, OR DEPLOYMENTS MODIFIED**
- Approval State: **NOT YET APPROVED FOR IMPLEMENTATION**

---

## Executive Accuracy Conclusion

**No — the naive `getAggregateFromServer` formulation in the earlier draft is NOT safe on its own for exact historical financial reporting.** Implementation must **not** begin until the **six mandatory architectural corrections** identified below are incorporated:

1. **Never query `where('status', '==', 'completed')` in Firestore aggregations or unpaid PO queries:** Every calculation in `analytics.ts`, `reports.ts`, `sellerAttribution.ts`, `PurchasesPage.tsx`, `SalesPage.tsx`, `StaffManagementPage.tsx`, and `googleSheetsMapper.ts` excludes cancelled records using `status !== 'cancelled'`. A Firestore `status == 'completed'` filter silently drops any historical or imported record missing a `status` field. **Required fix:** Compute active server totals using **`Total(all owner docs) − Total(status == 'cancelled')`**, and query unpaid POs by `balanceDue > 0` alone while filtering `p.status !== 'cancelled'` client-side.
2. **Preserve all three COGS / Profit source fields without substituting one for another:** The codebase intentionally uses `saleItems.lineCost` in some views (`computeDashboardSummary`, `AnalyticsPage` `pnlBreakdown`, `ReportsPage` `profit_loss`, `computeProductPerformance`), `sales.totalCost` in others (`buildSalesAndPnLSeries`, `buildProfitTrendSeries`, `computeMonthlyComparison`, `computeYearlyComparison`, `ReportsPage` `sales`/`monthly_business`/`yearly_business`, `Daily Summary`/`Monthly Summary` Sheets), and `sales.totalProfit` directly in others (`todayProfit`, `StaffManagementPage` `allTimeProfit`, `sellerAttribution.ts`). Each consumer must keep its exact source collection and field.
3. **Pre-rollout undated-record completeness verification:** Date-windowed listeners (`where(dateField, '>=', cutoff90d)`) and date-bounded `getAggregateFromServer` queries omit any document missing a valid `YYYY-MM-DD` date field. Before enabling windowing, run a read-only count check (`getCountFromServer(all)` vs `getCountFromServer(dateField >= '0000-00-00')`) and abort windowing / load legacy undated slice if any mismatch exists.
4. **Do NOT use `getAggregateFromServer` for grouped, joined, or multi-filtered metrics:** Firestore `sum()`/`count()` cannot join `saleItems` ↔ `sales` ↔ `products`, cannot `GROUP BY` `productId`/`categoryId`/`brandId`/`expense.categoryName`/`sellerKey`/`YYYY-MM`, and cannot compute equal-length prior-period comparisons (`computeProductPerformance`) or seller normalization (`OWNER_UNASSIGNED_ID`, `admin:*`, deleted staff). Those metrics **must** use bounded indexed `[fromDate, toDate]` queries with in-memory caching or cursor pagination.
5. **Fix Unpaid PO cancellation trap (`balanceDue > 0` persists on cancelled POs):** `purchasesService.ts` (`cancelPurchase`, lines 775–788) marks `status: 'cancelled'` and adjusts `supplier.outstandingBalance`, but leaves `purchase.balanceDue > 0` unchanged on the `purchase` doc. Therefore the live Unpaid PO listener (`where('balanceDue', '>', 0)`) must filter `p.status !== 'cancelled'` client-side, and PO detail/edit/cancel modals must fetch `purchaseItems` by `purchaseId` on demand.
6. **Protect Google Sheets & exports under windowing:** Delta Sheets sync must forbid `replace_sorted_summary` `batchClear` wipes, perform keyed in-place upserts on summary tabs, pass explicit `deletedIds`, compute delta closing stock without full-history `stockMovements` scans, and run manual JSON/Excel backups via 500-doc `startAfter(QueryDocumentSnapshot)` cursor pagination verified against `getCountFromServer`.

---

## 1. Metric-by-Metric Calculation & Data-Source Matrix

Every financial, operational, chart, report, and export metric in the codebase is documented below.
*(Note: Throughout the codebase, `roundMoney(v) = Math.round((v + Number.EPSILON) * 100) / 100` in `src/utils/formatters.ts`.)*

### 1.1 Dashboard KPIs & Charts (`src/pages/DashboardPage.tsx`, `src/utils/analytics.ts`)

| Metric / Widget | Source Collection(s) & Exact Fields | Exact Existing Code Formula | `getAggregateFromServer` Direct Support? | Revised Group 2 Retrieval Strategy | Parity Test Case |
|---|---|---|---|---|---|
| **Lifetime Revenue** (`overallRevenue`) | `sales`: `status`, `totalAmount` | `sales.filter(s => s.status !== 'cancelled').reduce(roundMoney(acc + s.totalAmount), 0)` (`analytics.ts:57,68-69`) | **Partial** (via **Total − Cancelled** `sum('totalAmount')`) | **`getAggregateFromServer` Total − Cancelled** on `sales`: `sum(all.totalAmount) − sum(status=='cancelled'.totalAmount)` | `T1-LifetimeKPIs` |
| **Lifetime COGS** (`overallCogs`) | `saleItems`: `status`, `lineCost` *(NOT `sales.totalCost`)* | `saleItems.filter(i => i.status !== 'cancelled').reduce(roundMoney(acc + i.lineCost), 0)` (`analytics.ts:58,79-80`) | **Partial** (via **Total − Cancelled** `sum('lineCost')`) | **`getAggregateFromServer` Total − Cancelled** on `saleItems` (`lineCost`), preserving exact source field | `T1-LifetimeKPIs` |
| **Lifetime Gross & Net Profit** (`overallGrossProfit`, `overallNetProfit`) | Derived from `overallRevenue`, `overallCogs`, `totalExpenses` | `GP = roundMoney(overallRevenue - overallCogs)`; `NP = roundMoney(GP - totalExpenses)` (`analytics.ts:106-107`) | **No** (derived subtraction across 3 collections) | Client subtraction using the 3 `getAggregateFromServer` outputs above | `T1-LifetimeKPIs` |
| **Lifetime Expenses & Purchases** (`totalExpenses`, `totalPurchases`) | `expenses`: `amount`; `purchases`: `status`, `totalAmount` | `expenses`: `sum(amount)` (`analytics.ts:88-89`); `purchases`: `filter(status !== 'cancelled').sum(totalAmount)` (`analytics.ts:59,97-98`) | `expenses`: **Yes** (`sum('amount')`); `purchases`: **Partial** (Total − Cancelled) | `expenses`: single `getAggregateFromServer` `sum('amount')`; `purchases`: Total − Cancelled `getAggregateFromServer` | `T1-LifetimeKPIs` |
| **Today Sales & Today Profit** (`todaySales`, `todayProfit`) | `sales`: `status`, `saleDate`, `totalAmount`, **`totalProfit`** | `s.status !== 'cancelled' && s.saleDate === todayIso` -> `sum(totalAmount)`, **`sum(totalProfit)`** (`analytics.ts:70-73`) | Not needed | **90-day live `onSnapshot` window** (today is always inside 90d; keeps exact `s.totalProfit`) | `T1-WindowKPIs` |
| **Current Month Sales, COGS, GP, Expenses, NP, Purchases** | `sales.totalAmount`, `saleItems.lineCost`, `expenses.amount`, `purchases.totalAmount` | `getMonthKey(date) === currentMonth` (`analytics.ts:74-105`) | Not needed | **90-day live `onSnapshot` window** (max month = 31 days < 90d; keeps real-time updates) | `T1-WindowKPIs` |
| **Inventory KPIs, Health, Alerts & Reorder Candidates** | `products`: `currentStock`, `purchasePrice`, `minStockLevel`, `maxStockLevel`, `expiryDate`, `isActive` | `totalStockQuantity`, `totalInventoryValue`, low/out/expired counts (`analytics.ts:116-142`; `DashboardPage.tsx:153-259`) | Not needed | **Live `products` listener** (small master catalog; unchanged) | `T1-InventoryLive` |
| **Sales Overview Chart** (`timeSeries`: `daily`/`weekly`/`monthly`/`yearly`, 4 modes) | `sales`: `status`, `saleDate`, `totalAmount`, **`totalCost`**; `expenses`: `expenseDate`, `amount` | `buildSalesAndPnLSeries(sales, expenses, granularity, fromDate, toDate)` (`analytics.ts:173-240`) | **No** (dynamic date buckets + weekly ISO grouping + dual fields) | Default 30d uses 90d live window; if `fromDate < cutoff90d`, trigger `ensureDateRangeLoaded(fromDate, toDate)` | `T2-CustomRange` |
| **Best Selling Products & Top Categories** (`productPerf`, `bestSellingRows`, `categoryChartData`) | `products` + `saleItems`: `status`, `saleDate`, `productId`, `categoryId`, `brandId`, `baseQuantity`/`quantity`, `lineTotal`, **`lineCost`** | `computeProductPerformance` (`analytics.ts:555-752`), including **prior equal-length period** `[prevFromDate, prevToDate]` for `decliningSales` | **No** (product join, group-by, prior-period delta) | Default 30d requires 60d total (fits 90d live window); if `fromDate < cutoff90d`, fetch `[prevFromDate, toDate]` on `saleItems` | `T2-ProductPerf` |
| **Monthly Growth Card** (`monthlyComp`, `growthChartData`) | `sales` (`totalAmount`, `totalCost`, `totalQuantity`), `purchases` (`totalAmount`), `expenses` (`amount`) | `computeMonthlyComparison` (`analytics.ts:398-460`) comparing current month vs previous month | Not needed | **90-day live `onSnapshot` window** covers current + previous month (~62 days max < 90d) | `T1-WindowKPIs` |
| **Inventory Charts** (`category`, `lowstock`, `bestselling`, `velocity`) | `products` + `productPerf` | `DashboardPage.tsx:172-228` | **No** | `products` live + `productPerf` range-backed | `T2-ProductPerf` |

### 1.2 Analytics Page (`src/pages/AnalyticsPage.tsx`)

| Analytics View / Metric | Source Collection(s) & Fields | Exact Existing Code Formula | `getAggregateFromServer` Support? | Revised Group 2 Retrieval Strategy | Parity Test Case |
|---|---|---|---|---|---|
| **Product Performance Tab** (Rankings, Top Categories, Top Brands, Declining Sales, All Products Table) | `products` (live filter on `categoryId`, `brandId`, `supplierId`), `saleItems` (`lineTotal`, `lineCost`, `baseQuantity`), `sales` (if `staffId` or `paymentMethod` filter active) | `filteredSales` -> `filteredSaleItems` -> `computeProductPerformance(..., {fromDate, toDate})` (`AnalyticsPage.tsx:176-216`) | **No** (multi-collection join + `matchesSellerFilter` + `GROUP BY` + prior period) | If `prevFromDate >= cutoff90d`, use live window; otherwise indexed fetch of `saleItems` (and `sales` if `staffId`/`paymentMethod` set) for `[prevFromDate, toDate]` with memory cache | `T2-ProductPerf` & `T6-MultiFilter` |
| **Monthly Comparison (`selectedMonth` vs `selectedMonth - 1`)** | `sales`, `purchases`, `expenses` (`totalAmount`, **`totalCost`**, `totalQuantity`, `amount`) | `computeMonthlyComparison(filteredSales, filteredPurchases, filteredExpenses, selectedMonth)` (`AnalyticsPage.tsx:244-247`) | **Partial** (only if **no** filters active; **No** if `staffId`/`paymentMethod`/`supplierId` active) | Unfiltered & within 90d -> live window; unfiltered & older -> 2-month Total − Cancelled `getAggregateFromServer` (or range fetch cached); **if any filter active** -> indexed fetch `[prevMonthStart, selectedMonthEnd]` | `T2-MonthlyComp` & `T6-MultiFilter` |
| **Yearly Comparison (`selectedYear` vs `selectedYear - 1`)** | `sales`, `purchases`, `expenses` (`totalAmount`, **`totalCost`**, `totalQuantity`, `amount`) | `computeYearlyComparison(filteredSales, filteredPurchases, filteredExpenses, selectedYear)` (`AnalyticsPage.tsx:249-252`) | **Partial** (only if **no** filters active) | **Unfiltered:** `getAggregateFromServer` Total − Cancelled per year (`curYear`, `prevYear`) for `sales`/`purchases`/`expenses`; **If `staffId`/`paymentMethod`/`supplierId` filter active:** indexed fetch `[prevYear-01-01, curYear-12-31]` | `T2-YearlyComp` & `T6-MultiFilter` |
| **Profit & Loss Tab (`pnlBreakdown`)** | `sales.totalAmount`, **`saleItems.lineCost`**, `expenses.amount` | `revenue = sum(activeSales.totalAmount)`, `cogs = sum(activeItems.lineCost)`, `GP = rev - cogs`, `NP = GP - totalExpenses`, margins (`AnalyticsPage.tsx:254-274`) | **Partial** (unfiltered only; **No** when `staffId`/`paymentMethod` active because `saleItems` lacks `paymentMethod` and `matchesSellerFilter` is complex) | Indexed `[fromDate, toDate]` fetch for `sales`, `saleItems`, `expenses` when `fromDate < cutoff90d` (reusing shared range cache) | `T2-PnL` & `T6-MultiFilter` |
| **Profit Trends Chart (`daily` or `monthly`, min 6 months)** | `sales` (`totalAmount`, **`totalCost`**), `expenses` (`amount`) | `buildProfitTrendSeries`: daily caps to 365d ending `toDate`; **monthly expands back at least 6 months** ending `getMonthKey(toDate)` (`analytics.ts:242-369`) | **No** (continuous daily/monthly bucket series + filters) | Automatically compute effective start `min(fromDate, 6MonthsBackStart)` when `profitGranularity === 'monthly'` and load `[effectiveStart, toDate]` via range cache | `T2-ProfitTrend` |
| **Seller Performance Breakdown & Chart (`sellerPerformanceRows`)** | `sales`: `status`, `saleDate`, `staffId`, `staffName`, `recordedByRole`, `paymentMethod`, `totalAmount`, **`totalCost`**, **`totalProfit`**, `totalQuantity` | `computeSellerPerformanceBreakdown` (`sellerAttribution.ts:321-423`) normalizing `OWNER_PRIMARY_ID`, `OWNER_UNASSIGNED_ID`, `admin:*`, `admin_uid:*`, `website_storefront`, active & deleted staff | **No** (custom `getSaleSellerKey` normalization + dynamic seller discovery) | Compute from fetched `[fromDate, toDate]` `sales` slice (and `buildSellerFilterOptions` discovers historical sellers within loaded/fetched range; see Section 2.4 for "All Time" mode) | `T4-SellerAttribution` |

### 1.3 Reports Page — All 10 `ReportType` Modes (`src/pages/ReportsPage.tsx`, `src/utils/reports.ts`)

| `ReportType` | Source Collection(s) & Fields | Existing Formula / Output | `getAggregateFromServer` Support? | Revised Group 2 Retrieval Strategy | Parity Test Case |
|---|---|---|---|---|---|
| `sales` | `sales` (`saleDate`, `saleNumber`, `paymentMethod`, `totalAmount`, **`totalCost`**, **`totalProfit`**, `totalQuantity`, `status`) + `saleItems`/`products` if product filter active | Row-by-row ledger + summary (`active.length`, `totalAmount`, `totalCost`, **`totalProfit`**) (`reports.ts:85-127`) | **No** (row list + product-item join) | Indexed `[fromDate, toDate]` `sales` query (+ `saleItems` if product/category/brand/supplier filter active) | `T3-Reports` |
| `seller_performance` | `sales` + `staffMembers` + `adminMembers` + `settings` | `computeSellerPerformanceBreakdown` (`reports.ts:129-173`) | **No** | Indexed `[fromDate, toDate]` `sales` query (or paginated all-time fetch if `fromDate` cleared) | `T3-Reports` & `T4-SellerAttribution` |
| `purchases` | `purchases` (`purchaseDate`, `purchaseNumber`, `supplierId`, `supplierName`, `paymentMethod`, `totalAmount`, `amountPaid`, `balanceDue`, `status`) | Row-by-row PO ledger + active totals (`reports.ts:175-205`) | **No** (row list) | Indexed `[fromDate, toDate]` `purchases` query | `T3-Reports` |
| `expenses` | `expenses` (`expenseDate`, `title`, `categoryName`, `paymentMethod`, `amount`, `notes`) | Row-by-row expense ledger + total (`reports.ts:207-229`) | **No** (row list) | Indexed `[fromDate, toDate]` `expenses` query | `T3-Reports` |
| `inventory` | `products` only | Live stock valuation (`currentStock * purchasePrice`, `currentStock * salePrice`) (`reports.ts:231-263`) | Not needed | Live `products` listener | `T3-Reports` |
| `stock_movements` | `stockMovements` (`movementDate`, `productId`, `productName`, `movementType`, `quantityChange`, etc.) | Row-by-row audit trail + product dimension filter (`reports.ts:265-285`) | **No** (row list) | Indexed `[fromDate, toDate]` `stockMovements` query | `T3-Reports` |
| `profit_loss` | `sales.totalAmount`, **`saleItems.lineCost`**, `expenses` (**grouped by `categoryName`**) | Exact `Revenue - sum(lineCost) = GP`, minus **per-category** expense lines (`reports.ts:287-327`) | **No** (`categoryName` group-by + joins) | Indexed `[fromDate, toDate]` fetch for `sales`, `saleItems`, `expenses` | `T3-Reports` |
| `product_performance` | `products` + `saleItems` (`lineTotal`, **`lineCost`**, `baseQuantity`) | `computeProductPerformance` (`reports.ts:329-357`) | **No** | Indexed `[prevFromDate, toDate]` fetch for `saleItems` (plus `sales` if `staffId`/`paymentMethod` set) | `T3-Reports` |
| `monthly_business` | `sales` (`totalAmount`, **`totalCost`**, `totalQuantity`), `expenses.amount`, `purchases.totalAmount` | Month-by-month table `[fromDate, toDate]` (`reports.ts:359-411`) | **Partial** (unfiltered only) | Indexed `[fromDate, toDate]` range fetch for filtered/multi-month ranges (<=12m), or per-month `getAggregateFromServer` Total − Cancelled when unfiltered > 12m | `T3-Reports` |
| `yearly_business` | `sales` (`totalAmount`, **`totalCost`**, `totalQuantity`), `expenses.amount`, `purchases.totalAmount` | **Ignores `fromDate`/`toDate`** — summarizes **All Recorded Fiscal Years** (`reports.ts:413-455`) | **Yes when unfiltered**; **No when filtered** | **Unfiltered:** Discover `minYear`/`maxYear` via `limit(1)` asc/desc queries (max 6 reads) then run Total − Cancelled `getAggregateFromServer` per year `[minYear..maxYear]`. **With filters:** paginated full query on filtered range/docs | `T3-Reports` & `T2-YearlyComp` |

### 1.4 Operational Pages (`SalesPage`, `PurchasesPage`, `ExpensesPage`, `StaffManagementPage`, `InventoryPage`)

| Page & Metric | Source Collection(s) & Fields | Exact Existing Code Formula | `getAggregateFromServer` Support? | Revised Group 2 Retrieval Strategy | Parity Test Case |
|---|---|---|---|---|---|
| **`SalesPage` KPIs:** Daily, Monthly, Yearly | `sales`: `status`, `saleDate`, `totalAmount` | `daily` (`=== todayIso`), `monthly` (`=== curMonth`), **`yearly` (`slice(0,4) === curYear`)** (`SalesPage.tsx:400-413`) | `yearly`: **Partial** (Total − Cancelled for `curYear-01-01..curYear-12-31`) | `daily` & `monthly` from 90d live window; **`yearly` from `getAggregateFromServer` Total − Cancelled** (`saleDate >= '${curYear}-01-01'`); list uses 90d + `"Load Older Sales"` (`QueryDocumentSnapshot` cursor); edit/cancel/detail loads `saleItems` by `saleId` if absent from 90d cache | `T1-WindowKPIs` & `T5-EditCancelOlder` |
| **`PurchasesPage` Supplier Balances & Unpaid POs** | `suppliers` (`totalPurchased`, `totalPaid`, `outstandingBalance`); `purchases` (`status`, `balanceDue`, `supplierId`) | `supplierStats` (`PurchasesPage.tsx:537-569`): sums from `suppliers` live + counts open POs `p.status !== 'cancelled' && p.balanceDue > 0` across **all ages** | Not needed | `suppliers` stays live; **dedicated live Unpaid PO listener** `where('ownerUid','==',uid), where('balanceDue','>',0), orderBy('balanceDue','desc')` + client filter `p.status !== 'cancelled'`, merged with 90d `purchases` + `"Load Older Purchases"`. View/Edit/Cancel fetches `purchaseItems` by `purchaseId` on demand | `T5-UnpaidPOs` & `T5-EditCancelOlder` |
| **`ExpensesPage` KPIs, Category Breakdown, Category Counts & 6-Mo Chart** | `expenses`: `expenseDate`, `amount`, `categoryId`, `categoryName` | `daily`, `monthly`, **`yearly`**, **`categoryBreakdown` (all-time)**, `expenseCategoryOptions` counts, `monthlyComparisonSeries` (last 6 months with expenses) (`ExpensesPage.tsx:75-138`) | `yearly`: **Yes**; `categoryBreakdown`: **Partial** (per known `categoryId` + completeness check) | `daily` & `monthly` from 90d window; **`yearly`** via `getAggregateFromServer`; **`monthlyComparisonSeries`** via indexed fetch of trailing 6+ months (`ExpensesPage` mount cache); **`categoryBreakdown` & counts** via per-category `getAggregateFromServer` `(ownerUid, categoryId)` **verified against `sum(all expenses)`** (if orphan categories exist where sum differs, fall back to paginated fetch of older `expenses`) + `"Load Older Expenses"` | `T6-ExpensesParity` |
| **`StaffManagementPage` Performance Cards & History** | `staffMembers` (live) + `sales` (`staffId`, `saleDate`, `status`, `totalAmount`, **`totalProfit`**, `paymentMethod`) | `staffPerformance` (`StaffManagementPage.tsx:192-250`): exact `s.staffId === member.id && s.status !== 'cancelled'` for Today, Week, Month, **All-Time** (`allTimeRevenue`, `allTimeProfit`, `cashTotal`, `onlineTotal`, `totalOrders`) | **Yes for known `staffMembers` cards** (Total − Cancelled per `staffId` + `paymentMethod`); **No** for `filteredStaffSalesHistory` | Daily/Weekly/Monthly from 90d live window; All-Time per `member.id` via Total − Cancelled `getAggregateFromServer` (`sales` with `(ownerUid, staffId)` & `(ownerUid, staffId, paymentMethod)`). `filteredStaffSalesHistory` (`lines 290-306`) uses 90d window + `"Load Older"` / date-range fetch when `historyFrom < cutoff90d` | `T4-StaffCardsParity` |
| **`InventoryPage` Stock Movements & Frequent Sort** | `products` (live) + `stockMovements` | Live product valuations/alerts; `stockMovements` log (50 default + "Show all") (`InventoryPage.tsx:142-145`) | Not needed | 90d live `stockMovements` + `"Load Older Movements"` cursor pagination; frequent sort intentionally reflects 90d recent activity | `T5-Pagination` |

### 1.5 Backups, Excel Workbook & Google Sheets Sync (14 Tabs)

| Output / Tab | Source Collection(s) & Fields | Existing Logic | Group 2 Strategy | Parity Test Case |
|---|---|---|---|---|
| **Manual JSON Backup (`SettingsPage.tsx:324-389`)** | All 15 shop collections (`settings`..`stockAdjustments`) | Reads live context state (only paginated `stockAdjustments` before) | **Full cursor-paginated Firestore export** (`startAfter(lastDoc)`, `limit(500)`) for all historical collections, verified against `getCountFromServer` | `T7-PaginatedExport` |
| **Excel 14-Tab Workbook (`sheetsWorkbookExport.ts`)** | `ShopSnapshotData` -> 14 tabs | Reads in-memory context state | Paginated full-history Firestore fetch (with optional `"Recent 90 Days"` vs `"Full History"` selector defaulting to **Full History** for complete archival accuracy) | `T7-PaginatedExport` |
| **Google Sheets Tabs 1–11 (`upsert_by_id`)** | `Products`, `Sales`, `Sale Items`, `Purchases`, `Purchase Items`, `Expenses`, `Suppliers`, `Categories & Brands`, `Stock Movements`, `Inventory Valuation`, `Low Stock & Expiry Alerts` | Full-table serialization -> `upsert_by_id` | **Delta mode:** Fetch & send only dirty entity IDs / `affectedDates`; send explicit `deletedIds` to mark `'Deleted'` (and **do not** falsely mark untouched `Categories & Brands` rows deleted during delta sync) | `T8-SheetsDeltaSync` |
| **Google Sheets Tabs 12–14 (`Daily Summary`, `Monthly Summary`, `Staff Performance`)** | `sales`, `purchases`, `expenses`, `stockMovements`, `products`, `staffMembers` | `replace_sorted_summary` overwrites from `A2` and **`batchClear`s trailing rows** (`server/googleSheetsService.ts:1109-1138`) | **Delta mode:** Server performs **keyed in-place upserts** by `(Date)`, `(Month, Year)`, and `(Staff ID, Date)` — **`batchClear` strictly forbidden in delta mode**! `Monthly Summary` recomputes affected months via Total − Cancelled `getAggregateFromServer`; `Daily Summary` uses live `totalInventoryValue` for today & 90d-window delta reconstruction for recent dates. **`Full Resync`:** 500-doc cursor streaming chunks with `429` retry + `chunkIndex === 0` clear | `T8-SheetsDeltaSync` |

---

## 2. Exact Architecture Needed to Preserve Historical Accuracy

### 2.1 Decision A Revised: **Option A2-Safe** (90-Day Hot Window + Uncancelled Server Aggregations + Unfiltered Unpaid PO Listener + Indexed On-Demand Range Cache)

1. **90-Day Rolling Hot Listeners (`ShopDataContext.tsx`):**
   - Bound owner `onSnapshot` listeners on `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements` to `where(dateField, '>=', cutoff90dIso), orderBy(dateField, 'desc')` (where `cutoff90dIso = addDaysToIso(getKarachiDateIso(), -89)`).
   - **Why 90 days?** It encompasses in real time: Today, Weekly, Current Month (max 31d), Previous Month for `Monthly Growth` (max 62d), and `DashboardPage` default 30d + 30d prior period `computeProductPerformance` (60d). **Initial dashboard boot requires zero historical date-range queries.**

2. **Pre-Rollout Legacy Completeness Guard (`verifyCollectionDateCompleteness`):**
   - Before activating windowed listeners for a shop, run a lightweight read-only check once per session (or cached in memory) comparing `getCountFromServer(collection(ownerUid == uid))` against `getCountFromServer(collection(ownerUid == uid, dateField >= '0000-00-00'))` across `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`.
   - **Rule:** If `allCount === datedCount` (which `firestore.rules` guarantees for all newer writes via `isValidDateStr`), windowing is 100% lossless. If `allCount > datedCount` (indicating rare legacy/migrated documents lacking a string date field), log a non-blocking warning and run a bounded cursor check to surface undated documents in memory so zero historical totals are ever silently dropped.

3. **Exact Active-Record Filtering Pattern (`Total − Cancelled`) for Server Aggregations:**
   - **NEVER** pass `where('status', '==', 'completed')` to `getAggregateFromServer` or unpaid PO queries.
   - Because `analytics.ts`, `reports.ts`, `SalesPage.tsx`, `PurchasesPage.tsx`, and `StaffManagementPage.tsx` define active records as **`status !== 'cancelled'`**:
     - For `sales` and `purchases` aggregations, always execute **2 parallel `getAggregateFromServer` queries**:
       1. `Q_all`: `where('ownerUid', '==', uid)` (+ optional date/staff/payment bounds) -> `{ totalAmount, totalCost, totalProfit, totalQuantity, count }`
       2. `Q_cancelled`: same constraints + `where('status', '==', 'cancelled')` -> `{ totalAmount, totalCost, totalProfit, totalQuantity, count }`
       3. `ActiveTotal = roundMoney(allSum - cancelledSum)`
     - This mathematically reproduces `status !== 'cancelled'` **with 100% accuracy** even if legacy documents have missing/undefined `status` or unexpected non-cancelled status values.
   - **Strict Field Preservation:**
     - `DashboardSummary.overallCogs` queries `saleItems` (`sum('lineCost')` via Total − Cancelled).
     - `DashboardSummary.overallRevenue`, `SalesPage` YTD, `StaffManagementPage` All-Time cards (`totalAmount`, **`totalProfit`**), and `yearly_business` / unfiltered `yearlyComp` (`totalAmount`, **`totalCost`**, `totalQuantity`) query `sales` using their exact respective fields.

4. **Dedicated Unpaid Purchase Orders Listener (All Ages, Cancellation-Safe):**
   - Attach a dedicated live owner `onSnapshot` listener on `purchases`:
     `where('ownerUid', '==', uid), where('balanceDue', '>', 0), orderBy('balanceDue', 'desc')`
     *(Index: `purchases: (ownerUid ASC, balanceDue DESC)` — intentionally **no** `where('status', '==', 'completed')` filter!)*
   - Merge into `purchases` state via `mergeByIdKeepingPrimary`, and let existing `PurchasesPage` logic filter `p.status !== 'cancelled' && p.balanceDue > 0`.
   - **Why this prevents silent bugs:**
     - Legacy POs missing `status` but having `balanceDue > 0` are still captured.
     - Cancelled POs where `purchasesService.ts:784` left `balanceDue > 0` unchanged on the `purchase` document are cleanly excluded client-side by `p.status !== 'cancelled'`.
   - **Verification Check against `Supplier.outstandingBalance`:** On `PurchasesPage` / Settings audit, verify `sum(openUnpaidPOs.balanceDue)` aligns with `sum(suppliers.outstandingBalance)` (and ensure PO detail / Edit / Cancel modals always call `fetchPurchaseItemsByPurchaseId(shopId, po.id)` if `purchaseItems` for that `po.id` aren't in the 90d cache).

5. **Indexed On-Demand Range Queries + Bounded In-Memory Range Cache (`ledgerQueryService.ts`):**
   - Expose `ensureDateRangeLoaded(fromDate, toDate, collectionsNeeded)` from `ShopDataContext` (used by `DashboardPage`, `AnalyticsPage`, `ReportsPage`, `ExpensesPage`, `StaffManagementPage`):
     - Whenever a view requests a range with `effectiveStart < cutoff90dIso` (including `prevFromDate` for `computeProductPerformance`, `prevMonthStart` for `Monthly Comparison`, or `6MonthsBackStart` for `Profit Trends` monthly series), fetch ONLY `[effectiveStart, cutoff90dIso)` from Firestore (plus merge seamlessly with live 90d docs via `mergeByIdKeepingPrimary`) and cache fetched range slices in memory by `(collectionName, dateRange)` with an LRU cap (e.g., max ~15,000 docs or clearable cache) so switching tabs/filters doesn't re-read Firestore repeatedly.
     - Show a subtle loading state while fetching historical slices (>90d) so stale/partial numbers are never misread as final totals.
   - **On-Demand Single-Parent Line Item Fetches (`salesService.ts`, `purchasesService.ts`, `SalesPage.tsx`, `PurchasesPage.tsx`):**
     - `editSale`, `cancelSale`, `editPurchase`, `cancelPurchase`, and receipt/PO detail drawers MUST check if `saleItemsBySaleId.get(id)` / `purchaseItemsByPo.get(id)` is missing when the parent receipt/PO is older than 90 days, and fetch line items via `where('ownerUid', '==', uid), where('saleId'/'purchaseId', '==', id)` (indexes **already exist**!) before allowing any view, edit, or FIFO reversal.
   - **Cursor Pagination ("Load Older"):**
     - `SalesPage`, `PurchasesPage`, `ExpensesPage`, `InventoryPage`, and `StaffManagementPage` History use `startAfter(QueryDocumentSnapshot)` + `limit(50)` (`orderBy(dateField, 'desc')`). Passing the `QueryDocumentSnapshot` cursor safely handles multiple transactions sharing the exact same `YYYY-MM-DD` date without skipping or duplicating rows.

6. **Handling `ExpensesPage` All-Time Category Breakdown & Counts Without Full Listener:**
   - Live window (90d) -> `daily`, `monthly`, recent rows.
   - Server aggregation -> `yearly` total (`expenseDate >= '${curYear}-01-01'`).
   - On `ExpensesPage` mount -> bounded fetch of trailing 6 months (for `monthlyComparisonSeries`) + **per-category `getAggregateFromServer`** using `(ownerUid ASC, categoryId ASC)` verified against `lifetimeKPIs.totalExpenses`:
     - If `sum(categorySums) === lifetimeKPIs.totalExpenses` (exact match), zero extra reads are needed for `categoryBreakdown` and `expenseCategoryOptions` counts.
     - If any historical expense has an unmatched/deleted `categoryId` (`sum(categorySums) !== lifetimeKPIs.totalExpenses`), fall back once to paginated `expenses` fetch and cache in memory so `categoryBreakdown` remains 100% exact.

7. **Handling `StaffManagementPage` vs `sellerAttribution.ts`:**
   - **`StaffManagementPage` (`staffPerformance` cards):** Keep exact `s.staffId === member.id` semantics. `dailyRevenue`, `weeklyRevenue`, `monthlyRevenue` use live 90d window; `allTimeRevenue`, `allTimeProfit` (`sum(totalProfit)`), `cashTotal`, `onlineTotal`, `totalOrders` use **Total − Cancelled `getAggregateFromServer`** per `member.id` (with `paymentMethod == 'Cash'` and `paymentMethod == 'Online'`).
   - **`AnalyticsPage` & `ReportsPage` (`seller_performance`, `buildSellerFilterOptions`, `StaffManagementPage` History):** Because `sellerAttribution.ts` normalizes missing `staffId`, `'owner'`, `OWNER_PRIMARY_ID`, `OWNER_UNASSIGNED_ID`, `admin:*`, `admin_uid:*`, `WEBSITE_STOREFRONT_ID`, and deleted staff, compute from the loaded/fetched `[fromDate, toDate]` `sales` slice (and allow explicit paginated historical load when filtering "All Time").

---

### 2.2 Decision B: Google Sheets Delta Sync, Keyed Summary Upserts & Chunked Full Resync

1. **Dirty Pointer Tracking (`backgroundTaskQueue.ts` + `sheetsSyncQueue`):**
   - Record `{ entityType, entityId, action ('upsert'|'delete'), affectedDates: ['YYYY-MM-DD'], deletedIds }` for each mutation (`createSale`, `editSale`, `cancelSale`, `createPurchase`, `editPurchase`, `cancelPurchase`, `paySupplierPurchaseBalance`, `createExpense`, `updateExpense`, `deleteExpense`, `adjustStock`, product/category/brand/supplier mutations).
   - **Rule compatibility:** Keep per-entity IDs in local IndexedDB queue (`backgroundTaskQueue.ts`) and keep `sheetsSyncQueue` writes within existing allowed fields (or minimally extend `isValidSheetsSyncJob` in `firestore.rules` with bounded `affectedDates`/`entityRefs` if cross-device delta tracking is needed; fall back to full recent-date delta window if queue metadata was compacted).
2. **Delta Execution (`syncMode: 'delta'`):**
   - Fetch ONLY dirty entity IDs (via `documentId() in` chunks of 10/30) and affected `YYYY-MM-DD` day slices from Firestore.
   - Keep payload well below `server.ts`'s `10mb` JSON limit (typical delta < 100 KB).
3. **Preserve Historical Rows on Summary Tabs (`server/googleSheetsService.ts` & `shared/googleSheetsSchema.ts`):**
   - Add explicit `syncMode: 'delta' | 'full_chunked'` on the `/api/admin/sheets/sync` payload.
   - In **`delta` mode**, **`rangesToClear` (`batchClear`) is STRICTLY FORBIDDEN on summary tabs (`Daily Summary`, `Monthly Summary`, `Staff Performance`)**. Instead, read existing key columns and match in place:
     - `Daily Summary`: match by **Col A (`Date`, formatted `DD-MM-YYYY`)** — update existing row or append new date row at bottom.
     - `Monthly Summary`: match by **Col A (`Month`) + Col B (`Year`)** — recompute only affected `YYYY-MM` months via **Total − Cancelled `getAggregateFromServer`** + month growth chain (`prevMonth`), and upsert in place.
     - `Staff Performance`: match by **Col A (`Staff ID`) + Col C (`Date`)** — upsert only affected `(staffId, date)` rows.
   - **Delta Closing Stock Value (`googleSheetsMapper.ts:348-366`):** In `delta` mode, never walk full historical `stockMovements`. Set Today's closing stock value directly from live `products` (`sum(currentStock * purchasePrice)`), and reconstruct only affected recent dates inside the 90-day live `stockMovements` window (if an edit touches a date older than 90 days, fetch `stockMovements` from that affected date forward to today once so closing stock stays exact).
4. **Deleted Records Handling (`editSale`, `deleteExpense`):**
   - Explicitly transmit `deletedSaleItemIds` / `deletedExpenseIds` so `server/googleSheetsService.ts` updates `Status = 'Deleted'` (adding/setting status handling for `Sale Items` and `Expenses` if deleted) without falsely scanning untouched rows like `Categories & Brands` when `Categories & Brands` wasn't sent.
5. **Chunked Full Resync (`syncMode: 'full_chunked'`):**
   - Triggered on initial connect or manual **"Full Resync"**: paginate Firestore in `500`-doc cursor batches, send sequential batches with `chunkIndex` / `totalChunks` (`chunkIndex === 0` clears stale trailing rows on summary tabs once; subsequent chunks upsert/append idempotently) with exponential backoff on HTTP `429` / `5xx`.

---

### 2.3 Decision C: Owner Write-Through Catalog Sync (Zero Owner Listeners) + Filtered Staff Listener

1. **Owner Side (`ShopDataContext.tsx`):**
   - **Remove BOTH owner `onSnapshot` listeners** (`staffCatalog` line ~880 and `storefrontCatalog` line ~884) and both reactive diff `useEffect`s (lines ~1108–1199 and ~1214–1313).
   - **Write-Through Projection Service (`catalogProjectionService.ts`):**
     - Add `syncCatalogProjectionsForProducts(shopId, productIds)` that reads current `products` (by ID chunk), referenced `categories`/`brands`, and `staffMembers`, and writes `staffCatalog/{productId}` and (if enabled) `storefrontCatalog/{productId}` immediately on every stock, product, category, brand, or website-order mutation (`productService.ts`, `purchasesService.ts`, `saleLedgerService.ts`, `salesService.ts`, `stockAdjustmentService.ts`, `categoryBrandService.ts`, `websiteOrderService.ts`).
     - Enqueue failed projection writes into `backgroundTaskQueue.ts` for automatic retry, plus provide **"Rebuild Catalog Projections"** in `SettingsPage.tsx` (cursor-paginated `rebuildAllCatalogProjections`).
   - **Staff Admin Workflows (`staffService.ts`, `StaffManagementPage.tsx`):** Fetch/update `staffCatalog` via paginated `getDocs` **only on demand** inside `createStaffMember`, `updateStaffMember`, and `resetStaffPassword`.
   - **Optional Storefront Setting:** Add `storefrontCatalogEnabled` shop setting (default `true` if existing `storefrontCatalog` docs are detected, so zero existing integrations break).
2. **Staff POS Side (`ShopDataContext.tsx:558`):**
   - Keep Staff `staffCatalog` live `onSnapshot` for real-time stock & `OfflineSyncContext` support, **narrowed with `where('isActive', '==', true), orderBy('name', 'asc')`** using the **already-existing** composite index `(allowedStaffUids CONTAINS, isActive ASC, name ASC)` in `firestore.indexes.json`!
3. **Future Public Storefront Rule:** Must always query `storefrontCatalog` with `where('ownerUid', '==', uid), where('isActive', '==', true), orderBy('name', 'asc'), limit(24)` and cursor pagination — never unfiltered full-collection `onSnapshot`.

---

## 3. Complete Risk Register & Concrete Engineering Solutions

| # | Historical Accuracy / Production Risk | Root Cause Proven in Code | Concrete Engineering Solution |
|---|---|---|---|
| 1 | **`where('status', '==', 'completed')` silently drops legacy records** | Codebase checks `status !== 'cancelled'` (`analytics.ts:57-59`, `reports.ts:89`, `PurchasesPage.tsx:546`), NOT `status === 'completed'`. Docs without `status` would vanish from `== 'completed'` queries. | Always compute server aggregations via **`Total(all) − Total(status == 'cancelled')`**, and query unpaid POs via `balanceDue > 0` without `status == 'completed'`. |
| 2 | **COGS divergence (`saleItems.lineCost` vs `sales.totalCost` vs `sales.totalProfit`)** | `computeDashboardSummary`, `pnlBreakdown`, `profit_loss`, `computeProductPerformance` sum `saleItems.lineCost`; charts, monthly/yearly comparisons, and `monthly_business`/`yearly_business` sum `sales.totalCost`; `todayProfit`/`StaffManagementPage`/`sellerAttribution` sum `sales.totalProfit`. Legacy/edited rows could differ. | Never substitute one field for another. Keep each metric bound to its exact original source field and run a pre-cutover read-only parity audit comparing `sum(saleItems.lineCost)` vs `sum(sales.totalCost)` vs `sum(sales.totalAmount - sales.totalProfit)`. |
| 3 | **Missing `saleDate` / `purchaseDate` / `expenseDate` / `movementDate` on legacy docs** | Windowed `where(dateField, '>=', ...)` omits documents missing the string date field. | Run `verifyCollectionDateCompleteness` (`getCountFromServer(all)` vs `getCountFromServer(dateField >= '0000-00-00')`). If any gap is detected, keep undated docs surfaced and never drop them silently. |
| 4 | **Cancelled POs still having `balanceDue > 0`** | `purchasesService.ts:784-788` sets `status: 'cancelled'` without zeroing `balanceDue` on the `purchase` doc. | Unpaid PO listener queries `where('balanceDue', '>', 0)`, then client filters `p.status !== 'cancelled' && p.balanceDue > 0`. Also cross-verify open unpaid sum vs `suppliers.outstandingBalance` in Settings diagnostics. |
| 5 | **Legacy PO missing `balanceDue` field** | `purchasesService.ts:457,774` has defensive fallback `curP.balanceDue ?? Math.max(0, totalAmount - amountPaid)`. | During pre-rollout audit, compare `sum(suppliers.outstandingBalance)` vs `sum(active unpaid POs with balanceDue > 0)`; flag any discrepancy for inspection without auto-mutating production data. |
| 6 | **Missing `saleItems` / `purchaseItems` on Edit or Cancel > 90 days ago** | `editSale`, `cancelSale`, `editPurchase`, `cancelPurchase`, and detail modals read `saleItemsBySaleId` / `purchaseItemsByPo`. Windowing leaves items >90d unloaded until requested. | Enforce pre-action async fetch by `saleId` / `purchaseId` (using existing `(ownerUid, saleId)` / `(ownerUid, purchaseId)` indexes) whenever line items are not in local state, blocking mutation until items arrive. |
| 7 | **Staff attribution edge cases & deleted staff** | `sellerAttribution.ts` handles missing `staffId`, `'owner'`, `OWNER_PRIMARY_ID`, `OWNER_UNASSIGNED_ID`, `admin:*`, `admin_uid:*`, `WEBSITE_STOREFRONT_ID`, and deleted staff names via `getSaleSellerKey`. `getAggregateFromServer` cannot execute this normalization. | Use `getAggregateFromServer` ONLY for `StaffManagementPage` exact `member.id` cards (`Total − Cancelled` per `member.id`); use fetched `[fromDate, toDate]` `sales` slices (plus optional paginated All-Time loader) for `computeSellerPerformanceBreakdown` and `buildSellerFilterOptions`. |
| 8 | **Float rounding variance (`roundMoney` iterative vs server `sum()`)** | App uses iterative `roundMoney(acc + x)` (`Math.round((v + EPSILON)*100)/100`); Firestore `sum()` adds raw IEEE-754 floats on the server, then client calls `roundMoney(serverSum)`. | Stored monetary fields are already written via `roundMoney` to 2 decimal places (`firestore.rules` + services). For 2-decimal inputs, difference is `0.00 PKR`. Parity tests verify `diff <= 0.01 PKR` (and `0.00 PKR` on standard 2-decimal records). |
| 9 | **`AnalyticsPage` `monthly` Profit Trend needing >= 6 months** | `buildProfitTrendSeries` (`analytics.ts:305-315`) automatically expands `'monthly'` start back 6 months even if UI `fromDate..toDate` is 30 days. | `AnalyticsPage` range loader calculates `effectiveStart = profitGranularity === 'monthly' ? min(fromDate, sixMonthsBackStart) : fromDate` before calling `ensureDateRangeLoaded`. |
| 10 | **`ExpensesPage` deleted/orphaned `expenseCategories` breaking per-category `getAggregateFromServer`** | Summing by active `expenseCategories` IDs misses any expense whose category document was deleted. | Compare `sum(perCategoryServerSums)` vs `lifetimeKPIs.totalExpenses`. Any non-zero delta automatically triggers paginated full `expenses` fallback fetch so `categoryBreakdown` is always 100% complete. |
| 11 | **Google Sheets `replace_sorted_summary` wiping old sheet rows** | `server/googleSheetsService.ts:1132-1137` calls `batchClear` on rows below incoming `summaryRows`. | Enforce server-side `syncMode: 'delta'` guard: skip `batchClear` completely and match/upsert summary tabs by key (`Date`, `Month+Year`, `Staff ID+Date`). |
| 12 | **Catalog write-through lag if offline mid-save** | Removing owner diff `useEffect` removes self-healing on next listener event. | Execute `syncCatalogProjectionsForProducts` in batch where <450 ops, queue failures in `backgroundTaskQueue`, and add `"Rebuild Catalog Projections"` button in `SettingsPage.tsx`. |
| 13 | **Deploying client queries before Firestore indexes are `Enabled`** | Any new query without an `Enabled` composite index throws `failed-precondition` for live users. | Strict two-step release: deploy `firestore.indexes.json` -> wait for 100% `Enabled` in Firebase Console -> only then deploy Group 2 client/server code. |

---

## 4. Revised Firestore Composite Index Matrix (`firestore.indexes.json`)

> **Cursor Pagination Note:** Group 2 uses `startAfter(QueryDocumentSnapshot)`. Firestore automatically appends `__name__` tie-breaking to document snapshots, safely ordering multiple transactions sharing the same `YYYY-MM-DD` date without adding `__name__` explicitly to `firestore.indexes.json`.

### 4.1 Already Existing Indexes (Verified in `firestore.indexes.json` — Keep As-Is)
- `saleItems`: `(ownerUid ASC, saleId ASC)` and `(ownerUid ASC, productId ASC)`
- `purchaseItems`: `(ownerUid ASC, purchaseId ASC)` and `(ownerUid ASC, productId ASC)`
- `purchases`: `(ownerUid ASC, supplierId ASC)`
- `staffCatalog`: `(allowedStaffUids CONTAINS, isActive ASC, name ASC)` *(ready for `isActive == true` filter!)*
- All 11 Group 1 indexes (`auditLogs`, `backups`, `stockAdjustments`, `websiteOrders`, `staffSales`).

### 4.2 New Composite Indexes Required for Group 2

| # | Collection | Exact Fields & Order | Required For |
|---|---|---|---|
| 1 | `sales` | `ownerUid ASC, saleDate DESC` | 90d live window, Load Older cursor pagination, `[from, to]` reports, completeness check, `yearly_business` min/max year discovery (`asc`/`desc` — Firestore can scan single-field reverse for `ASC`/`DESC` if needed; wait: **check**, Firestore single-equality `ownerUid == uid` + `orderBy(saleDate, 'asc')` vs `orderBy(saleDate, 'desc')`: explicit `ASC` index is also helpful if querying earliest year, or single index covers `DESC` while `(ownerUid ASC, saleDate ASC)` guarantees both directions without errors!) |
| 2 | `sales` | `ownerUid ASC, saleDate ASC` | `yearly_business` earliest-year `limit(1)` discovery (`orderBy('saleDate', 'asc')`) *(Firestore allows reverse scan of composite indexes ONLY when all fields reverse; `(ownerUid ASC, saleDate DESC)` reversed would require `ownerUid DESC`! So **`ownerUid ASC, saleDate ASC`** is explicitly needed for earliest-date `limit(1)`!)* |
| 3 | `sales` | `ownerUid ASC, status ASC, saleDate DESC` | **`Total − Cancelled`** `getAggregateFromServer` (cancelled subtraction across lifetime, YTD, `Monthly Comp`, `Yearly Comp`) |
| 4 | `sales` | `ownerUid ASC, staffId ASC, status ASC` | **`StaffManagementPage` All-Time cards** (`Total − Cancelled` per `member.id` revenue & profit) |
| 5 | `sales` | `ownerUid ASC, staffId ASC, paymentMethod ASC, status ASC` | **`StaffManagementPage` Cash/Online splits** (`Total − Cancelled` per `member.id` + `'Cash'` / `'Online'`) |
| 6 | `saleItems` | `ownerUid ASC, saleDate DESC` | 90d live window, Load Older, `[prevFromDate, toDate]` product performance & P&L |
| 7 | `saleItems` | `ownerUid ASC, status ASC, saleDate DESC` | Exact lifetime **`lineCost` COGS** `getAggregateFromServer` (`Total − Cancelled`) |
| 8 | `purchases` | `ownerUid ASC, purchaseDate DESC` | 90d live window, Load Older pagination, `[from, to]` purchase reports |
| 9 | `purchases` | `ownerUid ASC, purchaseDate ASC` | `yearly_business` earliest-year `limit(1)` discovery (`orderBy('purchaseDate', 'asc')`) |
| 10 | `purchases` | `ownerUid ASC, status ASC, purchaseDate DESC` | Lifetime / Monthly / Yearly `purchases` **`Total − Cancelled`** `getAggregateFromServer` |
| 11 | `purchases` | `ownerUid ASC, balanceDue DESC` | **Dedicated Unpaid PO Live Listener** (`balanceDue > 0` **without** `status == 'completed'`, preserving missing-`status` legacy POs) |
| 12 | `purchaseItems` | `ownerUid ASC, purchaseDate DESC` | 90d live window & historical purchase item range queries |
| 13 | `expenses` | `ownerUid ASC, expenseDate DESC` | 90d live window, Load Older, 6m comparison, `[from, to]` P&L/reports |
| 14 | `expenses` | `ownerUid ASC, expenseDate ASC` | `yearly_business` earliest-year `limit(1)` discovery (`orderBy('expenseDate', 'asc')`) |
| 15 | `expenses` | `ownerUid ASC, categoryId ASC` | `ExpensesPage` per-category `count()` + `sum('amount')` verified against `totalExpenses` |
| 16 | `stockMovements` | `ownerUid ASC, movementDate DESC` | 90d live window, Inventory Load Older pagination, `stock_movements` report |
| 17 | `stockMovements` | `ownerUid ASC, productId ASC, movementDate DESC` | Per-product stock ledger history lookup |
| 18 | `storefrontCatalog` *(if enabled)* | `ownerUid ASC, isActive ASC, name ASC` | Paginated public storefront queries (`limit(24)`) |

*(Note: Verify in Firebase Console whether `(ownerUid ASC, status ASC)` single-equality without `saleDate` is also needed for lifetime `where('ownerUid', '==', uid), where('status', '==', 'cancelled')` aggregations — wait: `(ownerUid ASC, status ASC, saleDate DESC)` covers `where('ownerUid','==',uid), where('status','==','cancelled')` **without** a `saleDate` clause because `(ownerUid, status)` is a prefix of `(ownerUid, status, saleDate)`!)*

---

## 5. Phased Implementation Order (For Approved Execution Only)

- **Phase 1 — Indexes & Query/Completeness Foundation:** Add Group 2 indexes to `firestore.indexes.json` (plus minimal bounded delta fields in `firestore.rules` only if persisting cross-device Sheets dirty refs); implement `ledgerQueryService.ts` (`Total − Cancelled` aggregations, `verifyCollectionDateCompleteness`, cursor pagination, bounded range cache, `fetchSaleItemsBySaleId` / `fetchPurchaseItemsByPurchaseId` helpers, upgraded `fetchAllStockAdjustmentsForExport`). **Deploy indexes first and verify `Enabled` before Phase 2.**
- **Phase 2 — Windowed Listeners, Server Aggregations & UI Historical Ranges:** Update `ShopDataContext.tsx` (90d windows + `balanceDue > 0` Unpaid PO listener + `lifetimeKPIs` + `ensureDateRangeLoaded`), `DashboardPage.tsx`, `SalesPage.tsx`, `PurchasesPage.tsx`, `ExpensesPage.tsx`, `StaffManagementPage.tsx`, `AnalyticsPage.tsx`, `ReportsPage.tsx`, `InventoryPage.tsx`, `salesService.ts`, `purchasesService.ts`.
- **Phase 3 — Catalog Projection Write-Through Sync:** Create `catalogProjectionService.ts`, wire write-through updates into all product/stock/order mutations, remove both owner catalog listeners & diff effects in `ShopDataContext.tsx`, add `isActive == true` on Staff `staffCatalog` listener, update `staffService.ts` / `StaffManagementPage.tsx` on-demand reads, add `storefrontCatalogEnabled` & `"Rebuild Catalog Projections"` in `SettingsPage.tsx`.
- **Phase 4 — Google Sheets Delta Sync, Keyed Upserts & Chunked Resync:** Update `backgroundTaskQueue.ts`, `GoogleSheetsSyncContext.tsx`, `googleSheetsMapper.ts`, `shared/googleSheetsSchema.ts`, and `server/googleSheetsService.ts` (`syncMode: 'delta' | 'full_chunked'`).
- **Phase 5 — Paginated Backups & Full-History Workbook Export:** Upgrade `handleManualBackupExport` (`SettingsPage.tsx`) and `exportAllTabsWorkbook` (`GoogleSheetsSyncContext.tsx`) to full cursor-paginated Firestore reads verified by `getCountFromServer`.

---

## 6. Automated Parity Test & Acceptance Checklist (Non-Production Only)

All automated tests run strictly in **Vitest / local Firebase Emulator** (zero writes or test data in production):

1. **`tests/group2CompletenessAndStatusParity.test.ts`:**
   - Fixture containing: active docs (`status: 'completed'`), **legacy docs with `status: undefined`**, **cancelled docs (`status: 'cancelled'`)**, duplicate same-day `saleDate`s, and undated legacy sentinel test.
   - Assert **`Total − Cancelled` `getAggregateFromServer`** matches `docs.filter(d => d.status !== 'cancelled')` to **`0.00 PKR`** on 2-decimal values (and `<= 0.01 PKR` tolerance documented only if arbitrary >2-decimal legacy floats exist).
   - Assert `verifyCollectionDateCompleteness` detects an omitted undated document (`allCount > datedCount`).
2. **`tests/group2DashboardAnalyticsParity.test.ts`:**
   - Multi-year fixture (e.g., 3+ years, >1,500 items, mixed `lineCost` vs `totalCost` edge case + cancelled bills).
   - Assert **100% parity** between full-in-memory legacy computation and Group 2 output across:
     - `computeDashboardSummary` (`overallRevenue`, `overallCogs` via `lineCost`, `overallGrossProfit`, `overallNetProfit`, `totalPurchases`, `totalExpenses`, `todaySales`, `todayProfit` via `totalProfit`, `monthly*`).
     - `AnalyticsPage` (`pnlBreakdown`, `computeProductPerformance` including 60d/custom prior period, `monthlyComp`, `yearlyComp`, `buildProfitTrendSeries` 6-month minimum monthly expansion, `sellerPerformanceRows` with multi-dimensional filters `productId + categoryId + brandId + supplierId + staffId + paymentMethod`).
3. **`tests/group2ReportsParity.test.ts`:**
   - Assert exact cell-by-cell CSV/table parity across **all 10 `ReportType` values** (`sales`, `seller_performance`, `purchases`, `expenses`, `inventory`, `stock_movements`, `profit_loss`, `product_performance`, `monthly_business`, `yearly_business`) for dates inside 90d, spanning 90d boundary, and >1 year old.
4. **`tests/group2SellerAndStaffParity.test.ts`:**
   - Fixture including missing `staffId`, `'owner'`, `owner_primary`, `owner_unassigned`, `admin:*`, `admin_uid:*`, `website_storefront`, active staff, deleted staff, Cash/Online split, and cancelled sales.
   - Assert exact parity for both `StaffManagementPage` (`staffPerformance` + `allTimeProfit`) and `sellerAttribution.ts` (`computeSellerPerformanceBreakdown` + `buildSellerFilterOptions`).
5. **`tests/group2UnpaidPoAndFifoEdit.test.ts`:**
   - Fixture containing active PO > 180d old with `balanceDue > 0`, legacy PO > 180d old **missing `status`** with `balanceDue > 0`, and **cancelled PO with stale `balanceDue > 0`**.
   - Assert `supplierStats.openUnpaidCount` & `Pay Due` include the first two and exclude the cancelled PO; assert `editSale`, `cancelSale`, and `cancelPurchase` on >90d records fetch full `saleItems` / `purchaseItems` by parent ID and preserve exact FIFO batch restoration.
6. **`tests/group2ExpensesAndPagination.test.ts`:**
   - Assert `ExpensesPage` `yearly`, 6-month chart, and `categoryBreakdown` (both all-known categories and orphaned deleted-category fallback) match 100%; assert `startAfter(QueryDocumentSnapshot)` pagination across >1,200 docs with 30+ same-day transactions yields zero missed/duplicated documents (`exportedCount === serverCount`).
7. **`tests/group2CatalogProjectionParity.test.ts`:**
   - Assert write-through `staffCatalog` & `storefrontCatalog` outputs match legacy reactive diff outputs after `createProduct`, `updateProduct`, `createSale`, `editSale`, `createPurchase`, `adjustStock`, `createWebsiteOrder`, and `updateStaffMember`; verify Staff query filters `isActive == true`.
8. **`tests/group2GoogleSheetsDeltaSync.test.ts`:**
   - Assert delta sync updates affected `Daily Summary` / `Monthly Summary` / `Staff Performance` keys **without `batchClear` or erasing older rows**; assert deleted `Expenses` & removed `Sale Items` mark `'Deleted'`; assert untouched `Categories & Brands` stay `'Active'`; assert chunked `Full Resync` (>1,000 rows + simulated `429` retry) produces zero duplicates; assert delta `Closing Stock Value` matches live inventory.
9. **Static & Build Gate:** `npm run lint`, `npx eslint firestore.rules`, `npm test`, `npm run build` all pass with zero warnings/errors.

---

## 7. Rollback Plan

1. **Indexes Are Purely Additive:** Deploying Group 2 entries in `firestore.indexes.json` cannot break Group 1 queries; rollback requires zero index removal.
2. **Feature-Flagged Cutover:** Guard Group 2 listener windowing and delta Sheets sync behind runtime flags (`ENABLE_GROUP2_WINDOWING`, `ENABLE_GROUP2_SHEETS_DELTA`) so reverting returns immediately to Group 1 behavior with **zero data migration or cleanup**.
3. **Compatible Document Schemas:** `staffCatalog`, `storefrontCatalog`, and all ledger collections retain their exact schemas and document IDs. Re-enabling owner listeners reconciles any state immediately.
4. **Backward-Compatible Sheets Server Endpoint:** `/api/admin/sheets/sync` accepts both legacy full payloads and new `delta` / `full_chunked` payloads.

---

## 8. Decisions Requiring Explicit User Approval Before Implementation

Please confirm approval on these items before any code, `firestore.rules`, or `firestore.indexes.json` edits start:
1. **Approve Revised Decision A (`Option A2-Safe`):** 90-day rolling hot listeners (`sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`) + `Total − Cancelled` `getAggregateFromServer` (preserving exact `saleItems.lineCost` vs `sales.totalCost` vs `sales.totalProfit`) + pre-rollout undated-doc completeness guard + `balanceDue > 0` Unpaid PO listener (client-filtered `status !== 'cancelled'`) + indexed `[fromDate, toDate]` range cache.
2. **Approve Revised Decision B (Google Sheets Delta Sync):** Entity/date-scoped delta sync + keyed in-place summary upserts (no `batchClear` on delta) + explicit `deletedIds` + delta closing stock + 500-doc chunked Full Resync.
3. **Approve Decision C (Catalog Write-Through Sync):** Remove owner `staffCatalog`/`storefrontCatalog` listeners & reactive diff loops, replace with write-through `syncCatalogProjectionsForProducts`, add Staff `isActive == true` filter, and add `storefrontCatalogEnabled` + Settings `"Rebuild Catalog Projections"` button.
4. **Approve Group 2 Firestore Indexes (Section 4.2):** Approve creating and deploying the 18 composite indexes in `firestore.indexes.json` and confirming all are `Enabled` before deploying client changes.
5. **Confirm Sequential Phase Order & Non-Production Verification:** Approve proceeding Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5 strictly with Vitest / Emulator verification and zero production database writes.


---

## 9. Group 2 Implementation Summary & Pre-Publish Index Checklist

All 5 implementation phases of Group 2 Scalability have been completed locally with **zero modifications to production Firestore data, `firestore.rules`, or live deployments**.

### 9.1 Implemented Changes Summary

1. **Phase 1 — Query Foundation & Indexes (`firestore.indexes.json`, `src/services/ledgerQueryService.ts`):**
   - Added all **18 Group 2 composite indexes** to `firestore.indexes.json` (lines 215–366).
   - Implemented `ledgerQueryService.ts` with `Total − Cancelled` `getAggregateFromServer` helpers (preserving `sales.totalAmount`, `saleItems.lineCost`, `sales.totalCost`, and `sales.totalProfit` per-metric), `verifyCollectionDateCompleteness` undated-document completeness checks, `startAfter(QueryDocumentSnapshot)` cursor pagination, bounded in-memory range cache + `ensureDateRangeLoaded`, on-demand `fetchSaleItemsBySaleId` / `fetchPurchaseItemsByPurchaseId`, and `fetchFullShopSnapshotPaginated`.
2. **Phase 2 — Windowed Listeners, Server Aggregations & UI Historical Ranges (`ShopDataContext.tsx`, operational & reporting pages, `salesService.ts`, `purchasesService.ts`):**
   - Bounded live owner listeners for `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, and `stockMovements` to the rolling **90-day hot window**, plus a dedicated live **Unpaid Purchase Orders** listener (`balanceDue > 0`, client-filtered `status !== 'cancelled'`) so unpaid PO balances of any age remain visible while excluding cancelled POs.
   - Wired `DashboardPage`, `AnalyticsPage`, `ReportsPage`, `SalesPage`, `PurchasesPage`, `ExpensesPage`, `StaffManagementPage`, and `InventoryPage` to server aggregations, `"Load Older"` cursor pagination, on-demand date-range loading (including 6-month `monthly` profit trends and prior-period product performance), and pre-action parent line-item loading for >90-day edits/cancellations.
3. **Phase 3 — Owner Catalog Write-Through Sync (`catalogProjectionService.ts`, `ShopDataContext.tsx`, `staffService.ts`, `SettingsPage.tsx`, write services):**
   - Removed both full-collection owner `onSnapshot` listeners (`staffCatalog`, `storefrontCatalog`) and reactive diff loops; replaced them with immediate write-through projection updates (`syncCatalogProjectionsForProducts`) plus retry queueing and `"Rebuild Catalog Projections"` in `SettingsPage.tsx`.
   - Narrowed Staff POS `staffCatalog` listener with `where('isActive', '==', true), orderBy('name', 'asc')` and switched staff admin catalog updates to on-demand reads.
4. **Phase 4 — Google Sheets Delta Sync, Keyed Summary Upserts & Chunked Full Resync (`GoogleSheetsSyncContext.tsx`, `googleSheetsMapper.ts`, `server/googleSheetsService.ts`, `server.ts`, `ExpensesPage.tsx`, `SettingsPage.tsx`):**
   - Restricted signature comparison to the hot window so viewing older reports never triggers full-sheet resyncs.
   - Added `syncMode: 'delta'` (entity/date-scoped reads, explicit `deletedIds` handling, delta `Expenses` Status column, keyed in-place updates on `Daily Summary` / `Monthly Summary` / `Staff Performance` with `batchClear` disabled) and `syncMode: 'full_chunked'` (500-row streaming chunks with exponential backoff retry on HTTP `429`/`5xx`).
5. **Phase 5 — Paginated Manual Backups & Full-History Excel Workbook Export (`ledgerQueryService.ts`, `sheetsWorkbookExport.ts`, `GoogleSheetsSyncContext.tsx`, `SettingsPage.tsx`):**
   - Upgraded both manual JSON backup export and 14-tab Excel workbook export to use `fetchFullShopSnapshotPaginated` (`limit(500)` + `startAfter`), failing safely if `getCountFromServer` detects incomplete counts rather than writing partial backups.

### 9.2 Verification Results (Local / Non-Production)

- **Vitest (`npm test`):** **42 test files passed, 206 tests passed** (including `group2LedgerQuery.test.ts`, `group2Phase2Parity.test.ts`, `group2Phase3CatalogSync.test.ts`, `group2Phase4SheetsSync.test.ts`, and `group2Phase5ExportPagination.test.ts`).
- **TypeScript (`npx tsc --noEmit`):** Passed with **0 errors**.
- **Security Rules Lint (`npx eslint firestore.rules`):** Passed with **0 errors**.
- **Production Build (`npm run build`):** Passed cleanly — generated frontend `dist/index.html` + assets and backend `dist-server/server.js` (`187.7 kb`).

### 9.3 Manual Firebase Console Index Creation Checklist (Required Before Publishing)

Before deploying or publishing the Group 2 build to the live app, manually create all **18 composite indexes** below in **Firebase Console** for:
- **Firebase Project:** `gen-lang-client-0942179409`
- **Firestore Database:** `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`
- **Query Scope for all 18 indexes:** `Collection`

Wait until every index shows status **Enabled** before publishing.

| # | Collection ID | Fields to Index (in exact order & direction) | Query Scope |
|---|---|---|---|
| 1 | `sales` | `ownerUid` (Ascending), `saleDate` (Descending) | Collection |
| 2 | `sales` | `ownerUid` (Ascending), `saleDate` (Ascending) | Collection |
| 3 | `sales` | `ownerUid` (Ascending), `status` (Ascending), `saleDate` (Descending) | Collection |
| 4 | `sales` | `ownerUid` (Ascending), `staffId` (Ascending), `status` (Ascending) | Collection |
| 5 | `sales` | `ownerUid` (Ascending), `staffId` (Ascending), `paymentMethod` (Ascending), `status` (Ascending) | Collection |
| 6 | `saleItems` | `ownerUid` (Ascending), `saleDate` (Descending) | Collection |
| 7 | `saleItems` | `ownerUid` (Ascending), `status` (Ascending), `saleDate` (Descending) | Collection |
| 8 | `purchases` | `ownerUid` (Ascending), `purchaseDate` (Descending) | Collection |
| 9 | `purchases` | `ownerUid` (Ascending), `purchaseDate` (Ascending) | Collection |
| 10 | `purchases` | `ownerUid` (Ascending), `status` (Ascending), `purchaseDate` (Descending) | Collection |
| 11 | `purchases` | `ownerUid` (Ascending), `balanceDue` (Descending) | Collection |
| 12 | `purchaseItems` | `ownerUid` (Ascending), `purchaseDate` (Descending) | Collection |
| 13 | `expenses` | `ownerUid` (Ascending), `expenseDate` (Descending) | Collection |
| 14 | `expenses` | `ownerUid` (Ascending), `expenseDate` (Ascending) | Collection |
| 15 | `expenses` | `ownerUid` (Ascending), `categoryId` (Ascending) | Collection |
| 16 | `stockMovements` | `ownerUid` (Ascending), `movementDate` (Descending) | Collection |
| 17 | `stockMovements` | `ownerUid` (Ascending), `productId` (Ascending), `movementDate` (Descending) | Collection |
| 18 | `storefrontCatalog` | `ownerUid` (Ascending), `isActive` (Ascending), `name` (Ascending) | Collection |
