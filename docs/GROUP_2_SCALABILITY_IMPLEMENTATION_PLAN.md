# Care Mart (Hifazat Shop Management System) — Group 2 Scalability Implementation Plan

**Target Environment:**
- Firebase Project ID: `gen-lang-client-0942179409`
- Firestore Database ID: `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` (**REAL PRODUCTION DATA**)
- Status: **PLAN ONLY — NO CODE, RULES, INDEXES, DATA, OR DEPLOYMENTS MODIFIED**

**Reference Documents Reviewed:**
- `docs/LONG_TERM_SCALABILITY_PERFORMANCE_AUDIT.md`
- `docs/GROUP_1_SCALABILITY_IMPLEMENTATION_REPORT.md`
- `docs/PRODUCTION_BUILD_VERIFICATION_REPORT.md`
- `docs/FIREBASE_USAGE_COST_AUDIT.md`

---

## 1. Current Code Findings (Exact File Paths & Functions)

### 1.1 Unbounded Full-History Owner Listeners (`src/contexts/ShopDataContext.tsx`)
While Group 1 bounded `inventoryBatches` (`status == 'active'`), `stockAdjustments` (`limit(100)`), `auditLogs` (`limit(100)`), `backups` (`limit(50)`), `staffSales` (`syncedToLedger == false`), and `websiteOrders` (active statuses), `ShopDataContext.tsx` (`subscribeOwnerCollections`, lines ~834–885) still attaches **unbounded `onSnapshot` listeners** to six core historical/transactional collections:
1. `sales` (full history — every receipt ever recorded)
2. `saleItems` (full history — multiple line items per sale, typically the largest collection)
3. `purchases` (full history — every PO ever recorded)
4. `purchaseItems` (full history — multiple line items per PO)
5. `expenses` (full history)
6. `stockMovements` (full history — grows on every sale, purchase, edit, cancel, and stock adjustment)

### 1.2 Full Live Listeners for Derived Catalogs (`src/contexts/ShopDataContext.tsx`, `StaffPortalView.tsx`, `OfflineSyncContext.tsx`, `useSalesAssistant.ts`)
- **Owner `staffCatalog` listener (`ShopDataContext.tsx`, line ~880):** Subscribes to the entire `shops/{uid}/staffCatalog` collection live, solely to drive a reactive diff effect (`ShopDataContext.tsx`, lines ~1108–1199) that compares `products` against `staffCatalog` and batch-writes updates whenever products/categories/brands/staff change.
- **Owner `storefrontCatalog` listener (`ShopDataContext.tsx`, line ~884):** Subscribes to the entire `shops/{uid}/storefrontCatalog` collection live, solely to drive a reactive diff effect (`ShopDataContext.tsx`, lines ~1214–1313) syncing `products` into `storefrontCatalog`. Note: `src/App.tsx` confirms **no public storefront customer UI route is currently mounted in this repo**; `storefrontCatalog` and `storefront/meta` are maintained for external/future storefront consumers and `websiteOrderService.ts` (`createWebsiteOrder` / `updateWebsiteOrderStatus` stock adjustments on `Pending Confirmation` orders).
- **Staff `staffCatalog` listener (`ShopDataContext.tsx`, line ~558):** Queries `where('allowedStaffUids', 'array-contains', user.uid)` without filtering `isActive == true`, even though `firestore.indexes.json` (lines 183–190) already defines `(allowedStaffUids CONTAINS, isActive ASC, name ASC)`. Consumed by `OfflineSyncContext.tsx` (`applyPendingSalesToCatalog`), `StaffPortalView.tsx` (`effectiveCatalog`), and `src/hooks/useSalesAssistant.ts` (lines 61, 111–115).
- **Staff Management Consumers:** `src/pages/StaffManagementPage.tsx` (lines ~351, ~396, ~475, ~515) passes owner `staffCatalog` into `createStaffMember`, `updateStaffMember`, and `resetStaffPassword` in `src/services/staffService.ts`.

### 1.3 Downstream Consumers Assuming Full In-Memory History
All analytics, pages, and services currently read directly from `ShopDataContext` arrays:
- **`src/utils/analytics.ts` & `src/pages/DashboardPage.tsx`:**
  - `computeDashboardSummary` computes **lifetime** (`overallRevenue`, `overallCogs`, `overallGrossProfit`, `overallNetProfit`, `totalPurchases`, `totalExpenses`), **current month**, and **today** KPIs.
  - **Important COGS nuance:** `computeDashboardSummary` (lines 79–84), `AnalyticsPage.tsx` (`pnlBreakdown`, lines 258–266), and `src/utils/reports.ts` (`profit_loss`) compute COGS by summing **`saleItems.lineCost`**, whereas `buildSalesAndPnLSeries`, `computeMonthlyComparison`, `computeYearlyComparison`, and `reports.ts` (`monthly_business`, `yearly_business`, `sales`) sum **`sales.totalCost`**. Both fields are written by `saleLedgerService.ts` / `salesService.ts`, and any optimization must preserve both calculations accurately.
  - `DashboardPage.tsx` defaults `[fromDate, toDate]` to the last 30 days (`addDaysToIso(todayIso, -29)`) and calls `computeProductPerformance`, which ALSO reads the **prior equal-length period** (`[prevFromDate, prevToDate]`, i.e., **60 days** on initial render).
- **`src/pages/SalesPage.tsx`:** Displays daily/monthly/yearly totals, searchable receipt list with `saleItemsBySaleId`, customer WhatsApp CSV export on `filteredSales` (line ~1057), and Edit/Cancel modals (`editSale` / `cancelSale` in `src/services/salesService.ts`).
- **`src/pages/PurchasesPage.tsx`:** Displays **all open unpaid POs** (`p.status !== 'cancelled' && p.balanceDue > 0`) regardless of PO age (`supplierStats.openUnpaidCount`, `openUnpaidBySupplier`, `Pending Only` filter, lines ~543–579), `Pay Due`, and Edit/Cancel PO. Note: `cancelPurchase` in `src/services/purchasesService.ts` already falls back to querying `purchaseItems` by `purchaseId` using the existing `(ownerUid, purchaseId)` index.
- **`src/pages/ExpensesPage.tsx`:** Displays daily/monthly/yearly totals, 6-month `monthlyComparisonSeries`, category breakdown, and `expenseCategories` usage counts.
- **`src/pages/StaffManagementPage.tsx`:** Computes per-staff daily, weekly, monthly, and **all-time** revenue, profit, cash/online split, and order counts (lines ~191–250).
- **`src/pages/AnalyticsPage.tsx` & `src/pages/ReportsPage.tsx` (`src/utils/reports.ts`):** Support arbitrary `[fromDate, toDate]` custom date filters, `yearly_business` across all recorded years, `monthly_business`, `seller_performance`, `product_performance`, `stock_movements`, and `profit_loss`.
- **`src/pages/InventoryPage.tsx`:** Displays `stockMovements` tab (already sliced to 50 with a "Show all" toggle) and uses recent `stockMovements` for frequent-product sorting (line ~143).

### 1.4 Google Sheets Synchronization Bottlenecks
(`src/contexts/GoogleSheetsSyncContext.tsx`, `src/services/googleSheetsMapper.ts`, `src/services/backgroundTaskQueue.ts`, `src/services/sheetsQueueService.ts`, `shared/googleSheetsSchema.ts`, `server.ts`, `server/googleSheetsService.ts`, `firestore.rules`)
1. **100% Full-Table Payloads:** `GoogleSheetsSyncContext.tsx` (lines ~70–168, ~697) serializes and transmits all rows across all 14 tabs (`Sales`, `Sale Items`, `Purchases`, `Purchase Items`, `Expenses`, `Stock Movements`, `Daily Summary`, `Monthly Summary`, `Staff Performance`, etc.) on almost every sync. `server.ts` enforces a `10mb` JSON body limit on `POST /api/admin/sheets/sync`, which will eventually reject full payloads.
2. **`replace_sorted_summary` Data-Loss Risk Under Windowing:** `server/googleSheetsService.ts` (`syncSpreadsheetTabs`, lines ~989, ~1109–1138) implements `Daily Summary`, `Monthly Summary`, and `Staff Performance` using `syncMode: 'replace_sorted_summary'` (defined in `shared/googleSheetsSchema.ts`), which overwrites starting at `A2` and **`batchClear`s trailing rows**. If `ShopDataContext` switches to windowed history without changing Sheets sync, incremental syncs would **erase historical summary rows in Google Sheets**.
3. **`Daily Summary` Closing Stock Dependency:** `googleSheetsMapper.ts` (`mapDailySummaryRows`, lines ~348–366) walks **all `stockMovements` in memory** backwards from `currentTotalInventoryValue` to reconstruct every historical day's closing stock value—which fails once `stockMovements` is windowed.
4. **Queue Granularity & Rule Constraints:** `sheetsSyncQueue` (`sheetsQueueService.ts` + `firestore.rules` `isValidSheetsSyncJob`, lines 810–830) currently stores only `targetSheets` (tab names) and uses `.hasOnly([...])`, without entity IDs or affected dates.
5. **Deleted Line Items / Expenses:** `editSale` deletes removed `saleItems` docs and `deleteExpense` deletes `expenses` docs. Delta `upsert_by_id` alone would leave stale rows in Sheets unless deleted IDs are explicitly handled.

### 1.5 Historical Backup & Workbook Export Gaps
- **`src/pages/SettingsPage.tsx` (`handleManualBackupExport`, line ~324):** Exports in-memory `ShopDataContext` arrays directly. Once Group 2 windows live listeners, unpaginated JSON export would silently omit records older than the live window.
- **`src/services/historyPaginationService.ts` (`fetchAllStockAdjustmentsForExport`, line ~264):** Uses a single unpaginated `getDocs` call without cursor pagination or chunk caps.
- **`src/contexts/GoogleSheetsSyncContext.tsx` (Excel Workbook Export):** Exports from in-memory context state rather than full paginated Firestore reads.

---

## 2. Recommended Decisions (A, B, and C) with Reasons & Trade-Offs

### Decision A: Unbounded History Strategy — **Recommend Option A2 (Hybrid Hot-Window + Unpaid PO Listener + Server Aggregations + Indexed On-Demand Queries)**

| Criterion | Option A1: Pre-Aggregated Rollup Docs (`dailySummaries`, `monthlySummaries`, `allTime`) | Option A2: 90-Day Hot Window + Unpaid PO Listener + `getAggregateFromServer` + Indexed Queries **(RECOMMENDED)** |
|---|---|---|
| **Lifetime Accuracy & Production Safety** | High drift risk: requires full historical backfill across real production data; every `createSale`/`editSale`/`cancelSale`/`deleteExpense` must patch multiple summary docs cleanly. | **Zero backfill & zero drift:** `getAggregateFromServer` (`count()`, `sum()`) computes exact lifetime, YTD, and per-staff totals directly over authoritative source collections. |
| **Firestore Rules & Transaction Limits** | Requires new collections + strict schema validators in `firestore.rules`, plus 4–8 extra writes per sale/purchase transaction (tightening `saleLedgerService.ts` 500-write batch limit). | **Zero `firestore.rules` changes** for history reads; zero extra transaction writes; zero risk to existing FIFO/ledger write batches. |
| **Custom Filters & Reports** | Cannot answer multi-dimensional filters (`productId`, `categoryId`, `brandId`, `paymentMethod`, `staffId`, `computeProductPerformance` prior window) without still querying raw docs. | Indexed `[fromDate, toDate]` queries fetch exact slices on demand when users filter older than 90 days or run `ReportsPage`/`AnalyticsPage` historical reports. |
| **Initial Load Cost** | Lowest reads on boot (~15–120 docs), but requires maintaining separate rollup pipelines forever. | Small bounded live listeners (**last 90 days**, covering 30d default dashboard + 30d prior comparison = 60d + active month/quarter) + small open unpaid PO listener + ~10 server aggregation calls (~1 read unit per 1,000 index entries scanned). |
| **Long-Term Ceiling** | Scales indefinitely for fixed KPIs. | Ideal up to **50k–100k+ docs** per collection; if a shop later grows beyond 100k+ docs, **closed-month immutable read caches** (optional Phase 6) can be layered cleanly on top without touching live write transactions. |

**Recommendation A Summary:** Adopt **A2** (`90-day` rolling live window on `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`; dedicated live listener for open unpaid `purchases` where `status == 'completed' && balanceDue > 0`; `getAggregateFromServer` for lifetime/YTD/staff KPIs; cursor pagination for "Load Older"; and indexed range fetches for historical Analytics/Reports/Edit modals).

---

### Decision B: Google Sheets Sync Strategy — **Recommend Delta Entity/Date Sync + Keyed Summary Upserts + Chunked Full Resync**

- **How it works:**
  1. **Dirty Pointer Tracking:** Track `{ entityType, entityId, action ('upsert'|'delete'), affectedDates: ['YYYY-MM-DD'], deletedIds }` per queued mutation in memory/IDB (`backgroundTaskQueue.ts`) and persist bounded summary metadata in `sheetsSyncQueue` (falling back safely to a recent-date sync window if queue metadata was compacted).
  2. **Delta Execution (`syncMode: 'delta'`):** Instead of serializing full `ShopDataContext` arrays, `executeSync` fetches ONLY the dirty entities (by ID) and ONLY the affected single-day (`saleDate == dt` / `purchaseDate == dt` / `expenseDate == dt`) slices from Firestore, maps ONLY those rows, and transmits a small delta payload (<100 KB typical).
  3. **Preserve Historical `Daily Summary`, `Monthly Summary`, and `Staff Performance` Rows:** Replace destructive `replace_sorted_summary` behavior during delta syncs with **keyed in-place upserts** on `server/googleSheetsService.ts`:
     - `Daily Summary`: match by col A (`Date`) — update affected dates, append new dates, **never `batchClear` older dates**. For delta `Closing Stock Value`, record live `currentTotalInventoryValue` for today (and intra-day stock delta only across recent window dates), rather than scanning all-time `stockMovements`.
     - `Monthly Summary`: match by `(Month, Year)` — recompute/upsert only affected `YYYY-MM` months using `getAggregateFromServer` (for `Sales Revenue`, `COGS`, `Purchases`, `Expenses`).
     - `Staff Performance`: match by `(Staff ID, Date)` — upsert only affected `(staffId, date)` rows.
  4. **Deleted Record Handling:** Pass explicit deleted IDs (`deletedIds`) so `upsert_by_id` tabs update `Status = 'Deleted'` (for `Expenses`/`Sale Items`) or `'Cancelled'` rather than leaving phantom active rows.
  5. **Chunked Full Resync & Retries:** On initial Sheet link or manual `Full Resync`, paginate Firestore in `500`-doc cursor batches and stream chunked `POST /api/admin/sheets/sync` requests (<2 MB / ~500 rows per batch) with exponential backoff on `429` / `5xx` rate limits and idempotent upsert matching so interrupted resyncs resume cleanly without duplicates.

**Trade-off:** Slightly more server mapping logic in `server/googleSheetsService.ts`, in exchange for O(dirty records) bandwidth/API quota instead of O(all historical data), eliminating `10mb` payload failures and eliminating historical sheet erasure.

---

### Decision C: `staffCatalog` & `storefrontCatalog` Strategy — **Recommend Owner Write-Through Sync (Zero Owner Listeners) + Filtered Staff Listener**

1. **Owner Side:**
   - **Remove BOTH owner live listeners** (`staffCatalog` line 880 and `storefrontCatalog` line 884) and remove both full-collection diff `useEffect`s (lines 1108–1199, 1214–1313) from `ShopDataContext.tsx`.
   - **Replace with targeted write-through helper (`syncCatalogDocsForProductIds`):** Whenever a mutation modifies products, stock, categories, brands, or staff access (`saleLedgerService.ts`, `salesService.ts`, `purchasesService.ts`, `stockAdjustmentService.ts`, `productService.ts`, `categoryBrandService.ts`, `websiteOrderService.ts`), synchronize ONLY the affected product IDs (`where(documentId(), 'in', chunk)`) into `staffCatalog` and (when enabled) `storefrontCatalog` atomically or immediately post-commit with retry via `backgroundTaskQueue`.
   - **On-Demand Staff Catalog Sync:** Update `staffService.ts` (`createStaffMember`, `updateStaffMember`, `resetStaffPassword`) and `StaffManagementPage.tsx` to load/update `staffCatalog` via paginated `getDocs` on demand only when staff membership or active status changes.
   - **Optional Storefront Flag:** Add a shop-level setting `storefrontCatalogEnabled` (defaulting `true` if `storefrontCatalog` already has docs, so existing behavior never breaks silently) plus a manual **"Rebuild Catalog Projections"** action in `SettingsPage.tsx`.
2. **Staff POS Side (`ShopDataContext.tsx:558`):**
   - Keep the staff `staffCatalog` live listener for real-time stock visibility and `OfflineSyncContext` resilience, **narrowed with `where('isActive', '==', true)` + `orderBy('name', 'asc')`** using the **already-existing** Firestore index `(allowedStaffUids CONTAINS, isActive ASC, name ASC)`.
   - Plan an optional **Phase 4b delta cache** (`updatedAt > lastSyncedAt` + IndexedDB snapshot) if any shop exceeds ~1,500–2,000 active SKUs.
3. **Public Storefront Spec:** Any future public storefront consumer must use cursor-paginated `limit(24)` queries on `storefrontCatalog` with `(ownerUid ASC, isActive ASC, name ASC)`—never an unfiltered full-collection `onSnapshot`.

**Trade-off:** Eliminates 100% of owner-side catalog listener reads and reactive diff storms at negligible cost (1–5 targeted doc writes per product/stock mutation).

---

## 3. Exact Proposed Implementation Phases

### Phase 1 — Indexes, Rules Prep & Query/Pagination Service Foundation
- Add the new Group 2 composite indexes to `firestore.indexes.json` (see Section 4).
- Deploy indexes first (before releasing client queries that depend on them).
- Optionally add bounded delta-tracking fields (`dirtyMeta` / `deletedIds` capped lists) to `isValidSheetsSyncJob` in `firestore.rules` (only if persisting job-level IDs to `sheetsSyncQueue`; if tracked locally in `backgroundTaskQueue` + recent affected date list, even `firestore.rules` changes can be kept minimal).
- Create `src/services/ledgerQueryService.ts` (and extend `src/services/historyPaginationService.ts`):
  - `fetchPaginatedCollectionPage(...)` using `QueryDocumentSnapshot` cursors (`startAfter(lastDoc)` — safely handles multiple transactions on the same `YYYY-MM-DD`).
  - `fetchAllDocsPaginated(shopId, collectionName, orderField, pageSize = 500, onProgress)` using `startAfter(lastDoc)` cursor loop (also upgrading `fetchAllStockAdjustmentsForExport`).
  - `fetchDateRangeCollection(...)` (`where(dateField, '>=', fromDate), where(dateField, '<=', toDate), orderBy(dateField, 'desc')`).
  - `fetchShopAggregateKPIs(shopId, monthStartIso, todayIso)` using `getAggregateFromServer` (`count()`, `sum()`).
  - Single-parent lookup helpers (`fetchSaleItemsBySaleId`, `fetchPurchaseItemsByPurchaseId` — already partially in `salesService.ts`/`purchasesService.ts`, standardize them).

### Phase 2 — Windowed Live Listeners, Server Aggregations & On-Demand UI History
- **`src/contexts/ShopDataContext.tsx`:**
  - Replace the 6 unbounded owner listeners (`sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`) with **90-day windowed** listeners (`where(dateField, '>=', cutoff90dIso), orderBy(dateField, 'desc')`).
  - Add dedicated **Open Unpaid PO listener** on `purchases`: `where('ownerUid', '==', uid), where('status', '==', 'completed'), where('balanceDue', '>', 0), orderBy('balanceDue', 'desc')`, merged by ID (`mergeByIdKeepingPrimary`) with the 90-day `purchases` listener and on-demand loaded pages. Ensure `purchaseItems` for any unpaid PO older than 90 days are fetched cleanly when inspected/edited/cancelled.
  - Expose `hasOlderSales`, `hasOlderPurchases`, `hasOlderExpenses`, `hasOlderStockMovements`, `loadOlderSales()`, `loadOlderPurchases()`, `loadOlderExpenses()`, `loadOlderStockMovements()`, `lifetimeKPIs` (refreshed via `getAggregateFromServer` on boot and invalidated cleanly after ledger mutations), and `ensureDateRangeLoaded(fromDate, toDate)`.
- **Page & Service Integrations:**
  - `DashboardPage.tsx`: Use `lifetimeKPIs` for all-time & YTD KPI cards (`overallRevenue`, `overallCogs` via `saleItems.lineCost` sum, `overallGrossProfit`, `overallNetProfit`, `totalPurchases`, `totalExpenses`), while using live 90-day window for Today, Current Month, and default 30d+30d `computeProductPerformance`. Automatically trigger `ensureDateRangeLoaded` if user picks `fromDate < cutoff90d`.
  - `SalesPage.tsx` & `salesService.ts`: Add "Load Older Sales" pagination button; use `lifetimeKPIs` for yearly/all-time summary; ensure `editSale` / `cancelSale` / `SalesPage` detail drawer fetch `saleItems` by `saleId` when absent from window.
  - `PurchasesPage.tsx` & `purchasesService.ts`: Merge open unpaid PO listener so `supplierStats.openUnpaidCount`, `openUnpaidBySupplier`, `Pending Only` filter, and `Pay Due` remain 100% exact for POs of any age; add "Load Older Purchases" button.
  - `ExpensesPage.tsx`: Use `getAggregateFromServer` for yearly total + 6-month/all-time category breakdown if outside 90d window; add "Load Older Expenses" button.
  - `StaffManagementPage.tsx`: Use `getAggregateFromServer` grouped/queried per `staffId` (`status == 'completed'`) for lifetime/YTD staff totals (`allTimeRevenue`, `allTimeProfit`, `cashTotal`, `onlineTotal`, `totalOrders`).
  - `AnalyticsPage.tsx` & `ReportsPage.tsx` (`utils/reports.ts`): Fetch exact `[fromDate, toDate]` slices on demand when requested range precedes `cutoff90d` (showing loading indicator during historical fetch; caching recently fetched ranges in memory by `[fromDate, toDate]`). For `yearly_business`, compute per-year summaries via `getAggregateFromServer` by year range rather than downloading every receipt.
  - `InventoryPage.tsx`: Add "Load Older Movements" cursor pagination for `stockMovements`.

### Phase 3 — Write-Through `staffCatalog` & `storefrontCatalog` Sync (Zero Owner Listeners)
- Create `src/services/catalogProjectionService.ts`:
  - `syncCatalogProjectionsForProducts(shopId, productIds, options)` — batch-reads current `products`, referenced `categories`/`brands`, and `staff` access list, and writes updated `staffCatalog/{productId}` and (if enabled) `storefrontCatalog/{productId}` docs in chunks (`<= 450` writes per batch).
  - `rebuildAllCatalogProjections(shopId, onProgress)` — cursor-paginated manual repair/rebuild utility for `SettingsPage.tsx`.
- Wire `syncCatalogProjectionsForProducts` into `productService.ts`, `purchasesService.ts`, `saleLedgerService.ts`, `salesService.ts`, `stockAdjustmentService.ts`, `categoryBrandService.ts`, and `websiteOrderService.ts`.
- Remove owner `staffCatalog` listener, owner `storefrontCatalog` listener, and both diff `useEffect`s from `ShopDataContext.tsx`.
- Update `staffService.ts` / `StaffManagementPage.tsx` to read/update `staffCatalog` on demand when staff permissions/status change.
- Update Staff `staffCatalog` listener (`ShopDataContext.tsx:558`) to add `where('isActive', '==', true), orderBy('name', 'asc')`.

### Phase 4 — Google Sheets Delta Sync, Keyed Summary Upserts & Chunked Full Resync
- **`src/services/backgroundTaskQueue.ts` & `src/contexts/GoogleSheetsSyncContext.tsx`:**
  - Queue dirty entity IDs (`sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`, `products`), `deletedIds`, and `affectedDates` (`YYYY-MM-DD`).
  - Update `executeSync` to build **delta payloads** by querying Firestore ONLY for queued entity IDs / `affectedDates`, plus targeted `getAggregateFromServer` totals for affected `YYYY-MM` months (`Monthly Summary`) and affected `(staffId, date)` pairs (`Staff Performance`).
  - Pass delta-safe `Daily Summary` closing stock value (current live `totalInventoryValue` for today, or delta-adjusted for recent affected dates) instead of walking full `stockMovements`.
  - On `Full Resync` / initial Sheet connection: stream `500`-doc cursor pages from Firestore and upload sequential chunked payloads (`chunkIndex`, `totalChunks`, `syncMode: 'full_chunked'`) with retry + exponential backoff on `429`.
- **`server/googleSheetsService.ts` & `shared/googleSheetsSchema.ts`:**
  - Support `syncMode: 'delta' | 'full_chunked'`:
    - In `delta` mode: use keyed row matching & in-place upsert/append for `Daily Summary` (key: col A `Date`), `Monthly Summary` (key: col A `Month` + col B `Year`), and `Staff Performance` (key: col A `Staff ID` + col C `Date`) — **never `batchClear` historical rows**.
    - Apply explicit `deletedIds` status updates (`'Deleted'`) on `upsert_by_id` tabs; never falsely mark untouched `Categories & Brands` rows deleted during delta sync.
    - In `full_chunked` mode: `chunkIndex === 0` initializes/clears `replace_sorted_summary` tabs once; subsequent chunks append/upsert cleanly.

### Phase 5 — Paginated Backup, Stock Adjustment Export & Workbook Export
- **`src/pages/SettingsPage.tsx` (`handleManualBackupExport`):**
  - Replace direct reads of windowed `ShopDataContext` arrays with paginated cursor fetches (`fetchAllDocsPaginated(..., pageSize = 500, onProgress)`) across `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`, `stockAdjustments`, `auditLogs`, `products`, `categories`, `brands`, `suppliers`, `staff`, and `websiteOrders`. Display clear progress feedback (`"Exporting sales 1,500..."`).
- **`src/services/historyPaginationService.ts` (`fetchAllStockAdjustmentsForExport`):**
  - Convert from single unpaginated `getDocs` to cursor loop (`startAfter(lastDoc)`, `limit(500)`).
- **`src/contexts/GoogleSheetsSyncContext.tsx` (Excel Workbook Export):**
  - Use paginated Firestore fetches for full-history workbook export (or allow user to export "Full History" vs "Current Date Range").

---

## 4. Required Firestore Indexes (`firestore.indexes.json`)

### 4.1 Already Existing Indexes Verified in `firestore.indexes.json` (No Change Needed)
- `saleItems`: `(ownerUid ASC, saleId ASC)` & `(ownerUid ASC, productId ASC)`
- `purchaseItems`: `(ownerUid ASC, purchaseId ASC)` & `(ownerUid ASC, productId ASC)`
- `purchases`: `(ownerUid ASC, supplierId ASC)`
- `staffCatalog`: `(allowedStaffUids CONTAINS, isActive ASC, name ASC)` *(ready for Staff `isActive == true` filter!)*
- All 11 Group 1 indexes (`auditLogs`, `backups`, `stockAdjustments`, `websiteOrders`, `staffSales`).

### 4.2 New Composite Indexes Required for Group 2
> Note: Cursor pagination uses `startAfter(QueryDocumentSnapshot)`, which automatically tie-breaks multiple documents sharing the same `saleDate` / `purchaseDate` / `expenseDate` / `movementDate` via document ID without needing an extra `__name__` field in `firestore.indexes.json`.

| # | Collection | Fields & Order | Purpose | Exists Now? |
|---|---|---|---|---|
| 1 | `sales` | `ownerUid ASC, saleDate DESC` | 90-day live window, Load Older pagination, `[from, to]` reports/analytics | **No (New)** |
| 2 | `sales` | `ownerUid ASC, status ASC, saleDate DESC` | `getAggregateFromServer` completed sales by date/year/month, delta sheet queries | **No (New)** |
| 3 | `sales` | `ownerUid ASC, staffId ASC, status ASC` *(or + `saleDate DESC`)* | Per-staff lifetime & range revenue/profit `getAggregateFromServer` | **No (New)** |
| 4 | `saleItems` | `ownerUid ASC, saleDate DESC` | 90-day live window, Load Older, `[from, to]` product performance | **No (New)** |
| 5 | `saleItems` | `ownerUid ASC, status ASC, saleDate DESC` | Exact `lineCost` COGS `getAggregateFromServer` (lifetime, YTD, monthly) | **No (New)** |
| 6 | `purchases` | `ownerUid ASC, purchaseDate DESC` | 90-day live window, Load Older pagination, `[from, to]` reports | **No (New)** |
| 7 | `purchases` | `ownerUid ASC, status ASC, purchaseDate DESC` | Completed purchases lifetime/monthly `getAggregateFromServer` | **No (New)** |
| 8 | `purchases` | `ownerUid ASC, status ASC, balanceDue DESC` | Dedicated live listener for **ALL open unpaid POs** (`balanceDue > 0`) | **No (New)** |
| 9 | `purchaseItems` | `ownerUid ASC, purchaseDate DESC` | 90-day live window & historical purchase item range queries | **No (New)** |
| 10 | `expenses` | `ownerUid ASC, expenseDate DESC` | 90-day live window, Load Older, `[from, to]` reports & 6m comparison | **No (New)** |
| 11 | `stockMovements` | `ownerUid ASC, movementDate DESC` | 90-day live window, Inventory Load Older pagination, reports | **No (New)** |
| 12 | `stockMovements` | `ownerUid ASC, productId ASC, movementDate DESC` | Per-product stock ledger history lookup | **No (New)** |
| 13 | `storefrontCatalog` *(Optional/Storefront)* | `ownerUid ASC, isActive ASC, name ASC` | Future paginated customer storefront reads (`limit(24)`) | **No (New)** |

*(Note: Verify `saleItems` documents all contain `saleDate` and `status` in production before relying on index #4/#5 for legacy rows—if any legacy `saleItems` doc omits `saleDate`/`status`, `getAggregateFromServer` on `sales` + verification check handles it safely; see Section 5.)*

---

## 5. Production Data Risks & Specific Mitigations

| # | Risk to Real Production Data | Mitigation |
|---|---|---|
| 1 | **COGS / Legacy Field Parity (`saleItems.lineCost` vs `sales.totalCost` or missing `saleItems.saleDate`/`status`):** If any older production `saleItems` doc lacks `saleDate` or `status`, an indexed `saleItems` query would silently omit it from lifetime totals. | Compute lifetime completed revenue & COGS using `sales` (`status == 'completed'`, `totalCost` / `totalAmount`) **and** run a one-time read-only parity audit comparing `sum(saleItems.lineCost)` vs `sum(sales.totalCost)` during migration; never drop legacy records from `sales` aggregations. |
| 2 | **Open Unpaid POs Older Than 90 Days Hidden / `Pay Due` Broken:** Windowing `purchases` alone could hide older supplier balances or omit `purchaseItems` when editing/cancelling an old PO. | Dedicated live query `purchases` (`status == 'completed' && balanceDue > 0`) keeps 100% of unpaid POs live regardless of age. PO detail/edit/cancel modals fetch `purchaseItems` by `purchaseId` on demand (using existing `(ownerUid, purchaseId)` index). |
| 3 | **Editing or Cancelling Sales Older Than 90 Days:** `editSale` / `cancelSale` / `SalesPage` detail modal might see empty `saleItems` if not loaded in the 90d window. | Always fetch `saleItems` by `saleId` (`where('ownerUid', '==', uid), where('saleId', '==', saleId)`) before opening Edit Sale / Cancel Sale / PO Edit when `saleItemsBySaleId` has no cached entries, and never mutate stock/FIFO without loading full line items. |
| 4 | **Google Sheets Wiping Historical Summary Rows:** Current `replace_sorted_summary` clears trailing rows from `A2` downward. Sending windowed rows would erase historical `Daily Summary` / `Monthly Summary` / `Staff Performance` data in the user's live Sheet. | Enforce server-side `syncMode: 'delta'` rule: `replace_sorted_summary` clears are **strictly forbidden** in delta mode; server matches and updates rows in place by natural key (`Date`, `Month+Year`, `StaffId+Date`) and appends new keys only. |
| 5 | **Stale `Daily Summary` Closing Stock Value Under Windowing:** Current mapper walks all-time `stockMovements` backwards. | In delta mode, compute closing stock for today from live `products` inventory valuation (`currentTotalInventoryValue`), and adjust only across dirty recent dates within the 90-day window without scanning older `stockMovements`. |
| 6 | **Write-Through Catalog Sync Partial Failure:** Removing the owner reactive diff loop means if a client goes offline mid-operation, `staffCatalog` or `storefrontCatalog` could temporarily lag behind `products`. | Run catalog projection writes inside the `writeBatch` where batch headroom allows (<450 ops), or enqueue failed product IDs into `backgroundTaskQueue` for automatic retry, plus provide a manual **"Resync Catalogs"** repair button in `SettingsPage.tsx`. |
| 7 | **Truncated JSON Backups or Excel Exports:** Exporting only context state after Group 2 would silently drop records older than 90 days. | All manual/scheduled full backups and full Excel exports **must** use cursor-paginated `fetchAllDocsPaginated` directly from Firestore (`pageSize = 500`, `startAfter(lastDoc)`), verified by comparing exported count vs `getCountFromServer`. |
| 8 | **Index Missing Error (`failed-precondition`) Live Outage:** Deploying client queries before new Group 2 indexes finish building breaks pages. | Always deploy `firestore.indexes.json` and verify **all new indexes show `Enabled` in Firebase Console** before deploying any Group 2 client query code. |

---

## 6. Required Tests (Strict Non-Production Execution)
All tests must run purely against local Vitest mocks or the local Firebase Emulator — **never against production Firestore or Google Sheets**:
1. **Lifetime & Windowed Analytics Parity (`tests/analyticsParity.test.ts`):** Compare full-dataset `computeDashboardSummary`, `computeMonthlyComparison`, `computeYearlyComparison`, and `computeProductPerformance` against 90-day-windowed + server-aggregation outputs across multi-year fixture datasets (including same-day tie-breaks, cancelled sales, and 60-day prior-period comparisons).
2. **Unpaid PO & Historical FIFO Edit/Cancel Safety (`tests/ledgerWindowSafety.test.ts`):** Verify POs > 180 days old with `balanceDue > 0` appear in `supplierStats.openUnpaidCount` and `Pay Due`; verify `editSale` / `cancelSale` / `cancelPurchase` on records > 90 days old fetch complete `saleItems` / `purchaseItems` by parent ID and preserve exact FIFO batch restoration.
3. **Catalog Write-Through & Staff Filtering (`tests/catalogProjection.test.ts`):** Verify `createProduct`, `updateProduct`, `createSale`, `editSale`, `createPurchase`, `adjustStock`, `createWebsiteOrder`, and `updateStaffMember` keep `staffCatalog` and `storefrontCatalog` 100% identical to the legacy reactive diff outputs; verify Staff `staffCatalog` query includes `isActive == true`.
4. **Google Sheets Delta Sync & Chunked Resync (`tests/googleSheetsDeltaSync.test.ts`):**
   - Verify delta sync updates only dirty `Daily Summary` / `Monthly Summary` / `Staff Performance` keys **without clearing or overwriting untouched historical rows**.
   - Verify deleted expenses / removed `saleItems` mark `'Deleted'` in Sheets.
   - Verify chunked full resync batches >1,000 rows without exceeding payload caps or creating duplicates on retry after `429`.
5. **Paginated Export Completeness (`tests/paginatedExport.test.ts`):** Verify `fetchAllDocsPaginated` across >1,200 docs spanning duplicate dates returns exact 100% document count (no skipped or duplicated boundary docs).
6. **Reports & Custom Date Ranges (`tests/reportsHistoricalRange.test.ts`):** Verify `AnalyticsPage` and `ReportsPage` (`profit_loss`, `monthly_business`, `yearly_business`, `seller_performance`, `stock_movements`) produce identical CSV/report outputs for ranges spanning both inside and outside the 90-day live window.
7. **Firestore Rules & Lint (`npm run lint`, `npx eslint firestore.rules`, `npm test`, `npm run build`):** Verify zero syntax, rule, or bundle regressions.

---

## 7. Rollback Plan
1. **Indexes Are Purely Additive:** Deploying Group 2 entries in `firestore.indexes.json` has zero breaking effect on existing Group 1 code; they do not need to be removed during rollback.
2. **Feature-Flagged Query Window (Safe Instant Revert):** Guard Group 2 listener windowing with a runtime constant/flag (`ENABLE_GROUP2_WINDOWING`, or phase-by-phase commits). Rolling back UI/context changes simply reverts the client/server build to the verified Group 1 bundle (`git revert` / redeploy previous commit) with **zero Firestore data migration or cleanup required**.
3. **Catalog Write-Through Compatibility:** `staffCatalog` and `storefrontCatalog` keep their exact document schema and IDs (`{productId}`). Re-enabling owner listeners immediately reconciles any missed updates automatically without data loss.
4. **Google Sheets Compatibility:** New server endpoint handling accepts both legacy full payloads and new `delta` / `full_chunked` payloads, ensuring zero breakage during client/server transitions.

---

## 8. Decisions Requiring User Approval Before Implementation

Please review and explicitly approve the following before any code, `firestore.rules`, or `firestore.indexes.json` edits begin:
1. **Approve Decision A (Hybrid A2):** Use a **90-day live window** (`sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`) + dedicated live **open unpaid PO** listener + **`getAggregateFromServer`** for lifetime/YTD/staff KPIs + indexed on-demand fetches for older dates/reports. *(Confirm whether 90 days is your preferred live window.)*
2. **Approve Decision B (Google Sheets Delta Sync):** Switch incremental Sheets sync to entity/date-scoped deltas with **keyed in-place summary upserts** (preserving old `Daily Summary` / `Monthly Summary` / `Staff Performance` rows) and chunked pagination for Full Resync.
3. **Approve Decision C (Catalog Projection Sync):** Remove owner live listeners for `staffCatalog` and `storefrontCatalog`, replace with write-through updates on product/stock/staff changes, narrow Staff `staffCatalog` listener to `isActive == true`, and add an optional `storefrontCatalog` toggle in Settings.
4. **Approve Group 2 Firestore Indexes (`firestore.indexes.json`):** Approve adding the ~12–13 new composite indexes listed in Section 4 (to be created/deployed and confirmed `Enabled` before client queries go live).
5. **Confirm Phase Execution Order:** Confirm proceeding sequentially (Phase 1 → Phase 2 → Phase 3 → Phase 4 → Phase 5) with verification after each phase and zero production writes during development/testing.
