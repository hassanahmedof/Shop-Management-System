# CareMart – Long-Term Scalability & Performance Optimization Audit and Proposal

**Status:** Audit & Proposal Only (No application code, Firestore rules, or index files modified in this pass)  
**Baseline Anchor:** Builds directly on [`docs/FIREBASE_OPTIMIZATION_REPORT.md`](./FIREBASE_OPTIMIZATION_REPORT.md) (Sections 2.2 and 4.3)  
**Target Scale:** 1,000–10,000+ Products/Templates and 10,000–100,000+ Historical Transactions & Operational Records

---

## Table of Contents

1. [Executive Summary & Scope](#1-executive-summary--scope)
2. [Confirmed Bottlenecks vs. `FIREBASE_OPTIMIZATION_REPORT.md`](#2-confirmed-bottlenecks-vs-firebase_optimization_reportmd)
3. [Database Scalability & Memory Amplification Audit](#3-database-scalability--memory-amplification-audit)
4. [Financial Accuracy & Calculation Dependency Matrix](#4-financial-accuracy--calculation-dependency-matrix)
5. [Products, Packaging & Catalog Scaling Audit (1k–10k+ SKUs)](#5-products-packaging--catalog-scaling-audit-1k10k-skus)
6. [Background Operations, Sync & Queue Audit](#6-background-operations-sync--queue-audit)
7. [Firebase Cost, Auth & Security Rules Efficiency Audit](#7-firebase-cost-auth--security-rules-efficiency-audit)
8. [Prioritized Optimization Plan](#8-prioritized-optimization-plan)
   - [Group 1: Safe, Mechanical Optimizations (`inventoryBatches` Pattern & Zero-Schema Fixes)](#group-1-safe-mechanical-optimizations-inventorybatches-pattern--zero-schema-fixes)
   - [Group 2: Architectural Decisions Requiring Approval Before Implementation](#group-2-architectural-decisions-requiring-approval-before-implementation)
9. [Required Firestore Composite Indexes & Safe Deployment Order](#9-required-firestore-composite-indexes--safe-deployment-order)
10. [Quantitative Impact Projections (Estimates)](#10-quantitative-impact-projections-estimates)
11. [Isolated Synthetic Scale Testing Methodology](#11-isolated-synthetic-scale-testing-methodology)
12. [Open Questions for Implementation Approval](#12-open-questions-for-implementation-approval)

---

## 1. Executive Summary & Scope

Previous optimization passes resolved immediate startup/write cost spikes (`ensureShopInitialized` 24h TTL, `createStockAdjustment` composite query, `upsellCooccurrenceService` 90s batching, `upsellFeedbackService` 8s batching, `cancelPurchase` preloaded fast-path, `sheetsQueueService` no-op suppression, and `inventoryBatches` active-only real-time listener with on-demand historical loading).

However, CareMart's core runtime still subscribes to **complete, unbounded history** across **23 simultaneous `onSnapshot` listeners** on owner startup (`src/contexts/ShopDataContext.tsx`, lines 680–807) and executes multiple **O(N) full-collection scans** on boot and live edits. While fast for a shop with a few hundred records, this architecture hits compounding scalability ceilings at **10,000–100,000+ historical documents** and **2,000–10,000+ SKUs**:

- **Cold-start / reconnect Firestore reads** scale linearly with total lifetime transaction count (`O(totalSales + totalSaleItems + totalStockMovements + ...)`).
- **`localStorage` overflow (`QuotaExceededError`)** occurs well before 10,000 SKUs due to redundant full-catalog JSON snapshots (`cm_owner_catalog_v1_`, `cm_low_stock_state_v1_`).
- **Co-occurrence rebuild loops** begin past **2,000 completed sales** because `MAX_PROCESSED_SALE_IDS = 2000` evicts oldest IDs while client state checks all loaded sales.
- **Google Sheets sync** re-serializes entire multi-year tables and hits Express's `10mb` JSON limit (`server.ts:852`) and Google Sheets cell/quota limits.
- **Referential integrity delete checks** in `ProductsPage.tsx` and `SettingsPage.tsx` rely on in-memory `.some()` over `saleItems`, `purchaseItems`, and `purchases`—meaning naive date-windowing without fixing those checks would allow unsafe deletion of historical products/suppliers.

---

## 2. Confirmed Bottlenecks vs. `FIREBASE_OPTIMIZATION_REPORT.md`

### 2.1 Explicitly Deferred Collections (Confirmed Still Unbounded)

In `src/contexts/ShopDataContext.tsx` (lines 690–807), `listenList` attaches `where('ownerUid', '==', uid)` with **no date bound, status bound, or `limit()`** for all 9 collections explicitly deferred in `FIREBASE_OPTIMIZATION_REPORT.md` (§2.2 & §4.3):

| Collection | `ShopDataContext.tsx` Line | Current Query | Scalability Hazard at 50k–100k+ Records |
|---|---|---|---|
| `sales` | 784 | `where('ownerUid', '==', uid)` | Entire lifetime invoice history kept in React state & re-sorted in `useMemo`. |
| `saleItems` | 785 | `where('ownerUid', '==', uid)` | Multiplies `sales` by average basket size (3–10× doc count); largest collection by volume. |
| `purchases` | 786 | `where('ownerUid', '==', uid)` | Lifetime PO history loaded; only unpaid POs (`balanceDue > 0`) & recent bills are needed live. |
| `purchaseItems` | 787 | `where('ownerUid', '==', uid)` | Multiplies `purchases`; mostly immutable once stocked & paid. |
| `expenses` | 789 | `where('ownerUid', '==', uid)` | Full lifetime expense stream loaded on every cold connect. |
| `stockMovements` | 790 | `where('ownerUid', '==', uid)` | Grows on every sale item, purchase item, cancellation, and adjustment (fastest-growing audit trail alongside `saleItems`). |
| `stockAdjustments` | 791 | `where('ownerUid', '==', uid)` | Append-only operational history; no impact on live FIFO or stock balances. |
| `auditLogs` | 796 | `where('ownerUid', '==', uid)` | Append-only stream; `SettingsPage.tsx` (line 2032) only renders `.slice(0, 30)`. |
| `staffSales` | 801 (Owner), 555 (Staff) | Owner: `ownerUid == uid`; Staff: `staffAuthUid == uid` | Owner downloads all reconciled bills (`syncedToLedger == true`) that already exist in `sales`; Staff loads all lifetime shifts instead of paginated recent bills. |

### 2.2 Newly Uncovered Scalability Hazards (Beyond the Original 9 Collections)

Audit of the full codebase revealed **7 additional high-impact bottlenecks** not listed in the deferred section of `FIREBASE_OPTIMIZATION_REPORT.md`:

1. **`backups` Unbounded Listener (`ShopDataContext.tsx:797`):** Loads every historical backup log document even though `SettingsPage.tsx` (line 2005) renders `.slice(0, 15)`.
2. **`websiteOrders` Unbounded Listener for Both Owner & Staff (`ShopDataContext.tsx:596, 803`):** Both roles listen to every historical `Delivered` and `Cancelled/Rejected` order (`where('ownerUid', '==', uid)`), even though subcollection item listeners (`lines 881–909`) only inspect `'Pending Confirmation'` orders.
3. **`localStorage` Quota Ceiling on `offlineSyncService.ts` & `lowInventoryNotificationService.ts`:**
   - `saveCachedOwnerCatalog` (`offlineSyncService.ts:316–403`) serializes 100% of `categories`, `brands`, `products`, and `productTemplates` into a single `localStorage` entry (`cm_owner_catalog_v1_${shopId}`), despite Firestore `persistentLocalCache` (`src/lib/firebase.ts`) already caching Firestore reads in IndexedDB.
   - `lowInventoryNotificationService.ts` writes all product IDs into `cm_low_stock_state_v1_${shopId}`.
4. **4× Redundant Catalog State & O(N) Derived-Catalog Sync (`ShopDataContext.tsx:1019–1225`):**
   - Owner subscribes simultaneously to full `products`, `productTemplates`, `staffCatalog`, and `storefrontCatalog` arrays.
   - `syncStaffCatalogDocuments` (`staffService.ts:168–276`) and `syncStorefrontCatalogDocuments` (`websiteOrderService.ts:523–601`) diff full arrays in client memory; toggling staff access or adding a staff member at 10,000 SKUs executes 25 sequential 400-write batches (10,000 Firestore writes) from the browser.
5. **Co-occurrence Eviction & Rebuild Loop Past 2,000 Sales (`shared/upsellCacheSchema.ts`, `ShopDataContext.tsx:1295–1411`, `server.ts:2137–2228`):**
   - `shared/upsellCacheSchema.ts:2` sets `MAX_PROCESSED_SALE_IDS = 2000`.
   - `server/upsellCooccurrenceStore.ts:213–219` shifts oldest IDs out of `processedSaleIds` / `processedSet` once total sales exceed 2,000.
   - On owner load or sale changes, `ShopDataContext.tsx:1295–1411` hashes **all** `saleItems` and `sales`, and `syncCooccurrenceWithBackend` (`upsellCooccurrenceService.ts`) risks re-sending evicted historical sales to `/api/upsell/cooccurrence/rebuild`, where `server.ts:2178–2182` executes up to 600 Firestore REST `batchGet` reads per 300-sale chunk.
6. **Google Sheets Full-Table Payload & Backward Stock-Value Walk (`GoogleSheetsSyncContext.tsx`, `googleSheetsMapper.ts:348–366`, `server/googleSheetsService.ts:964–1176`):**
   - `computeSignaturesIncremental` (`GoogleSheetsSyncContext.tsx:66–208`) joins every row across 12 collections into giant strings.
   - `buildSheetSyncPayload` sends full sorted arrays for `Sales`, `Sales Details`, `Daily Summary` (walking backwards through **all** `stockMovements`), `Monthly Summary`, and `Staff Performance`, while `server/googleSheetsService.ts` downloads entire Sheet ID columns (`!A1:A`) and issues `batchUpdate`/`batchClear` across all rows.
7. **In-Memory Referential Integrity Delete Checks (`ProductsPage.tsx:1114–1116`, `SettingsPage.tsx:1841–1843`):**
   - Product delete checks `saleItems.some(...) || purchaseItems.some(...)` in memory.
   - Supplier delete checks `products.some(...) || purchases.some(...)` in memory.
   - **Safety Blocker:** Windowing `saleItems`, `purchaseItems`, or `purchases` without converting these to targeted Firestore `limit(1)` queries would silently break referential integrity and allow deleting active historical records.

---

## 3. Database Scalability & Memory Amplification Audit

### 3.1 Startup Subscription Footprint
- **Owner boot (`ShopDataContext.tsx:680–807`):** Opens 22 collection listeners (`categories`, `brands`, `suppliers`, `products`, `productTemplates`, `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `expenseCategories`, `stockMovements`, `stockAdjustments`, `inventoryBatches [active]`, `auditLogs`, `backups`, `staff`, `adminMembers`, `staffCatalog`, `staffSales`, `storefrontCatalog`, `websiteOrders`) + 1 doc listener (`settings/general`), plus dynamic subcollection listeners on `websiteOrders/{orderId}/items` for `'Pending Confirmation'` orders (`lines 825–909`).
- **Staff boot (`ShopDataContext.tsx:480–630`):** Opens 3 collection listeners (`staffCatalog`, `staffSales`, `websiteOrders`) + `'Pending Confirmation'` order item subcollection listeners.
- **`persistentLocalCache` Nuance (`src/lib/firebase.ts`):** Warm reloads on the same browser tab/device serve cached documents from IndexedDB and pay Firestore reads mainly for deltas, **but** (a) first login on a new device/cleared browser/incognito session reads **100% of every collection**, (b) listeners that stay attached receive live snapshots, and (c) **all** hydrated documents sit simultaneously in JavaScript heap memory (`~20 useMemo` sorts at `ShopDataContext.tsx:1464–1558` + duplicate `Map`s across pages + `recordSearchService.computeTopActivityValues` scans).

### 3.2 Composite Index Deficit (`firestore.indexes.json`)
Currently `firestore.indexes.json` defines **15 composite indexes**:
- `products`: `(ownerUid, isActive)`, `(ownerUid, name)`, `(ownerUid, categoryId, name)`, `(ownerUid, brandId, name)`, `(ownerUid, categoryId, brandId, name)`, `(ownerUid, currentStock)`
- `productTemplates`: `(ownerUid, isActive, name)`, `(ownerUid, categoryId, brandId, name)`, `(ownerUid, brandId, name)`
- `inventoryBatches`: `(ownerUid, productId, status)`, `(ownerUid, status, purchaseDate)`
- `saleItems`: `(ownerUid, saleId)`
- `purchaseItems`: `(ownerUid, purchaseId)`
- `staffCatalog`: `(allowedStaffUids CONTAINS, isActive, name)`
- `staffSales`: `(staffAuthUid, saleDate DESC)`

**Missing:** Every date/timestamp/status composite index needed for windowed live listeners, cursor pagination, and `limit(1)` delete guards on `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`, `stockAdjustments`, `auditLogs`, `backups`, `websiteOrders`, and owner-side `staffSales`.

---

## 4. Financial Accuracy & Calculation Dependency Matrix

No listener windowing may alter revenue, COGS, FIFO costing, profit margins, payables, stock levels, or historical reports. Every consumer verified in the codebase:

| Module / Page | Functions / Features Depending on Full History | Exact Impact if Windowed Naively | Required Safe Alternative |
|---|---|---|---|
| **Dashboard (`DashboardPage.tsx`, `src/utils/analytics.ts`)** | `computeDashboardSummary()` (`overallRevenue`, `overallCogs`, `overallGrossProfit`, `overallNetProfit`, `totalExpenses`, `totalPurchases`), `buildSalesAndPnLSeries()`, `computeMonthlyComparison()` | All-time totals & multi-month charts would only sum the recent live window (e.g. 60–90 days). | **Group 2 Decision A:** Pre-aggregated `shopMetrics/allTime` + `monthlySummaries` / `dailySummaries` OR `getAggregateFromServer()` (`sum`/`count`) + range queries. |
| **Reports (`ReportsPage.tsx`, `src/utils/reports.ts`)** | `buildReportData()` for `profit_loss`, `monthly_business`, `yearly_business`, `product_performance`, `seller_performance`, custom-date `sales`/`purchases`/`expenses`/`stock_movements` | Custom historical date ranges, yearly summaries, and product profitability would return incomplete rows. | Fetch requested `[fromDate, toDate]` window on demand via indexed `getDocs` (or read monthly/daily rollup docs for `monthly_business`/`yearly_business`). |
| **Analytics (`AnalyticsPage.tsx`, `src/utils/analytics.ts`)** | `computeMonthlyComparison()`, `computeYearlyComparison()`, `computeProductPerformance()` (note: compares `[fromDate, toDate]` against an equal-length prior span `[prevFromDate, prevToDate]`) | Prior-period deltas and yearly trends would drop to 0 outside live window. | Fetch `[prevFromDate, toDate]` range on demand + monthly summary docs for yearly trend comparison. |
| **Expenses (`ExpensesPage.tsx:104+`)** | `yearly` total, all-time `categoryBreakdown`, 6-month `monthlyComparisonSeries` | Yearly & all-time category totals would miss older entries. | Back by summary docs or lightweight indexed date-range / aggregation query for current year + 6 months. |
| **Purchases (`PurchasesPage.tsx:537–569`)** | `supplierStats.openUnpaidCount`, `openUnpaidBySupplier`, cancelling older POs (`purchaseItemsByPo`), supplier balances | An unpaid PO older than 90 days would disappear from the unpaid list; cancelling an old PO needs its items. | Dedicated live query `where('ownerUid', '==', uid), where('balanceDue', '>', 0)` + on-demand `purchaseItems` query by `purchaseId` (already supported by `(ownerUid, purchaseId)` index and `cancelPurchase`). |
| **Staff Management & Portal (`StaffManagementPage.tsx`, `StaffPortalView.tsx`, `src/utils/sellerAttribution.ts`)** | `staffPerformance` (`allTimeRevenue`, `allTimeProfit`), `buildSellerFilterOptions()` (historical deleted staff keys), Staff `ownStats.allTotal`/`allCount` | Staff lifetime totals & historical seller attribution dropdowns would undercount. | Maintain `staff` / `seller` lifetime rollup counters (or `getAggregateFromServer`) + paginated `staffSales` (`limit(100)` + "Load Older"). |
| **POS & FIFO Inventory (`saleLedgerService.ts`, `inventoryBatchService.ts`, `purchasesService.ts`, `stockAdjustmentService.ts`)** | `stageValidatedSaleLedgerWrites()`, `allocateFifoFromBatches()`, `cancelSale()`, `cancelPurchase()`, `createStockAdjustment()` | **Already safe** if `inventoryBatches` stays `status == 'active'` and `cancelSale`/`cancelPurchase` fetch `saleItems`/`purchaseItems` & referenced batches via existing `saleId`/`purchaseId` composite queries. | Keep active `inventoryBatches` listener; preserve `fetchSaleItemsAndReferencedBatches()` and `cancelPurchase` indexed fallback. |
| **Delete Safety (`ProductsPage.tsx:1114`, `SettingsPage.tsx:1841`)** | `handleDeleteProduct()`, supplier deletion guard | Deleting a product/supplier whose last transaction was >90 days ago would be wrongly permitted. | Replace `.some()` with `limit(1)` Firestore queries on `saleItems (ownerUid, productId)`, `purchaseItems (ownerUid, productId)`, `purchases (ownerUid, supplierId)`. |
| **Backups (`SettingsPage.tsx:258`, `ShopDataContext.tsx:1267`)** | `handleManualBackupExport()` JSON download, `autoBackupAttemptedRef` `recordCount` | Manual export would omit older sales/purchases/movements. | Cursor-paginated chunked export (`limit(500)`) inside `handleManualBackupExport`; read total count from summary doc. |

---

## 5. Products, Packaging & Catalog Scaling Audit (1k–10k+ SKUs)

1. **`localStorage` Crash Vector (`offlineSyncService.ts`, `lowInventoryNotificationService.ts`):**
   - Serializing 10,000 `Product` objects (each with nested `packagingUnits` arrays) + ~1,000+ `ProductTemplate` objects with `searchKeywords` easily exceeds **5–10 MB**, triggering `QuotaExceededError` in `writeJson()` and silently failing offline cache writes.
   - `lowInventoryNotificationService.ts` stores alert state across the entire product catalog in `localStorage` (`cm_low_stock_state_v1_${shopId}`); only products actively in low/out/expiring alert state need tracking.
2. **Duplicate In-Memory Catalog Arrays & Sync Churn (`ShopDataContext.tsx:1019–1225`):**
   - Maintaining `products` + `staffCatalog` + `storefrontCatalog` + `productTemplates` simultaneously means 10,000 SKUs = **40,000 complex objects** in React state plus O(N) diff loops on `staffMembers` or `websiteOrders` changes.
   - Write-through updates on `productService` mutations (instead of live owner subscriptions on `staffCatalog` and `storefrontCatalog`) remove **20,000 docs** from owner startup and steady-state memory.
3. **Search & Semantic Index Scaling (`productSearchService.ts`, `catalogIntelligenceService.ts`, `recordSearchService.ts`):**
   - `ProductsPage.tsx` (lines 1138–1153) allocates concatenated lowercase strings (`hay`) for every product on every keystroke; `scheduleCatalogIntelligenceBuild` rebuilds semantic indices over all products + templates when metadata changes.
   - Adding a `100–150ms` search debounce, pre-computed lowercase search tokens per product, and virtualized/windowed table rendering (showing 50–100 rows instead of mounting 10,000 DOM nodes) keeps search latency under ~15ms while preserving exact multi-unit packaging/conversion matching.
4. **Nested Packaging & Stock Integrity:**
   - All multi-tier packaging conversions (`packagingUnits`, `conversionQty`, `baseQuantity`, `roundStockQty`) live inside each `Product` and `StaffCatalogItem` document; keeping active `products` / `staffCatalog` intact (or paged on public storefront) preserves 100% unit conversion accuracy.

---

## 6. Background Operations, Sync & Queue Audit

| System | Current Implementation | Strengths | Scalability Bottlenecks & Risks | Recommended Fix |
|---|---|---|---|---|
| **Google Sheets Sync** | `GoogleSheetsSyncContext.tsx`, `googleSheetsMapper.ts`, `server/googleSheetsService.ts`, `sheetsQueueService.ts` | Queue doc `knownIntegration`/`knownExisting` read-suppression; failed-loop prevention; server-side spreadsheet lock. | Full-table serialization of 14 tabs; `Daily Summary` backward walk over all `stockMovements`; `syncSpreadsheetTabs` reads full ID columns (`!A1:A`) and clears/rewrites summary tabs; hits `10mb` JSON cap (`server.ts:852`) & Google Sheets 10M-cell limit. | **Group 2 Decision B:** Queue dirty `entityId`s for true delta row upserts; update only affected dates/months in summaries; offer yearly/rolling sync + on-demand archive export. |
| **Discord Notifications** | `discordNotificationService.ts`, `backgroundTaskQueue.ts`, `server/discordNotifier.ts` | Non-blocking, client-persisted retry queue, server-side dedupe & rate-limit handling, encrypted vault webhook. | `lowInventoryNotificationService.ts` stores full-catalog alert keys in `localStorage`; bursts trigger per-request auth `firestoreGetDoc` checks in `server.ts:1613–1711`. | Trim `cm_low_stock_state_v1_` to alert-active product IDs only; optionally add short-TTL auth cache in `server.ts`. |
| **Upsell Co-occurrence (90s Batch)** | `upsellCooccurrenceService.ts`, `server/upsellCooccurrenceStore.ts`, `ShopDataContext.tsx:1295–1411` | Preserves immediate live upsell suggestions; 90s debounced Firestore persistence; skips `runTransaction` when `revision === lastFirestoreRevisionSaved`; bounded `MAX_INDEXED_PRODUCTS = 1000`, `MAX_NEIGHBORS_PER_PRODUCT = 40`. | `MAX_PROCESSED_SALE_IDS = 2000` causes oldest sale IDs to roll off, triggering expensive client full-history hashing & `/api/upsell/cooccurrence/rebuild` verification (`firestoreBatchGetDocs` up to 600 reads/batch) past 2,000 sales. | **Group 1 P1-B:** Guard backfill so once server snapshot has `revision > 0 && totalCompletedSales >= 2000`, client skips historical backfill and relies purely on incremental `/update` + mutation reconcile (no loss of live accuracy). |
| **Upsell Feedback (8s Batch)** | `upsellFeedbackService.ts`, `server/upsellFeedbackStore.ts` | Non-blocking 8s coalescing, `visibilitychange`/`pagehide` flush, cross-tab `localStorage` queue lock, `eventId` dedupe, capped at 500 products / 400 category pairs. | `/api/upsell/feedback/batch` (`server.ts:2532–2534`) calls `verifyBatchFeedbackProductOwnership` via Firestore REST `batchGet` per batch. | Keep current security verification (1 REST `batchGet` per 8s batch is cheap and bounded to ≤50 events), or short-TTL cache valid shop product IDs on server. |
| **Background Task Queue** | `backgroundTaskQueue.ts` | Sequential non-blocking runner with offline detection, exponential backoff retry, persistent `localStorage` queue across reloads. | Bounded max tasks (`QUEUE_LIMIT`) needs monitoring if offline for days with thousands of Sheets tasks. | Coalesce duplicate `entityType:entityId` Sheets tasks in queue (already supported via `dedupeId`). |

---

## 7. Firebase Cost, Auth & Security Rules Efficiency Audit

### 7.1 `firestore.rules` Evaluation Cost Review
- **Current Design (`firestore.rules:41–117, 1229–1905`):**
  - `isOwner(shopId)` evaluates `isNotStaffAccount(uid)` (`!exists(staffAuthMap/uid)`) + `isAuthorizedAdminDoc(uid)` (`exists` + `get` on `admins/uid`) + for Added Admins `isAddedAdminOf(shopId)` (`exists`/`get` on `adminAuthMap/uid` and `shops/{shopId}/adminMembers/{id}`). Every `allow create` also calls `shopExists(shopId)` (`exists(shops/{shopId})`).
  - Staff `allow list` on `staffCatalog` (line 1236) and `staffSales` (line 1269) already uses **zero `get()`/`exists()` calls**, and zero-lookup self checks were ordered first in `FIREBASE_OPTIMIZATION_REPORT.md` §2.5.
- **Cost Assessment:** Because Firestore Rules caches identical document lookups within a single rule evaluation, and multi-write transactions evaluate rules per document written, moving from 450,000 startup listener reads to ~5,000 reads dwarfs the 2–4 rule-cached `get()` calls per write.
- **Recommendation:** Do **not** weaken or complicate `firestore.rules` to strip `isOwner`/`isActiveStaffOf`/`staffCanAddSales` checks. Only consider Firebase Auth Custom Claims if write throughput grows to hundreds of thousands of writes/day and immediate revocation list checks are also implemented cleanly.

### 7.2 Auth & Server Middleware (`AuthContext.tsx`, `shopInitService.ts`, `server.ts`)
- `AuthContext.tsx`: `adminAuthMap/{uid}` listener (`lines 525–551`) already uses a stable `useCallback` (`rejectUnauthorizedSession`), preserving immediate revocation with zero resubscription churn.
- `shopInitService.ts`: `SHOP_INIT_CACHE_TTL_MS` is 24h (`24 * 60 * 60 * 1000`), avoiding startup `getDoc` chains on repeat visits.
- `server.ts`: `getPrimaryOwnerUidCached()` (`lines 580–589`) caches `appState/ownerSetup` in server memory; however, `authorizeOwnerUser` (`lines 649–660`) and `requireStaffMiddleware` (`lines 758–774`) still call Firestore REST `getDoc` on `staffAuthMap`, `adminAuthMap`, `adminMembers`, and `staff` on every API request (`/api/upsell/*`, `/api/notifications/discord`, `/api/admin/*`). An optional **15–30s TTL server memory cache** (explicitly invalidated on `/api/admin/staff/*/authorize` and `/api/admin/admins/*/authorize`) can reduce server REST reads during rapid POS bursts without compromising revocation.

---

## 8. Prioritized Optimization Plan

### Group 1: Safe, Mechanical Optimizations (`inventoryBatches` Pattern & Zero-Schema Fixes)

Every item in Group 1 follows the proven `inventoryBatches` pattern: no schema/document mutations, no changes to financial/FIFO/stock logic, and strict **"indexes first"** deployment order.

#### **P0-A (Prerequisite): Deploy Composite Firestore Indexes**
- **Files:** `firestore.indexes.json`
- **Action:** Add all composite indexes listed in [Section 9](#9-required-firestore-composite-indexes--safe-deployment-order) and deploy (`firebase deploy --only firestore:indexes`), waiting until every index reaches **Enabled/Ready** status before enabling any Group 1 query.
- **Risk:** **Low** — Purely additive index metadata; zero impact on running queries.

#### **P0-B: Convert Delete Referential-Integrity Guards to Indexed `limit(1)` Queries**
- **Files & Functions:** `src/pages/ProductsPage.tsx` (`handleDeleteProduct`, ~line 1114), `src/pages/SettingsPage.tsx` (supplier delete handler, ~line 1841), `src/services/productService.ts`, `src/services/supplierService.ts`
- **Action:** Replace `saleItems.some(...) || purchaseItems.some(...)` and `products.some(...) || purchases.some(...)` with `getDocs(query(..., where('ownerUid', '==', uid), where('productId'/'supplierId', '==', id), limit(1))`.
- **Risk:** **Low** — Prevents silent data corruption when transaction collections are later windowed; incurs 1–2 reads only when an owner clicks Delete.

#### **P0-C: Window Append-Only Logs & Backups + Cursor Pagination**
- **Files & Functions:** `src/contexts/ShopDataContext.tsx` (`listenList` lines 791, 796, 797, 1267), `src/pages/ActivityLogsPage.tsx`, `src/pages/SettingsPage.tsx` (lines 2001–2045)
- **Action:**
  - Bound `auditLogs`, `stockAdjustments`, and `backups` listeners with `[orderBy('createdAt', 'desc'), limit(100)]` (`limit(50)` for `backups`).
  - Add cursor-based **"Load Older"** (`startAfter(lastVisibleDoc)`, `limit(100)`) and date-range `getDocs` support inside `ActivityLogsPage.tsx` / `SettingsPage.tsx`.
  - Compute `autoBackupAttemptedRef` `recordCount` from active/summary metadata rather than requiring unbounded arrays.
- **Risk:** **Low** — Append-only logs do not participate in financial totals, FIFO costing, or stock balances.

#### **P0-D: Scope `websiteOrders` to Active Fulfillment Queue + On-Demand History**
- **Files & Functions:** `src/contexts/ShopDataContext.tsx` (lines 596, 803), `src/services/websiteOrderService.ts`
- **Action:** Bound the live listener to `where('status', 'in', ['Pending Confirmation', 'Confirmed', 'Out for Delivery'])` (ordered by `createdAt DESC`), with an on-demand paginated **"Load Completed & Cancelled Orders"** toggle (`startAfter`, `limit(50)`) in the Website Orders view.
- **Risk:** **Low** — `computePendingWebsiteReservedByProduct` (`websiteOrderService.ts:82`) only ever needs `'Pending Confirmation'` orders; subcollection `/items` listeners remain identical.

#### **P1-A: Split `staffSales` Subscription (Unsynced Reconciliation vs. Paginated Staff History)**
- **Files & Functions:** `src/contexts/ShopDataContext.tsx` (lines 555, 801, 1242), `src/pages/StaffPortalView.tsx`
- **Action:**
  - **Owner:** Change `staffSales` live listener to `where('syncedToLedger', '==', false)` so reconciliation (`reconcileStaffSaleToOwnerLedger`) remains instant while stopping Owner from downloading every already-reconciled staff bill twice (`staffSales` + `sales`).
  - **Staff:** Bound `staffSales` live listener using existing `(staffAuthUid, saleDate DESC)` index with `limit(100)` + **"Load Older Bills"** cursor pagination (`startAfter`). *(Note: preserve staff `allTotal`/`allCount` via Group 2 Decision A or `getAggregateFromServer`.)*
- **Risk:** **Low–Medium** — Verify `offlineSyncService.saveCachedStaffSales` continues caching recent staff shifts safely.

#### **P1-B: Eliminate `localStorage` Quota Crashes & Fix >2,000-Sale Co-occurrence Rebuild Loop**
- **Files & Functions:** `src/services/offlineSyncService.ts` (lines 252, 316–403), `src/services/lowInventoryNotificationService.ts`, `src/contexts/ShopDataContext.tsx` (lines 1295–1411), `src/services/upsellCooccurrenceService.ts`
- **Action:**
  - Stop serializing 10k `products` + `productTemplates` JSON blobs into `localStorage` (`cm_owner_catalog_v1_`); rely on Firestore's IndexedDB `persistentLocalCache` (already enabled in `src/lib/firebase.ts`) or IndexedDB key-value storage, and persist only active low-stock/expiring SKU IDs in `cm_low_stock_state_v1_`.
  - In `ShopDataContext.tsx:1295–1411` & `upsellCooccurrenceService.ts`, once backend co-occurrence `revision > 0 && totalCompletedSales >= MAX_PROCESSED_SALE_IDS (2000)`, skip client-side full-history `/rebuild` passes and rely solely on incremental `/update` and cancellation/edit reconciliation.
- **Risk:** **Low** — Zero change to live upsell ranking or offline POS reliability; stops `QuotaExceededError` and eliminates 600-read REST rebuild cycles past 2k sales.

#### **P1-C: Window `stockMovements` + Open/Recent `purchases` & `expenses` with On-Demand Hydration**
- **Files & Functions:** `src/contexts/ShopDataContext.tsx` (lines 786–790), `src/pages/PurchasesPage.tsx`, `src/pages/ExpensesPage.tsx`, `src/pages/InventoryPage.tsx`, `src/pages/ReportsPage.tsx`
- **Action:**
  - `stockMovements`: live window last 60 days (`where('movementDate', '>=', cutoffIso)`) + cursor/range query for older history.
  - `purchases` & `purchaseItems`: live window last 90 days (`where('purchaseDate', '>=', cutoffIso)`) **plus** an active payables listener (`where('balanceDue', '>', 0)`) so unpaid supplier bills from any date stay visible in `PurchasesPage.tsx:545`; fetch `purchaseItems` on-demand via existing `(ownerUid, purchaseId)` index when inspecting/cancelling an older PO.
  - `expenses`: live window last 90 days (`where('expenseDate', '>=', cutoffIso)`) + on-demand range fetch.
- **Risk:** **Medium** — Must deploy **alongside Group 2 Decision A & B** so `DashboardPage`, `ReportsPage`, `ExpensesPage`, and `GoogleSheetsSyncContext` never undercount totals outside the 60–90 day window.

#### **P1-D: Window `sales` & `saleItems` (Recent Live Window + Cursor/Date-Range Pagination)**
- **Files & Functions:** `src/contexts/ShopDataContext.tsx` (lines 784–785), `src/pages/SalesPage.tsx`, `src/pages/StaffManagementPage.tsx`
- **Action:** Live listener scoped to recent window (e.g., last 60 days via `saleDate >= cutoffIso`) with cursor pagination (`startAfter`) in `SalesPage.tsx` and explicit date-range `getDocs` queries when filtering historical dates or seller histories.
- **Risk:** **Medium** — **Strictly gated on Group 2 Decision A** (and Decision B if auto-syncing Sheets) to guarantee zero drift on Dashboard all-time KPIs, Analytics YoY comparisons, and Reports.

#### **P1-E: Cap `computeTopActivityValues` Scans & Debounce 10k-SKU Search**
- **Files & Functions:** `src/services/recordSearchService.ts`, `src/services/productSearchService.ts`, `src/pages/ProductsPage.tsx`
- **Action:** Limit `computeTopActivityValues` frequency counting to the most recent `300` loaded transactions; add `100–150ms` search debounce + pre-tokenized search strings + paginated/windowed product table rendering (`50–100` rows per page).
- **Risk:** **Low** — Eliminates O(N) re-computation overhead on every keypress/render while keeping search & packaging matching identical.

---

### Group 2: Architectural Decisions Requiring Approval Before Implementation

#### **Decision A: Financial Aggregation Architecture (100,000+ Records)**
When `sales`, `saleItems`, `purchases`, and `expenses` are windowed, all-time KPIs, monthly/yearly charts, and custom reports require one of two architectures:

- **Option A1 — Pre-Aggregated Rollup Documents (Recommended for 100k+ Scale):**
  - Maintain `shops/{shopId}/dailySummaries/{YYYY-MM-DD}`, `shops/{shopId}/monthlySummaries/{YYYY-MM}`, and `shops/{shopId}/shopMetrics/allTime` (plus optional per-seller/per-category counters) atomically inside existing `runTransaction` ledger mutations (`createSale`, `editSale`, `cancelSale`, `createPurchase`, `cancelPurchase`, `createExpense`, `updateExpense`, `deleteExpense`, `reconcileStaffSaleToOwnerLedger`, `confirmWebsiteOrder`), paired with a one-time idempotent historical backfill runner.
  - *Trade-off:* Lowest long-term read cost (~13 doc reads for Dashboard + 12-month charts regardless of whether DB has 1k or 1M rows), instant load, requires updating `firestore.rules` + 1-time backfill + strict transaction write testing.
- **Option A2 — Firestore Native Aggregation Queries (`getAggregateFromServer`) + On-Demand Range Fetch:**
  - Use `sum()` / `count()` aggregations over indexed `sales`/`purchases`/`expenses` queries for Dashboard & Staff lifetime totals, and run indexed `getDocs(date >= from && date <= to)` when opening `ReportsPage` / `AnalyticsPage` for custom ranges.
  - *Trade-off:* **Zero schema changes**, zero rollup drift risk, zero extra transaction writes; however, Firestore bills `1` read per `1,000` index entries scanned, and multi-year product-by-product breakdowns still require fetching that period's `saleItems`.

#### **Decision B: Google Sheets Sync Scaling at 50,000–100,000+ Rows**
`GoogleSheetsSyncContext.tsx` + `googleSheetsMapper.ts` + `server/googleSheetsService.ts` currently send full sorted arrays for `Sales`, `Sales Details`, `Daily Summary`, `Monthly Summary`, and `Staff Performance`:

- **Proposed Direction:**
  1. **True Delta Row Upserts:** Use queued `sheetsSyncQueue` `entityId`s to serialize and upsert **only** newly created/modified/cancelled rows plus the affected `YYYY-MM-DD` / `YYYY-MM` summary rows (requiring `server/googleSheetsService.ts` to support incremental summary-row upserts rather than full-tab clears).
  2. **Rolling Window / Archive Workbook:** Bound live auto-sync to the current fiscal year (or rolling 12 months) with an on-demand CSV/XLSX or multi-year manual archive export for older years, staying well below Express's `10mb` JSON cap and Google Sheets' 10M-cell limit.

#### **Decision C: 10,000+ SKU Catalog Architecture (`products`, `staffCatalog`, `storefrontCatalog`, `productTemplates`)**
- Replace the owner's live `staffCatalog` and `storefrontCatalog` listeners + `ShopDataContext` full-array diff `useEffect`s (`lines 1019–1225`) with **write-through catalog sync** inside `productService`, `purchasesService`, `salesService`, `stockAdjustmentService`, and `websiteOrderService` (with a targeted batch sync only when staff permissions change).
- Load `productTemplates` on-demand (or from an IndexedDB-cached snapshot with version check) when opening the Add Product / Template picker rather than maintaining a permanent real-time listener.
- Paginate the public storefront (`limit(40)` + category/prefix queries) once product count exceeds ~500–1,000 SKUs.

#### **Decision D: Streaming / Cursor-Paginated Full Backup Export (`SettingsPage.tsx:258`)**
- Update `handleManualBackupExport` to read historical collections via sequential `limit(500)` + `startAfter()` Firestore cursor batches instead of reading from `ShopDataContext` React arrays, preventing out-of-memory browser crashes at 100k+ records.

---

## 9. Required Firestore Composite Indexes & Safe Deployment Order

### Safe Rollout Sequence
1. **Stage 1 (Indexes Only):** Add the indexes below to `firestore.indexes.json` and deploy:
   ```bash
   firebase deploy --only firestore:indexes
   ```
   Wait until **all** indexes report `Enabled` / `Ready` in Firebase Console (prevents `FAILED_PRECONDITION` errors on live users).
2. **Stage 2 (Delete Guards & Rules if Decision A1 chosen):** Deploy `limit(1)` delete guards (`P0-B`) and any new rules before enabling any listener windowing.
3. **Stage 3 (Group 1 Mechanical Windowing):** Roll out `P0-C`, `P0-D`, `P1-A`, `P1-B`, `P1-E`.
4. **Stage 4 (Financial & Sync Rollups + Windowing):** Deploy Decision A/B/C/D alongside `P1-C` and `P1-D`.

### Proposed Additions to `firestore.indexes.json`

| Collection | Fields & Order | Purpose |
|---|---|---|
| `sales` | `(ownerUid ASC, saleDate DESC)` | Recent live window + cursor pagination + custom date-range reports |
| `sales` | `(ownerUid ASC, status ASC, saleDate DESC)` | Completed-only date-range queries / aggregations |
| `saleItems` | `(ownerUid ASC, saleDate DESC)` | Recent live window + date-range product performance |
| `saleItems` | `(ownerUid ASC, productId ASC)` | `limit(1)` product delete referential-integrity check |
| `purchases` | `(ownerUid ASC, purchaseDate DESC)` | Recent live window + PO pagination + purchase reports |
| `purchases` | `(ownerUid ASC, balanceDue ASC)` | Dedicated live unpaid supplier payables listener (`balanceDue > 0`) |
| `purchases` | `(ownerUid ASC, supplierId ASC)` | `limit(1)` supplier delete referential-integrity check |
| `purchaseItems` | `(ownerUid ASC, purchaseDate DESC)` | Recent live window + date-range purchase item hydration |
| `purchaseItems` | `(ownerUid ASC, productId ASC)` | `limit(1)` product delete referential-integrity check |
| `expenses` | `(ownerUid ASC, expenseDate DESC)` | Recent live window + expense pagination/reports |
| `stockMovements` | `(ownerUid ASC, movementDate DESC)` | Recent live window + cursor pagination |
| `stockMovements` | `(ownerUid ASC, productId ASC, movementDate DESC)` | Per-product movement audit history |
| `stockAdjustments` | `(ownerUid ASC, createdAt DESC)` | Bounded recent adjustments + cursor pagination |
| `auditLogs` | `(ownerUid ASC, createdAt DESC)` | Bounded recent audit logs + "Load Older" cursor |
| `backups` | `(ownerUid ASC, createdAt DESC)` | Bounded recent backup metadata snapshots |
| `staffSales` | `(ownerUid ASC, syncedToLedger ASC)` | Owner real-time unsynced reconciliation listener (`syncedToLedger == false`) |
| `websiteOrders` | `(ownerUid ASC, status ASC, createdAt DESC)` | Active website order queue (`status in [...]`) + historical pagination |

---

## 10. Quantitative Impact Projections (Estimates)

> **Important Label:** All figures below are **Engineering Estimates (not yet measured in production or emulator)**. Actual Firestore billing depends on warm IndexedDB `persistentLocalCache` hit rates vs. cold/incognito sessions and reconnect delta size.

**Projection Formula:**  
`Cold Owner Startup Reads ≈ Σ (docs returned across all active initial onSnapshot queries)`  
Assuming a mature shop dataset: **10,000 SKUs**, **100,000 `sales`**, **300,000 `saleItems`**, **20,000 `purchases`**, **80,000 `purchaseItems`**, **25,000 `expenses`**, **400,000 `stockMovements`**, **15,000 `stockAdjustments`**, **60,000 `auditLogs`**, **50,000 `staffSales`**, **15,000 `websiteOrders`**, **1,000 `backups`**, **100 active `inventoryBatches`**.  
*(Suppose a 60–90 day live window contains ~10% of recent sales/purchases/movements, e.g. ~8,000 `sales` + ~24,000 `saleItems` + ~25,000 `stockMovements`, or ~5% at multi-year scale.)*

| Metric (Cold Connect / New Device / Cleared Cache) | Current Architecture *(Estimate)* | After Group 1 Only (`P0-C/D`, `P1-A/B`, keeping `sales`/`purchases`/`expenses` intact) *(Estimate)* | After Group 1 + Group 2 (`60–90d` windows + Decision A1 Rollups + Decision C Write-Through) *(Estimate)* |
|---|---|---|---|
| **Startup Docs Read (Owner)** | **~1,096,000+ docs** | **~915,000 docs** *(removes logs, backups, orders, `staffSales`, rebuild scans)* | **~35,000–55,000 docs** *(~10k `products` + active window; **~95–97% reduction**)* |
| **Startup Docs Read (Staff)** | `10k` catalog + `50k` staffSales + `15k` orders = **~75,000 docs** | **~10,120 docs** *(`10k` catalog + `100` staffSales + active orders; **~86% reduction**)* | **~10,120 docs** *(or ~200 docs if `staffCatalog` is search/prefix queried)* |
| **`localStorage` Usage (`cm_owner_catalog_v1_`)** | **~15–40 MB** *(exceeds quota & fails)* | **< 200 KB** *(alert IDs + tiny metadata only)* | **< 200 KB** |
| **Client JS Heap Footprint (Owner)** | **~1.5–2.5+ GB** *(risks mobile/low-RAM tab crash)* | **~1.1–1.8 GB** | **~80–150 MB** |
| **Co-occurrence `/rebuild` REST Reads (>2k sales)** | Up to **600 REST reads/boot chunk** | **0 REST rebuild reads** past 2k sales | **0 REST rebuild reads** past 2k sales |
| **Dashboard All-Time KPI Query Cost** | Included in 100k+ startup reads | Included in startup reads | **~13 doc reads** *(Decision A1)* or **~150 index-entry billing units** *(Decision A2)* |
| **Product / Supplier Delete Guard** | **0** extra reads *(unsafe once windowed)* | **1–2 reads on delete click** *(100% history-safe)* | **1–2 reads on delete click** *(100% history-safe)* |

---

## 11. Isolated Synthetic Scale Testing Methodology

*(To be executed only after implementation approval, strictly in Firebase Local Emulator Suite / isolated test project—never against production data.)*

1. **Deterministic Seed Generator (`1k` & `10k` SKUs; `10k` / `50k` / `100k+` Records):**
   - Generate multi-tier packaging SKUs, active + exhausted FIFO batches, completed & cancelled bills, unpaid historical POs (`>180 days` old), `Pending Confirmation` + `Delivered` website orders, staff accounts, and added admins.
2. **Real SDK / Emulator Measurement Harness (vs. Mock Unit Tests):**
   - *Unit tests (Vitest)* validate math invariants, query construction, and cache TTL boundaries.
   - *Emulator integration benchmarks* measure actual Firestore REST/SDK read & write counts, transferred payload bytes, and `performance.measure()` wall-clock timings across:
     1. Cold boot vs. warm IndexedDB reload (Owner, Added Admin, Staff).
     2. Product search & POS checkout latency at 1k vs. 10k SKUs.
     3. Sale edit/cancellation, purchase cancellation (including >90-day POs), and stock adjustment FIFO consistency.
     4. Product/supplier delete guard blocking deletion of items only sold >1 year ago.
     5. Dashboard all-time KPIs, Analytics YoY comparisons, and `ReportsPage` custom ranges cross-checked against ground-truth unwindowed dataset sums (`0.00 PKR` discrepancy tolerance).
     6. Cursor pagination (`startAfter`) across page boundaries without missing or duplicating docs.
     7. Google Sheets delta sync, 2-tab concurrent transactions, and offline-to-online queue drain.
   - Always report **Simulated/Emulator Measured Metrics** separately from **Theoretical Estimates**.

---

## 12. Open Questions for Implementation Approval

1. **Immediate Group 1 Execution:** Do you approve proceeding first with **P0-A through P1-B & P1-E** (`firestore.indexes.json` additions, `limit(1)` delete guards, bounding `auditLogs`/`backups`/`stockAdjustments`/`websiteOrders`/`staffSales`, fixing `localStorage` quota crashes, and fixing the >2,000-sale co-occurrence rebuild loop)?
2. **Financial Aggregation Strategy (Decision A):** Do you prefer **Option A1** (atomic `dailySummaries` / `monthlySummaries` / `shopMetrics/allTime` rollup docs + historical backfill for lowest 100k+ read cost) or **Option A2** (Firestore `getAggregateFromServer` `sum`/`count` + on-demand date-range queries for zero schema changes)?
3. **Default Live Operational Window:** Should `sales`, `purchases`, `expenses`, and `stockMovements` default to a **60-day** or **90-day** real-time window (with "Load Older" pagination and date-range picker hydration)?
4. **Google Sheets Sync Scope (Decision B):** At 50k–100k+ rows, do you prefer **incremental delta row upserts** (plus rolling 12-month / current-year auto-sync and manual full export), or maintaining full-tab sync up to a safe row limit?
5. **Derived Catalog Listeners (Decision C):** Are you comfortable removing the owner's full live `staffCatalog` and `storefrontCatalog` listeners in favor of write-through updates during product/purchase/sale/staff mutations?
