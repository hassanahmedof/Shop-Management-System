# Care Mart — Group 1 Long-Term Scalability Implementation & Verification Report

**Date:** 2026-12-04  
**Reference Audit:** [`docs/LONG_TERM_SCALABILITY_PERFORMANCE_AUDIT.md`](./LONG_TERM_SCALABILITY_PERFORMANCE_AUDIT.md) (Section 8 — Group 1: Safe, Mechanical Optimizations)  
**Scope Status:** **Group 1 Completed & Verified Locally** (Group 2 architectural decisions remain strictly unimplemented pending owner approval)

---

## 1. Executive Summary & Strict Scope Boundary

This implementation executes **only Group 1 (Safe, Mechanical Optimizations)** from Section 8 of `docs/LONG_TERM_SCALABILITY_PERFORMANCE_AUDIT.md`, applying the established `inventoryBatches` bounded-query + on-demand historical-loading pattern across non-financial append-only/queue collections, hardening referential-integrity delete checks, protecting `localStorage` at 10,000+ SKUs, and eliminating the `>2,000`-sale co-occurrence rebuild loop.

### 1.1 Discrepancies Verified Against Current Codebase (Pre-Implementation Inspection)
Inspecting the live codebase prior to editing confirmed:
1. **`inventoryBatches` pattern & catalog search optimization:** `inventoryBatches` (active-only listener + historical toggle), `computeTopActivityValues` scan cap (`300`), and `ProductsPage` search debounce/table pagination were already implemented in the repository. Meanwhile, `auditLogs`, `backups`, `stockAdjustments`, `websiteOrders`, and `staffSales` remained unbounded full-collection `onSnapshot` subscriptions, and were completed in this pass.
2. **Co-occurrence `MAX_PROCESSED_SALE_IDS = 2000` FIFO eviction loop:** `ShopDataContext.tsx` passed unsorted `sales` + `staffSales` into `syncCooccurrenceWithBackend` (`upsellCooccurrenceService.ts`), so once a shop exceeded `2,000` completed sales, evicted oldest sale IDs triggered recurring `/api/upsell/cooccurrence/rebuild` passes on page boot.
3. **Audit-proposed indexes vs. actual queries implemented:** Because Group 2 financial windowing (`P1-C`/`P1-D`) is **not** part of Group 1, `firestore.indexes.json` receives all composite indexes required by **Group 1** queries (`products`, `purchases`, `saleItems`, `purchaseItems`, `auditLogs`, `backups`, `stockAdjustments`, `websiteOrders`, `staffSales`). Unused Group 2 ledger-window indexes (`sales`, `expenses`, `stockMovements` date-range indexes) were intentionally omitted until Group 2 is approved.

### 1.2 Intentionally Untouched (Group 2 Scope Reserved for Approval)
The following components were **explicitly left untouched**:
- **Full-history live `onSnapshot` listeners:** `sales`, `saleItems`, `purchases`, `purchaseItems`, and `expenses` remain full live subscriptions in `src/contexts/ShopDataContext.tsx` so all Dashboard KPIs, Analytics YoY charts, Reports totals, FIFO batch reconciliation, and supplier payables maintain exact parity (`0.00 PKR` drift).
- **`stockMovements` live listener & `Dashboard` / `Reports` / `Expenses` / `Analytics` financial math:** No calculation formulas, FIFO logic, or rollup schemas were changed.
- **`staffCatalog` and `storefrontCatalog` live listeners** (`ShopDataContext.tsx` sync effects): Preserved for Group 2 Decision C.
- **`firestore.rules`:** Zero security rule modifications were made.
- **`GoogleSheetsSyncContext.tsx` row structure & workbook schema:** Sheet names, column headers, and row contents remain identical (with an explicit on-demand full hydration guard strictly for the `'Stock Adjustments'` tab when paginated).

---

## 2. CRITICAL: Deploy-First Composite Index Prerequisite

> **DO NOT deploy updated client code querying Group 1 collections until every index in [`firestore.indexes.json`](../firestore.indexes.json) reaches `Enabled` / `Ready` status in Firebase Console.**  
> Running bounded/filtered/ordered queries against unbuilt composite indexes fails in Firestore with `FAILED_PRECONDITION: The query requires an index`.

### 2.1 Rollout Sequence
1. **Step 1 — Deploy Indexes First:**
   ```bash
   firebase deploy --only firestore:indexes
   ```
2. **Step 2 — Verify Index Status:** Confirm all `11` newly added composite indexes show **`Enabled`** in Firebase Console → Firestore → Indexes (large existing collections build indexes asynchronously and may take several minutes).
3. **Step 3 — Deploy Application Bundle:** Only after all indexes report `Enabled`, build and deploy the application.

### 2.2 Newly Added Composite Indexes (`firestore.indexes.json`)

| Collection | Fields & Sort Order | Group 1 Query Purpose |
|---|---|---|
| `products` | `(ownerUid ASC, supplierId ASC)` | `deleteSupplier` `limit(1)` referential-integrity guard |
| `purchases` | `(ownerUid ASC, supplierId ASC)` | `deleteSupplier` `limit(1)` referential-integrity guard |
| `saleItems` | `(ownerUid ASC, productId ASC)` | `deleteProduct` `limit(1)` referential-integrity guard |
| `purchaseItems` | `(ownerUid ASC, productId ASC)` | `deleteProduct` `limit(1)` referential-integrity guard |
| `auditLogs` | `(ownerUid ASC, createdAt DESC)` | Bounded live `auditLogs` (`limit(100)`) + `"Load Older Events"` cursor pagination |
| `backups` | `(ownerUid ASC, createdAt DESC)` | Bounded live `backups` (`limit(50)`) + `"Load Older Backups"` cursor pagination |
| `stockAdjustments` | `(ownerUid ASC, createdAt DESC)` | Bounded live `stockAdjustments` (`limit(100)`) + `"Load Older Adjustments"` cursor pagination |
| `websiteOrders` | `(ownerUid ASC, status ASC, createdAt DESC)` | Active `websiteOrders` queue (`status in [...]`) + historical `Delivered` / `Cancelled/Rejected` cursor pagination & server counts |
| `staffSales` | `(ownerUid ASC, syncedToLedger ASC)` | Owner real-time unsynced reconciliation listener (`syncedToLedger == false`) |
| `staffSales` | `(staffAuthUid ASC, saleDate DESC)` | Staff portal bounded live bills (`limit(100)`) + `"Load Older Bills"` cursor pagination |
| `staffSales` | `(staffAuthUid ASC, status ASC)` | Server aggregation (`count()`, `sum(totalAmount)`) for Staff Portal all-time completed bills card |

*(Verified programmatically against `firestore.indexes.json` in `src/services/group1Scalability.test.ts`.)*

---

## 3. Detailed Changes by Area

### 3.1 Indexed `limit(1)` Delete Referential-Integrity Guards (`P0-B`)
Previously, `ProductsPage.tsx` and `SettingsPage.tsx` checked deletion safety via client-side `saleItems.some(...)`, `purchaseItems.some(...)`, `products.some(...)`, or `purchases.some(...)` before calling service delete helpers.

- **`src/services/productService.ts` (`deleteProduct`):**
  - Always executes indexed server checks against `saleItems` (`where('ownerUid', '==', uid), where('productId', '==', product.id), limit(1)`) and `purchaseItems` (`where('ownerUid', '==', uid), where('productId', '==', product.id), limit(1)`) unless `options?.hasHistoricalTransactions === true` short-circuits immediately.
  - Passing `{ hasHistoricalTransactions: false }` no longer skips database verification.
- **`src/services/supplierService.ts` (`deleteSupplier`):**
  - Always executes indexed server checks against `products` (`where('ownerUid', '==', uid), where('supplierId', '==', id), limit(1)`) and `purchases` (`where('ownerUid', '==', uid), where('supplierId', '==', id), limit(1)`) unless `options?.hasLinkedRecords === true` short-circuits immediately.
- **`src/pages/ProductsPage.tsx` & `src/pages/SettingsPage.tsx`:**
  - Updated delete callers so they only pass `{ hasHistoricalTransactions: true }` / `{ hasLinkedRecords: true }` when an in-memory reference is positively detected; otherwise they pass `undefined`, forcing the `limit(1)` DB check (protecting future windowed queries).

---

### 3.2 Bounded Live Listeners, Cursor Pagination & Lossless Exports (`P0-C`, `P0-D`, `P1-A`)

Created **`src/services/historyPaginationService.ts`** (430 lines) to centralize pagination limits, cursor queries, PKT day timestamp conversion (`getKarachiDayTimestampRange`), deduplicating merge (`mergeByIdKeepingPrimary`), server counts/aggregations (`getCountFromServer`, `getAggregateFromServer`), and full history hydration helpers.

| Collection | Previous Listener | Group 1 Live Listener | On-Demand Pagination / Server Aggregates |
|---|---|---|---|
| `auditLogs` | Unbounded (`shops/{uid}/auditLogs`) | `orderBy('createdAt', 'desc'), limit(100)` (`AUDIT_LOGS_LIVE_LIMIT`) | `fetchAuditLogsPage` (`startAfter`), `fetchAuditLogsCount`, `fetchAuditLogsByDate` (PKT date filter) |
| `backups` | Unbounded (`shops/{uid}/backups`) | `orderBy('createdAt', 'desc'), limit(50)` (`BACKUPS_LIVE_LIMIT`) | `fetchBackupsPage` (`startAfter`), `fetchBackupsCount` |
| `stockAdjustments` | Unbounded (`shops/{uid}/stockAdjustments`) | `orderBy('createdAt', 'desc'), limit(100)` (`STOCK_ADJUSTMENTS_LIVE_LIMIT`) | `fetchStockAdjustmentsPage` (`startAfter`), `fetchStockAdjustmentsCount`, `fetchAllStockAdjustmentsForExport` |
| `websiteOrders` | Unbounded (`shops/{uid}/websiteOrders`) | `where('status', 'in', ['Pending Confirmation', 'Confirmed', 'Out for Delivery']), orderBy('createdAt', 'desc')` | `fetchHistoricalWebsiteOrdersPage` (`limit(50)`, `startAfter`), `fetchHistoricalWebsiteOrderCounts` |
| `staffSales` *(Owner)* | Unbounded (`ownerUid == uid`) | `where('syncedToLedger', '==', false)` | Reconciled bills live in owner `sales`; avoids downloading every reconciled staff bill twice |
| `staffSales` *(Staff)* | Unbounded (`staffAuthUid == auth.uid`) | `orderBy('saleDate', 'desc'), limit(100)` (`STAFF_SALES_LIVE_LIMIT`) | `fetchStaffSalesPage` (`startAfter`), `fetchStaffCompletedSalesSummary` (`count()` + `sum('totalAmount')`) |

#### Context & UI Integration
- **`src/contexts/ShopDataContext.tsx`:**
  - Bounded `auditLogs`, `backups`, `stockAdjustments`, `websiteOrders`, Owner `staffSales`, and Staff `staffSales` queries.
  - Added non-breaking optional fields on `ShopDataContextValue`: `auditLogsHasMore`, `auditLogsLastDoc`, `backupsHasMore`, `backupsLastDoc`, `stockAdjustmentsHasMore`, `stockAdjustmentsLastDoc`, `staffSalesHasMore`, `staffSalesLastDoc`.
  - Updated `listenList` with optional `extraConstraints`, `pageLimit`, and `onPageMeta`.
- **`src/contexts/OfflineSyncContext.tsx`:**
  - Exposed `staffSalesHasMore` and `staffSalesLastDoc` onto `OfflineSyncContextValue`.
- **`src/contexts/GoogleSheetsSyncContext.tsx`:**
  - **Lossless `'Stock Adjustments'` Tab Sync & Workbook Export:** When `tabsToSync.includes('Stock Adjustments')` (and inside `exportWorkbook()`), checks `stockAdjustmentsHasMoreRef.current`; if `true`, calls `fetchAllStockAdjustmentsForExport(shopId)` and merges via `mergeByIdKeepingPrimary(live, fullAdjustments)` before mapping spreadsheet rows. When `stockAdjustmentsHasMore` is `false` (<=100 rows), zero extra Firestore reads occur.
- **`src/pages/SettingsPage.tsx`:**
  - **Lossless JSON Manual Backup:** Hydrates full `stockAdjustments` via `fetchAllStockAdjustmentsForExport(shopId)` when `stockAdjustmentsHasMore` is true.
  - **Data Backups Card:** Uses `fetchBackupsCount` for total backup count, removes the old `.slice(0, 15)` display truncation, and adds **`Load Older Backups`** cursor pagination.
- **`src/pages/ActivityLogsPage.tsx`:**
  - Uses `fetchAuditLogsCount` for total event KPIs, `fetchAuditLogsByDate` when filtering by date (so historical dates outside the newest 100 logs still appear accurately), and **`Load Older Events`** cursor pagination.
- **`src/pages/StockAdjustmentsPage.tsx` & `src/pages/InventoryPage.tsx`:**
  - Added `fetchStockAdjustmentsCount` KPI display and **`Load Older Adjustments`** / **`Load Older Adjustment History`** (`damaged` tab) cursor pagination.
- **`src/pages/WebsiteOrdersPage.tsx` (`WebsiteOrdersView`):**
  - Displays live queue (`Pending Confirmation`, `Confirmed`, `Out for Delivery`) immediately with `fetchHistoricalWebsiteOrderCounts` for Delivered / Cancelled badges & KPIs.
  - Automatically loads first historical page (`50` rows) when switching to `Delivered` or `Cancelled/Rejected` tabs, plus **`Load Completed & Cancelled Orders`** and **`Load Older Orders`** buttons.
  - Preserved exact `WebsiteOrdersPage.tsx` cancel/deliver flows and refreshes historical counts after transitions.
- **`src/pages/StaffPortalView.tsx`:**
  - Uses `fetchStaffCompletedSalesSummary` (`count()` + `sum(totalAmount)`) for accurate `ownStats.allTotal` / `ownStats.allCount` (adding local `pendingSales` totals while unsynced) and adds **`Load Older Bills`** cursor pagination.

---

### 3.3 `localStorage` Quota Protection at 10,000+ Products (`P1-B`, Part 1)

At 10,000+ SKUs, serializing full product and template arrays into `localStorage` exceeds the browser's ~5 MB storage limit (`QuotaExceededError`), threatening queued offline POS sales (`cm_offline_sale_queue_`).

1. **Owner Catalog Cache (`src/services/offlineSyncService.ts` + `src/contexts/ShopDataContext.tsx`):**
   - `saveCachedOwnerCatalog` now stores compact v2 presence metadata (~160–220 bytes: counts + booleans + timestamp) instead of full `categories`, `brands`, `products`, and `productTemplates` arrays (relying on Firestore's IndexedDB `persistentLocalCache` configured in `src/lib/firebase.ts`).
   - `loadCachedOwnerCatalog` remains backwards-compatible with v1 entries.
2. **Staff Offline Catalog & Sales Cache (`src/services/offlineSyncService.ts`):**
   - Enforces `MAX_STAFF_CATALOG_LOCAL_BYTES = 1_500_000` (1.5 MB) on `cm_offline_staff_catalog_`; if serialized catalog exceeds 1.5 MB, removes the bulky `localStorage` key so offline POS sales queue quota is protected while Firestore IndexedDB cache serves offline catalog queries.
   - Caps `saveCachedStaffSales` (`cm_offline_staff_sales_`) at the most recent `100` bills.
   - `saveQueuedOfflineSales` (`cm_offline_sale_queue_`) automatically catches `QuotaExceededError`, evicts non-critical caches (`cm_owner_catalog_v1_`, `cm_offline_staff_catalog_`, `cm_offline_staff_sales_`, `cm_low_stock_state_v1_`), and retries once so offline cash sales are never dropped.
3. **Low-Inventory Episode State (`src/services/lowInventoryNotificationService.ts`):**
   - Updated `evaluateLowInventoryStateTransitions` so healthy untripped products (`status === 'ok' && episodeSeq === 0`) are **omitted** from `cm_low_stock_state_v1_` (pruning legacy healthy records as well), while retaining `'low'` items and recovered items with `episodeSeq > 0` so monotonic `episodeSeq` and deterministic `dedupeId` values remain exact.

---

### 3.4 Co-occurrence `>2,000`-Sale Rebuild Loop Fix (`P1-B`, Part 2)

In `shared/upsellCacheSchema.ts`, `MAX_PROCESSED_SALE_IDS = 2000` bounds `processedSaleIds` to a sliding FIFO window of the 2,000 most recent IDs. Previously:
- `ShopDataContext.tsx` passed unsorted `sales` + `staffSales` to `syncCooccurrenceWithBackend`.
- Once `totalCompletedSales > 2,000`, older IDs evicted from `processedSaleIds` appeared "missing" during boot checks and caused repeated `/api/upsell/cooccurrence/rebuild` POSTs.

**Implemented Fix:**
- **`src/contexts/ShopDataContext.tsx`:** Sorts `completedSales` strictly oldest-to-newest (`saleDate ASC, createdAt.seconds ASC, saleDateTime ASC, id ASC`) before calling `syncCooccurrenceWithBackend` so the tail `2,000` entries always align chronologically with `processedSaleIds`.
- **`src/services/upsellCooccurrenceService.ts`:**
  - In `syncCooccurrenceWithBackend` (incremental sync branch when `!forceResetRebuild`) and `scheduleCooccurrenceBackfill`: when `processedSaleIds.length >= MAX_PROCESSED_SALE_IDS && totalCompletedSales >= MAX_PROCESSED_SALE_IDS`, scans **only** `validCompletedSales.slice(-MAX_PROCESSED_SALE_IDS)` for missing sales.
  - Explicit full rebuilds (`forceResetRebuild: true`, e.g., on sale edit/cancellation or manual reconciliation) continue to rebuild chronologically across the full history cleanly in chunks.

---

## 4. Modified & Added Files Inventory

| File | Role of Change |
|---|---|
| `firestore.indexes.json` | Added 11 Group 1 composite indexes (`products`, `purchases`, `saleItems`, `purchaseItems`, `auditLogs`, `backups`, `stockAdjustments`, `websiteOrders`, `staffSales`) |
| `src/services/historyPaginationService.ts` *(New)* | Bounded limits, cursor page fetchers, PKT day range helper, `mergeByIdKeepingPrimary`, server count/aggregate helpers, `fetchAllStockAdjustmentsForExport` |
| `src/services/productService.ts` | Always run indexed `limit(1)` `saleItems`/`purchaseItems` checks unless `hasHistoricalTransactions === true` |
| `src/services/supplierService.ts` | Always run indexed `limit(1)` `products`/`purchases` checks unless `hasLinkedRecords === true` |
| `src/pages/ProductsPage.tsx` | Pass `{ hasHistoricalTransactions: true }` only when positive in-memory match exists |
| `src/pages/SettingsPage.tsx` | Supplier delete caller fix + lossless JSON backup `stockAdjustments` hydration + total backup count & `"Load Older Backups"` |
| `src/contexts/ShopDataContext.tsx` | Bounded listeners + pagination metadata (`HasMore`/`LastDoc`) + Owner `syncedToLedger == false` `staffSales` split + chronological co-occurrence input sort |
| `src/contexts/OfflineSyncContext.tsx` | Forwarded `staffSalesHasMore` and `staffSalesLastDoc` |
| `src/contexts/GoogleSheetsSyncContext.tsx` | Lossless on-demand hydration of `stockAdjustments` when `Stock Adjustments` tab syncs or XLSX exports |
| `src/pages/ActivityLogsPage.tsx` | Server `auditLogs` count, PKT date-filtered Firestore query, and `"Load Older Events"` cursor pagination |
| `src/pages/StockAdjustmentsPage.tsx` | Server `stockAdjustments` count KPI and `"Load Older Adjustments"` cursor pagination |
| `src/pages/InventoryPage.tsx` | Added `"Load Older Adjustment History"` cursor pagination in Damaged/Adjustments tab |
| `src/pages/WebsiteOrdersPage.tsx` | Historical KPI counts (`getCountFromServer`), lazy tab loading, and `"Load Completed & Cancelled Orders"` / `"Load Older Orders"` pagination |
| `src/pages/StaffPortalView.tsx` | Server completed-bills count & revenue sum (`getAggregateFromServer`) + `"Load Older Bills"` cursor pagination |
| `src/services/offlineSyncService.ts` | Compact owner catalog metadata, 1.5 MB `staffCatalog` `localStorage` cap, 100-item `staffSales` cap, `QuotaExceededError` queue auto-eviction retry |
| `src/services/lowInventoryNotificationService.ts` | Omit healthy untripped `ok/episodeSeq: 0` items from `cm_low_stock_state_v1_` |
| `src/services/upsellCooccurrenceService.ts` | Saturated-buffer suffix scan (`slice(-MAX_PROCESSED_SALE_IDS)`) in sync & backfill paths |
| `src/services/financialTransactions.test.ts` | Added regression assertions verifying delete guards still run `limit(1)` DB checks when `false` flag is passed |
| `src/services/upsellCooccurrenceService.test.ts` | Added regression test covering >2,000-sale loop prevention, new sale ingestion, and explicit reset rebuild |
| `src/services/group1Scalability.test.ts` *(New)* | Tests `firestore.indexes.json` Group 1 coverage, `historyPaginationService` helpers, and 10,000-SKU `localStorage` quota protection |

---

## 5. Verification Results (Observed vs. Unexecuted)

### 5.1 Automated Verification Executed in Workspace
All commands below executed cleanly after the final code/test edit:

| Check | Command / Tool | Result | Notes |
|---|---|---|---|
| **Full Vitest Suite** | `npx vitest run` | **36 test files passed, 175 tests passed** (`exit code 0`) | Includes new/updated tests in `group1Scalability.test.ts`, `upsellCooccurrenceService.test.ts`, and `financialTransactions.test.ts` (uses mocked Firestore/jsdom `localStorage`) |
| **TypeScript Type Check** | `npm run lint` (`tsc --noEmit`) | **Passed (`exit code 0`)** | Zero TypeScript errors across frontend, shared, and server files |
| **Production Build** | `npm run build` (`vite build && esbuild server.ts ...`) | **Passed (`exit code 0`)** | Cleanly compiles Vite SPA bundle (`dist/`) and Node server (`dist-server/server.js`) |

### 5.2 Unexecuted Live Environment Checks (Recommended Staging Checklist Before Production Rollout)
Because no live Firebase project / Firebase Emulator / interactive Chrome session was attached in this workspace, the following remain **unexecuted** and should be verified against a staging Firebase project after deploying `firestore.indexes.json`:
1. Confirm all 11 composite indexes report **`Enabled`** in Firebase Console (`firebase deploy --only firestore:indexes`) with zero `FAILED_PRECONDITION` errors in browser DevTools.
2. Verify `ActivityLogsPage`, `StockAdjustmentsPage`, `InventoryPage`, `SettingsPage` backups, `WebsiteOrdersPage` (`Delivered` / `Cancelled/Rejected` tabs), and `StaffPortalView` (`Load Older Bills`) load page boundaries without duplicate rows or missing entries.
3. Verify `GoogleSheetsSyncContext` `'Stock Adjustments'` tab sync & XLSX export include >100 historical adjustments seamlessly.
4. Verify owner delete of a product sold/purchased only historically (`saleItems` / `purchaseItems` present) and supplier with historical POs/products is blocked with a clear user message.
5. Verify a shop with `>2,000` completed sales performs `0` automatic `/api/upsell/cooccurrence/rebuild` loops on refresh while still ingesting the `2,151st` sale.

---

## 6. Deferred Group 2 Decisions (Not Implemented — Awaiting Approval)

When ready to tackle the remaining full-history collections (`sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`), explicit product/engineering sign-off is needed on Section 8 Group 2 of `docs/LONG_TERM_SCALABILITY_PERFORMANCE_AUDIT.md`:
1. **Decision A — Financial Aggregation:** Atomic pre-aggregated `dailySummaries` / `monthlySummaries` / `shopMetrics/allTime` rollup docs (Option A1) vs. Firestore `getAggregateFromServer` + on-demand range queries (Option A2).
2. **Decision B — Google Sheets Scaling at 50k–100k+ Rows:** True delta row/summary upserts + rolling-window workbook vs. archive exports.
3. **Decision C — 10k+ SKU Derived Catalogs:** Replacing owner live `staffCatalog` / `storefrontCatalog` listeners + array-diff effects with write-through catalog updates, plus on-demand `productTemplates` / storefront pagination.
4. **Decision D — Cursor-Streamed Full JSON Backup:** Streaming `500`-doc cursor batches during full JSON backup export once primary transaction collections are windowed.
