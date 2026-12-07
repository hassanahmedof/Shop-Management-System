# Care Mart — Sales Search Optimization Report

**Date:** 2026-12-07  
**Reference Audit:** `docs/SALES_SEARCH_SCALABILITY_AUDIT.md`  
**Scope:** Low-risk stabilization of Sales & Staff POS product search caches and incremental catalog reconciliation without altering Firestore schema, rules, indexes, offline behavior, or business calculations.

---

## 1. Summary of Changes Implemented

| File | Change | Purpose |
|---|---|---|
| `src/services/productSearchService.ts` | Added `itemSearchIndexCache` (`WeakMap`), `recentCompiledCatalogs` (`MAX_RECENT_COMPILED_CATALOGS = 4`), `tryReuseCompiledCatalog`, `getProductSearchPerfStats` / `resetProductSearchPerfStats`, `haveSameProductSearchMetadata`, `haveSameStaffCatalogSearchMetadata`, `reconcileSearchableProducts`, and `reconcileSearchableStaffCatalog`. | Preserves compiled `_searchIdx` tokens and `activeIndices` across post-sale `currentStock` array updates while invalidating only `results = null` in cached query entries so matched `candidateIndices` are rescored and re-sorted with fresh stock counts and in-stock tie-breaking. |
| `src/pages/SalesPage.tsx` | Replaced inline `activeProducts` / `prevSearchableRef` loop and duplicate `haveSameProductSearchMetadata` with `reconcileSearchableProducts(..., { includeInactive: false })`; stabilized `allowedUnitsByProductId` via `prevAllowedUnitsMapRef`. | Eliminates full-catalog `Map` reallocation and duplicate metadata diffing after sales complete while keeping Quick Add, Edit Sale, duplicate-cart prevention, and inactive filtering intact. |
| `src/pages/StaffPortalView.tsx` | Replaced unconditional `mapStaffCatalogToSearchable(activeCatalog)` with `reconcileSearchableStaffCatalog(..., { includeInactive: false })`; stabilized `allowedUnitsByProductId` via `prevAllowedUnitsMapRef` and `haveSameStaffCatalogSearchMetadata`. | Prevents full Staff POS search-index regeneration whenever `effectiveCatalog` updates from online/offline sales; `OfflineSyncContext.tsx` and offline queuing behavior were left completely untouched. |
| `src/pages/ProductsPage.tsx` | Replaced unconditional `mapProductsToSearchable(...)` (`searchableCatalog`) with `reconcileSearchableProducts(..., { includeInactive: true })`. | Avoids rebuilding search metadata across all active and inactive SKUs on stock updates. |
| `src/contexts/ShopDataContext.tsx` | Added `isStaffCatalogSameForIntelligence` and `intelOwnerReconcileRef` / `intelStaffReconcileRef` incremental reconciliation refs. | Prevents staff stock-only updates from re-scheduling `scheduleCatalogIntelligenceBuild` and avoids full-catalog remapping when metadata changes. |
| `src/services/salesSearchStabilization.test.ts` *(New)* | Added 4 unit/scale regression tests (1,500–5,000 SKUs). | Proves stock updates yield zero search index rebuilds and zero full compiled-catalog rebuilds while preserving mid-word, multi-keyword, brand/category/size matching, and in-stock ranking shifts. |
| `src/components/salesSearchStabilizationUi.test.tsx` *(New)* | Added `SalesPage` UI integration test (200 products). | Verifies post-sale stock updates (`25 -> 18`, `5 -> 0`) immediately display `Stock: 18 Piece` and `Out of Stock` in Quick Add with `indexBuilds: 0` and `compiledCatalogRebuilds: 0`. |
| `src/pages/StaffPortalView.test.tsx` *(Updated)* | Updated `../services/productSearchService` mock to use `vi.importActual` (with mocked `../lib/firebase`), keeping `queryProductsFromDatabase` mocked. | Supplies `reconcileSearchableStaffCatalog` and `haveSameStaffCatalogSearchMetadata` to `StaffPortalView` tests without initializing Firebase Auth. |

---

## 2. Safety Rules Confirmation

- **Unchanged Files Verified:** `firestore.rules`, `firestore.indexes.json`, `src/contexts/OfflineSyncContext.tsx`, `src/services/offlineSyncService.ts`, `src/services/salesService.ts`, `src/services/purchasesService.ts`, `src/services/inventoryBatchService.ts`, `src/utils/analytics.ts`, and `src/utils/reports.ts` were not modified.
- **No Database/Search-Engine Migration:** No Firestore pagination, new indexes, or external search engines were introduced, and no blocking network calls were added to checkout.
- **No Data Removal:** Inactive products remain intact in all shared catalog sources (`ProductsPage` passes `includeInactive: true`; `SalesPage` and `StaffPortalView` filter active items via `includeInactive: false`).
- **No Production Deploy:** Nothing was deployed or published, and no production Firestore records were read or written.

---

## 3. Verification & Test Results

| Check | Command | Result |
|---|---|---|
| TypeScript Check | `npx tsc --noEmit` / `lint_applet` | **Passed** (0 errors) |
| Targeted Search, Sales & Staff Suites | `npx vitest run src/services/salesSearchStabilization.test.ts src/components/salesSearchStabilizationUi.test.tsx src/services/productActiveStatus.test.ts src/components/productActiveStatusUi.test.tsx src/pages/StaffPortalView.test.tsx src/hooks/useSalesAssistant.test.ts src/services/remainingScalabilityScale.test.ts src/services/catalogIntelligenceService.test.ts src/components/ProductRelatedSuggestions.test.tsx` | **Passed** — 9 test files, **49 / 49 tests passed** |
| Full Test Suite | `npx vitest run --reporter=dot` | **Passed** — 47 test files, **228 / 228 tests passed** (93.87s) |
| Production Build | `npm run build` + `compile_applet` | **Succeeded** — Frontend `dist/` and backend `dist-server/server.js` built cleanly |

---

## 4. Measured Performance & Bundle Comparison

### Search Stabilization Metrics (`[BENCH_SEARCH_STABILIZATION]`)
Measured in `src/services/salesSearchStabilization.test.ts` on a **5,000-product** in-memory catalog after warming queries (`cetam`, `pampers jumbo`, `gsk imported 120ml`, `paracetamol`) and updating stock on 2 items (`12 -> 0`, `10 -> 7`):

- **`indexBuilds`:** `0` (previously rebuilt per new `SearchableProductItem` when mappers lacked reconciliation or `_searchIdx` pointer preservation)
- **`compiledCatalogRebuilds`:** `0` (compiled `activeIndices` array reused verbatim)
- **`compiledIndexReuses`:** `1`
- **`candidateCacheHits`:** `1` (re-scored & re-sorted cached candidates with fresh stock so in-stock `prod_1` ranked ahead of out-of-stock `prod_2`)
- **`reconcileMs`:** `8.88 ms` (diffing 5,000 items and updating 2 stock entries in place)
- **`searchReuseMs`:** `5.91 ms` (re-evaluating cached candidate match set with updated stock tie-breakers)

> **Measurement Caveat:** These synthetic Vitest figures measure in-memory JavaScript CPU time only. They do **not** measure live Firestore network latency, cold-start document downloads, or browser IndexedDB read/write overhead.

### Production Bundle Size Comparison (Before vs. After `compile_applet`)
| Artifact | Pre-Edit Baseline (`SALES_SEARCH_SCALABILITY_AUDIT.md`) | Post-Edit (`compile_applet`) | Delta |
|---|---|---|---|
| **Frontend `dist/` Total** | `5,977,834` bytes (51 files) | `5,984,195` bytes (51 files) | `+6,361` bytes (`+0.11%`) |
| **Backend `dist-server/server.js`** | `194,863` bytes (`190.3 KiB`) | `194,863` bytes (`190.3 KiB`) | `0` bytes |
| `dist/assets/SalesPage-*.js` | `~58K` | `57,489` bytes (`~56.1 KiB`) | Slightly smaller (consolidated duplicate comparator) |
| `dist/assets/StaffPortalView-*.js` | `~45K` | `46,499` bytes (`~45.4 KiB`) | `~+1.5 KiB` |
| `dist/assets/ProductsPage-*.js` | `~82K` | `83,163` bytes (`~81.2 KiB`) | `~+1.2 KiB` |
| `dist/assets/index-*.js` | `~1.3 MiB` | `1,300,715` bytes (`1.24 MiB`) | Unchanged order of magnitude |

---

## 5. Remaining Risks & Git Commit Status

### Remaining Risks (Out of Scope for This Phase)
- **Initial Listener Scale:** `ShopDataContext` still subscribes to unbounded `products`, `productTemplates`, and `staffCatalog` snapshots on cold start/cleared cache. When catalog size grows beyond ~5,000–10,000 active SKUs, scoping live listeners to `isActive == true` or introducing server-side token indexing may be warranted.
- **Unrelated Dead Helpers & Unused Assets:** Pre-existing dead exports (`queryProductsPageFromDatabase`, `queryOwnerCollectionPageSlice`) and unused `public/assets/aistudio/` assets noted in `docs/SALES_SEARCH_SCALABILITY_AUDIT.md` remain untouched in this phase.
- **Compiled Catalog LRU Window:** `recentCompiledCatalogs` caches the last 4 active catalog topologies; if an unexpected workflow rotates >4 distinct catalog arrays between searches, `getCompiledCatalog` safely falls back to `itemSearchIndexCache` (`WeakMap`) without rebuilding `_searchIdx` strings for unchanged items.

### Git Commit Status (Sandbox Environment)
- **Not Committed (Blocked in Sandbox):** Running `git status` returns `fatal: not a git repository (or any of the parent directories): .git`, and `gh` CLI is not available in this environment. No fabricated commit SHA is claimed; all local files remain in `/app/applet` for manual review, commit, and push.

---

## 6. Phase 2 Investigation: Bounded Catalog Loading Readiness & Guardrails

### Objective & Decision Taken
Evaluate and, if safe without risking broken search, offline POS, historical accuracy, or missing products, bound startup loading for Owner Sales POS (`shops/{shopId}/products`) and Staff POS (`shops/{shopId}/staffCatalog`), while keeping all Phase 1 search-cache optimizations untouched.

After a complete trace of listeners, queries, `firestore.rules`, `firestore.indexes.json`, `server.ts`, IndexedDB/offline persistence, and downstream consumers, **zero production source files, rules, or indexes were modified**. A safe, partial-free bounded loading cutover cannot be achieved without schema/rules approval, new composite indexes, a 100% production document backfill, and decoupling full-catalog owner consumers. Implementing a partial cutoff (`limit(K)` or prefix-only `orderBy('name').startAt(...)`) would silently break mid-word/multi-keyword search, drop older products, or break KPIs and offline POS.

---

### Full Consumer & Listener Trace

1. **Firestore Listeners (`src/contexts/ShopDataContext.tsx`):**
   - **Owner:** Subscribes to unbounded `shops/{shopId}/products` (`where('ownerUid', '==', uid)`, both active and inactive) and unbounded `productTemplates`. Runs startup helpers `ensureDefaultCategories` and `ensureProductsActiveStatus` (`shopBase.ts`).
   - **Staff:** Subscribes to unbounded `shops/{shopId}/staffCatalog` (`where('allowedStaffUids', 'array-contains', user.uid), where('isActive', '==', true), orderBy('name', 'asc')`) and mirrors to `saveCachedStaffCatalog` (`MAX_STAFF_CATALOG_LOCAL_BYTES = 1_500_000` in `src/services/offlineSyncService.ts`; above ~1.5 MB it clears the `localStorage` mirror and relies on Firestore's `persistentLocalCache` in IndexedDB with default 40 MB LRU cap).
2. **Downstream `products` Consumers Requiring Full Catalog Today:**
   - `SalesPage.tsx` (active Quick Add + full `productMap` for Edit Sale / historical order lines)
   - `ProductsPage.tsx` (active + inactive catalog management, search, and `saleItems` pre-delete checks)
   - `DashboardPage.tsx` (`computeDashboardSummary(products, ...)` for `totalProducts`, `totalStockQuantity`, `totalInventoryValue`, low/out/expiring alerts)
   - `InventoryPage.tsx`, `PurchasesPage.tsx`, `ReportsPage.tsx`, `AnalyticsPage.tsx`, `StockAdjustmentsPage.tsx`
   - `SettingsPage.tsx` (`handleManualBackupExport`, supplier/brand/category delete checks, `rebuildAllCatalogProjections`)
   - `StaffManagementPage.tsx`, `WebsiteOrdersPage.tsx`, `GoogleSheetsSyncContext.tsx`, `useSalesAssistant.ts`

---

### Verified Architectural Blockers

1. **Search Semantics vs. Native Firestore Queries:** `searchProductsCatalog` (`src/services/productSearchService.ts`) requires case-insensitive **mid-word substring** (`cetam` -> `Paracetamol`), **unordered multi-keyword** (`pampers jumbo`), and **7-field cross-attribute matching** (`name`, `brandName`, `categoryName`, `originType`, `bottleSize`, `storageLocation`, plus template `variant`/`searchKeywords` and category `description`), ranked with `currentStock > 0` preference and `Intl.Collator`. Firestore cannot evaluate substring `includes()` or cross-field unordered matching without loading matching candidates or building n-gram/token indexes, and `orderBy('name').startAt(...)` is explicitly disallowed because it breaks mid-word and attribute search.
2. **Strict `firestore.rules` Allowlists & Mandatory 100% Backfill:** `isValidProduct` (lines 426–473) and `isValidStaffCatalogItem` (lines 314–346) enforce `data.keys().hasOnly([...])`. Production documents currently have neither search token arrays nor `updatedAt` delta-sync indexes in `firestore.indexes.json`. Adding token/delta fields requires explicit rules deployment, new composite indexes, and backfilling 100% of existing documents before client cutover so legacy SKUs do not vanish.
3. **Full-Catalog Consumer Coupling:** Bounding `ShopDataContext.products` without migrating `DashboardPage` inventory KPIs (`totalInventoryValue`, `totalStockQuantity`, low-stock/expiry counts) to summary rollups and updating `InventoryPage` / `ReportsPage` / `SettingsPage` / `GoogleSheetsSyncContext` to paginated reads would silently break dashboard KPIs, exports, and referential integrity checks.
4. **Offline Staff POS vs. `server.ts` Endpoint:** `server.ts` proxies requests using the caller's Firebase ID token (`Authorization: Bearer`) and Firestore REST `:runQuery` (no Firebase Admin SDK). Moving catalog search to `server.ts` still reads full data on cold start, becomes stale on direct client->Firestore writes (`createSale`, `createPurchase`, `createStockAdjustment`), and **cannot serve offline Staff POS**, which requires active assigned SKUs cached locally in IndexedDB/localStorage.

---

### Before / After Comparison & Files Changed (Phase 2)

| Dimension | Before Phase 2 Audit | After Phase 2 Guardrails |
|---|---|---|
| **Production App Code, Rules, Indexes** | Phase 1 search stabilization active across `productSearchService.ts`, `SalesPage.tsx`, `StaffPortalView.tsx`, `ProductsPage.tsx`, `ShopDataContext.tsx` | **100% unchanged** — no risky partial truncation, no `firestore.rules`/`firestore.indexes.json` changes, no Phase 1 rewrites |
| **Catalog Loading & Offline Regressions** | Scale (`remainingScalabilityScale.test.ts`), search stabilization (`salesSearchStabilization.test.ts`), and provisioning (`offlineAndProvisioning.test.ts`) suites | **Added `src/services/catalogLoadingGuardrails.test.ts`** (5 regression tests): 10,500-SKU tail-alphabetical & mid-word/multi-keyword search, `queryProductsPageFromDatabase` exact `pageSize` & `pageSize+1` boundaries, empty/unauth role guards, inactive SKU preservation, deleted-SKU safety, and multi-sale offline queue -> offline pause -> idempotent reconnect sync |
| **Firestore Read/Write Impact** | Unbounded cold-start snapshots cached in IndexedDB (`persistentLocalCache`) | **0 additional recurring reads or writes**; no new indexes or rules writes |
| **Cold-Start & Offline Behavior** | Cold start downloads active/owner catalog once into IndexedDB; offline staff POS deducts pending sales locally via `applyPendingSalesToCatalog` and syncs sequentially on reconnect | Preserved verbatim and verified under offline -> reconnect replay simulation |

#### Exact Files Added / Updated in Phase 2
1. `src/services/catalogLoadingGuardrails.test.ts` *(New — test-only)*
2. `docs/SALES_SEARCH_OPTIMIZATION_REPORT.md` *(Updated — single consolidated report)*

---

### Updated Verification & Build Results

| Check | Command | Result |
|---|---|---|
| Guardrail Regression Suite | `npx vitest run src/services/catalogLoadingGuardrails.test.ts` | **Passed** — **5 / 5 tests passed** |
| TypeScript / Lint Check | `npx tsc --noEmit` & `lint_applet` | **Passed** (0 errors) |
| Full Vitest Suite | `npx vitest run --reporter=dot` | **Passed** — **48 test files, 233 / 233 tests passed** (`96.37s`) |
| Production Build | `npm run build` & `compile_applet` | **Succeeded** — `dist/` (`6,480,232` bytes across 51 files) & `dist-server/server.js` (`194,863` bytes) |
| Git Status Check | `git status` | `fatal: not a git repository (or any of the parent directories): .git` (**Not committed in sandbox; no commit SHA**) |

---

### Recommended Safest Next Step (Pending User Approval & Schema/Index Migration)

Do **not** cap `ShopDataContext.products` or `staffCatalog` with `limit(N)` or prefix queries. When ready to optimize cold-start reads for >10,000 SKUs, execute this staged migration in strict order:
1. **Step A (Client + Rollups, Zero Truncation):** Add maintained inventory summary rollups (`totalProducts`, `totalStockQuantity`, `totalInventoryValue`, low/out/expiring buckets) on `shopSummaries` for `DashboardPage`, and switch `SettingsPage` backups/referential checks and `GoogleSheetsSyncContext` to paginated `startAfter` database queries.
2. **Step B (Approved Rules, Indexes & 100% Backfill):** Update `firestore.rules` allowlists (`hasOnly`) and `firestore.indexes.json` to permit indexed `updatedAtMs` delta cursors on `products` and `staffCatalog`, then run an explicit, verified backfill across 100% of existing documents before deploying client query changes.
3. **Step C (Delta-Synced Local Catalog + Explicit IndexedDB Sizing):** Configure `CACHE_SIZE_UNLIMITED` (or explicit persistent cache threshold) alongside `getDocs(where('updatedAtMs', '>', lastSyncMs))` + small change-feed/tombstone listener so both Owner POS and Offline Staff POS load **O(changed SKUs)** on startup while preserving full in-memory substring/multi-keyword search and 100% offline capability.

