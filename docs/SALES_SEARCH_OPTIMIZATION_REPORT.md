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

### Git Commit Status
- **Not Committed (Blocked in Sandbox):** Running `git status` returns `fatal: not a git repository (or any of the parent directories): .git`, and `gh` CLI is not available in this environment. All code, test, and report changes exist locally in `/app/applet` and **must be reviewed, committed, and pushed manually** from your local Git repository.
