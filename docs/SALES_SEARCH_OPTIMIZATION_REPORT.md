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

---

## 7. Phase 1 Code Hardening, Tooling & Dependency Audit

### Before / After Summary

| Area | Before (Verified in Code) | After (Phase 1 Safe Change or Skipped Reason) |
|---|---|---|
| **1. `OwnerLowStockLoginNotifier` (`src/App.tsx`)** | `sessionStorage.setItem(sessionKey, '1')` ran **before** `if (totalAlerts <= 0) return;`, permanently suppressing low-stock login alerts whenever products were still loading/empty (`ShopDataContext` clears `loading` early on v2 metadata) or alerts became non-zero later in the session. | **Fixed:** Computes alert counts first; returns without setting `sessionStorage` when `totalAlerts <= 0`; sets `sessionStorage` (with in-memory `useRef` fallback if storage throws) **only after** firing `showToast`. Exported `OwnerLowStockLoginNotifier` cleanly. |
| **2. Server Firebase Config Parsing (`server.ts`)** | Top-level `JSON.parse(fs.readFileSync(configPath, 'utf8'))` crashed synchronously at import time on malformed JSON or non-object JSON (`null`), and did not strip surrounding quotes from env strings. | **Fixed:** Added `loadFirebaseConfigFromFile` & `resolveServerFirebaseConfig` with `try/catch`, plain-object validation, sanitized `console.warn` (logs only `'firebase-applet-config.json'` + generic reason — never keys, values, or raw contents), and quote stripping while preserving env precedence and `getFirebaseProjectId()` error contract. |
| **3. Production `start` Script (`package.json`)** | `"start": "NODE_ENV=production node dist-server/server.js"` fails on Windows `cmd.exe`. | **Fixed:** Added `"cross-env": "^10.1.0"` and updated `"start"` to `"cross-env NODE_ENV=production node dist-server/server.js"`. Verified `npx cross-env NODE_ENV=production node -e "console.log(process.env.NODE_ENV)"` outputs `production`. |
| **4. ESLint & TypeScript Config (`eslint.config.mjs`, `package.json`)** | `npm run lint` ran only `tsc --noEmit`; `eslint.config.mjs` lacked `dist-server/**/*`, omitted JS/MJS rules (causing ignore warnings on `npx eslint .`), and importing `@typescript-eslint/parser@8.75.0` throws `Error: typescript-eslint does not support TS 7.0.` against `typescript@7.0.2`. | **Hardened Safely:** Preserved `tsconfig.json` (`strict: true`) and `@firebase/eslint-plugin-security-rules` (`flat/recommended` on `**/*.rules` untouched). Added `dist-server/**/*` + documented TS 7.0 parser exclusion in `eslint.config.mjs`, enabled safe JS/MJS rules, and updated `"lint"` to `"tsc --noEmit && eslint ."`. |
| **5. `xlsx` Dependency Audit (`xlsx@0.18.5`)** | `npm audit` returns `ENOLOCK` (repo uses `bun.lock`); `bun audit` flags `xlsx@0.18.5` with 2 High advisories (`GHSA-4r6h-8v6p-xvw6` Prototype Pollution, `GHSA-5pgg-2g8v-p4x9` ReDoS) and no patched npm version >0.18.5. | **Skipped Migration (Blocker Reported) + Tested:** App has **zero** `.xlsx`/`.xls` import paths (`SettingsPage.tsx` imports `.json` only); `xlsx` is lazy-loaded strictly for two internal data exports (`exportAllTabsWorkbook`, `exportReportExcel`). Replacing with `exceljs@4.4.0` pulls `unzipper@^0.10.11` -> deprecated `fstream@^1.0.12` (so vulnerabilities are not automatically eliminated) and uses Node-only `main` / ~1.6 MB+ UMD browser bundle (~4× larger than `xlsx`'s `420.35 kB` chunk). Kept `xlsx` intact and added export regression tests. |

### Exact Files Changed (Phase 1)
1. `src/App.tsx` — Fixed `OwnerLowStockLoginNotifier` session flag timing and exported component for testing.
2. `server.ts` — Added `loadFirebaseConfigFromFile` and `resolveServerFirebaseConfig` with safe parsing and non-sensitive warnings.
3. `package.json` & `bun.lock` — Added `cross-env` (`^10.1.0`), updated `start` and `lint` scripts.
4. `eslint.config.mjs` — Added `dist-server/**/*`, JS/MJS rules, and documented TS 7.0 exclusion while keeping Firebase security-rules checks intact.
5. `src/components/OwnerLowStockLoginNotifier.test.tsx` *(New)* — Verifies loading, zero-alert, deferred alert arrival, duplicate-toast prevention, and non-owner toast clearing.
6. `server/firebaseConfigParsing.test.ts` *(New)* — Verifies malformed/empty/non-object JSON handling, secret-free logging, env precedence, and quote stripping.
7. `src/utils/excelExportRegression.test.ts` *(New)* — Verifies real `xlsx` OOXML round-trip export compatibility across all 14 workbook tabs and financial reports.
8. `docs/SALES_SEARCH_OPTIMIZATION_REPORT.md` — Added this consolidated Phase 1 section.

> **Business Logic & Security Confirmation:** Zero changes were made to sales, purchases, expenses, stock calculations, FIFO logic, inventory transactions, financial reports, authentication, permissions, `firestore.rules`, `firestore.indexes.json`, or production data.

### Exact Validation Results

| Check | Command | Exact Result |
|---|---|---|
| TypeScript Check | `npx tsc --noEmit` | **Passed** (`0` errors) |
| Combined Lint Check | `npm run lint` (`tsc --noEmit && eslint .`) | **Passed** (`0` errors, `0` warnings; `firestore.rules` + JS/MJS checked) |
| Targeted Phase 1 Tests | `npx vitest run src/components/OwnerLowStockLoginNotifier.test.tsx server/firebaseConfigParsing.test.ts src/utils/excelExportRegression.test.ts` | **Passed** — `3` files, `7 / 7` tests passed |
| Complete Test Suite | `npm test -- --reporter=dot` | **Passed** — `51` test files, `240 / 240` tests passed (`106.90s`) |
| Production Build | `npm run build` & `compile_applet` | **Passed** — `dist/` (`6,480,347` bytes across `51` files), `dist-server/server.js` (`196,672` bytes) |
| Cross-Platform Start Check | `npx cross-env NODE_ENV=production node -e "console.log(process.env.NODE_ENV)"` | **Passed** (`production`) |
| Dependency Audit | `bun audit` (`npm audit` reported `ENOLOCK` under `bun.lock`) | `4` advisories (`xlsx@0.18.5`: 2 high; transitive `firebase > ... > @grpc/grpc-js@1.9.16`: 1 high, 1 low) |

### Git Commit & Environment Status
- **Not Committed or Pushed:** `git status` returns `fatal: not a git repository (or any of the parent directories): .git` in this sandbox, so no commit SHA or GitHub push link can be generated here. All Phase 1 changes remain locally in `/app/applet` for manual commit/push, and execution stopped cleanly after Phase 1 awaiting your explicit approval before any Phase 2/Phase 3 work.

---

## 8. Phase 2 Code Splitting, TypeScript Split & Static Asset Verification

### Before / After Summary

| Area | Before (Verified in Code) | After (Phase 2 Implemented or Intentionally Retained/Skipped) |
|---|---|---|
| **1. Route-Level Code Splitting (`src/App.tsx`)** | All 14 lazy-loaded views (`ActivityLogsPage`, `AnalyticsPage`, `DashboardPage`, `ExpensesPage`, `InventoryPage`, `ProductsPage`, `PurchasesPage`, `ReportsPage`, `SalesPage`, `SettingsPage`, `StaffManagementPage`, `StaffPortalView`, `StockAdjustmentsPage`, `WebsiteOrdersPage`) already use `React.lazy()` + `<Suspense fallback={<PageSuspenseFallback />}>`. | **Left Untouched (Already Complete):** Verified all 14 page modules emit separate production chunks in `dist/assets/` and are referenced dynamically by `dist/assets/index-*.js`. |
| **2. TypeScript Configuration Split (`tsconfig.json`, `tsconfig.app.json`, `tsconfig.server.json`, `tsconfig.test.json`, `package.json`)** | Single root `tsconfig.json` mixed `"types": ["vite/client"]` and `"DOM"` across browser code (`src/`), Node code (`server.ts`, `server/`), tooling (`vite.config.ts`, `vitest.config.ts`), and Vitest tests (`src/**/*.test.*` using `node:fs`/`process.cwd()`/`server/googleSheetsService` alongside `localStorage`). | **Safely Split via Project References:**<br>- `tsconfig.app.json`: strict browser/Vite/React client code (`src/`, `shared/`, excluding `**/*.test.ts(x)`) with `"types": ["vite/client"]` and `["ES2022", "DOM", "DOM.Iterable"]`.<br>- `tsconfig.server.json`: strict Node/server code (`server.ts`, `server/`, non-test `shared/`, `src/types/shop.ts`, `vite.config.ts`, `vitest.config.ts`, `firestore.rules.test.ts`, excluding `**/*.test.ts(x)`) with `"types": ["node"]` and `["ES2022"]` (no `DOM`).<br>- `tsconfig.test.json`: Vitest suites (`src/**/*.test.ts(x)`, `shared/**/*.test.ts`, `server/**/*.test.ts`, `firestore.rules.test.ts`) referencing `tsconfig.app.json` and `tsconfig.server.json` with `["vite/client", "node"]` + `DOM`, preventing Node or DOM leakage into production configs without silently excluding any file.<br>- Fixed `server/discordNotifierLowInventory.test.ts:172` (`RequestInfo \| URL` -> `Parameters<typeof fetch>[0]`) so server tests do not rely on DOM globals.<br>- Updated `package.json` with `typecheck:app`, `typecheck:server`, `typecheck` (`tsc -b`), and `lint` (`npm run typecheck && eslint .`) so `tsc --noEmit` on the empty solution root never silently skips checking files. |
| **3. Static Assets & Vite (`vite.config.ts`, `public/assets/aistudio/`)** | `src/assets/` does not currently exist in the workspace; `public/assets/aistudio/` contains `de5e09af727cfebcec5349fc8760382a_75ebdde0.jpg` (`399,135` bytes) and `original-7169d40663fb75a13bdee2d6bf6ca8f6_a0709e9f.png` (`1,425,346` bytes) with zero references in `src/`, `server/`, `shared/`, `index.html`, `metadata.json`, or `server.ts`. `vite.config.ts` includes `copy-unbundled-src-assets` (`"Do not remove."`) to copy `src/assets` into `dist/src/assets` on build. | **Retained Untouched (Intentional):**<br>- Kept `copy-unbundled-src-assets` in `vite.config.ts`: it exists to preserve root-relative `/src/assets/...` URLs (such as runtime/template `generate_image` assets) in `dist/` builds, guards with `fs.existsSync(srcAssets)`, and adds zero overhead when `src/assets/` is absent.<br>- Kept `public/assets/aistudio/*`: Vite copies them byte-for-byte to `dist/assets/aistudio/*`, avoiding breakage if external AI Studio hosting references those URLs. |

### Exact Files Changed (Phase 2)
1. `tsconfig.app.json` *(New)* — Client browser/Vite/React composite TypeScript project config (`declarationDir`/`tsBuildInfoFile` under gitignored `node_modules/.tmp/`).
2. `tsconfig.server.json` *(New)* — Server Node TypeScript project config without DOM/Vite client types.
3. `tsconfig.test.json` *(New)* — Test project config referencing `tsconfig.app.json` and `tsconfig.server.json` so 100% of `.test.ts`/`.test.tsx` files remain strictly checked.
4. `tsconfig.json` — Converted to solution-style root `"files": []` with `"references"` to `tsconfig.app.json`, `tsconfig.server.json`, and `tsconfig.test.json`.
5. `package.json` — Added `typecheck:app`, `typecheck:server`, and `typecheck` scripts; updated `lint` to `npm run typecheck && eslint .`.
6. `eslint.config.mjs` — Updated comment to reference `tsc -b` (`npm run typecheck`).
7. `server/discordNotifierLowInventory.test.ts` — Replaced DOM-global `RequestInfo | URL` annotation on line 172 with standard `Parameters<typeof fetch>[0]`.
8. `docs/SALES_SEARCH_OPTIMIZATION_REPORT.md` — Appended this Phase 2 verification and implementation section.

> **Business Logic & Security Confirmation:** Zero changes were made to sales, purchases, expenses, stock calculations, FIFO, inventory, financial reports, authentication, permissions, `firestore.rules`, `firestore.indexes.json`, database schema, Firebase configuration, or production data. No unnecessary dependencies were added, and nothing was deployed.

### Verification, Intermediate Failures & Final Test Results

- **Initial Failures Caught & Fixed During Verification:**
  1. `npx tsc --noEmit -p tsconfig.server.json` initially caught `server/discordNotifierLowInventory.test.ts(172,42): error TS2552: Cannot find name 'RequestInfo'` because DOM types had been removed from server checking; fixed with `Parameters<typeof fetch>[0]`.
  2. Initial `tsconfig.app.json` check including `src/**/*.test.ts` caught 7 Vitest test files under `src/services/` importing `node:fs`/`node:path`/`process.cwd()` or `../../server/googleSheetsService` / `../../firestore.rules.test`; isolated production browser/Node boundaries cleanly via `tsconfig.test.json` so zero files are excluded while keeping production client and server types separate.
  3. `npx tsc -b --noEmit` failed with `TS6310: Referenced project ... may not disable emit` under composite project references; resolved by using `"typecheck": "tsc -b"` (emitting declarations/tsbuildinfo solely inside gitignored `node_modules/.tmp/`).

- **Final Passing Checks:**

| Check | Command | Exact Result |
|---|---|---|
| Client TypeScript Check | `npm run typecheck:app` (`tsc --noEmit -p tsconfig.app.json`) | **Passed** (`0` errors) |
| Server TypeScript Check | `npm run typecheck:server` (`tsc --noEmit -p tsconfig.server.json`) | **Passed** (`0` errors) |
| Composite Project-Ref Type Check | `rm -rf node_modules/.tmp && npm run typecheck` (`tsc -b`) | **Passed** (`0` errors; `150 / 150` `.ts`/`.tsx` files covered, `0` uncovered) |
| ESLint & Combined Lint | `npx eslint .` & `npm run lint` (`lint_applet`) | **Passed** (`0` errors, `0` warnings) |
| Full Test Suite | `npm test -- --reporter=dot` | **Passed** — `51` test files, `240 / 240` tests passed (`117.08s`) |
| Production Build | `npm run build` & `compile_applet` | **Passed** — `dist/` (`51` files), `dist-server/server.js` (`192.1kb`) |
| Lazy-Loaded Pages & Asset URLs | Node verification against `dist/` | **Passed** — `14 / 14` lazy page chunks present in `dist/assets/` & referenced by `dist/assets/index-*.js`; both `public/assets/aistudio/*` files verified byte-for-byte in `dist/assets/aistudio/*` |

### Remaining Risks & Git Status
- **Unused Hosted Assets Size:** `public/assets/aistudio/` (`~1.74 MiB` across two images) remains unreferenced in application code; retained intentionally until external hosting dependency is confirmed.
- **Vite 8 Config Warning & Entry Bundle Size:** `vite build` notes `__dirname` in `vite.config.ts:22` (`configLoader: 'native'` future deprecation) and `dist/assets/index-*.js` remains `1,525.50 kB` (`442.95 kB` gzip). Both were left untouched to preserve asset plugin behavior and avoid unapproved build/chunk refactors.
- **Sandbox Git Status:** `/app/applet` has no `.git` directory (`fatal: not a git repository`), so changes could not be committed or pushed to GitHub from this environment. Execution stopped after Phase 2 awaiting explicit approval before Phase 3.

---

## 9. Phase 3 Code Audit, Products Modal Extraction, Deferred Search & Projection Timeout Hardening

### Before / After Summary

| Area | Before (Verified in Code) | After (Implemented or Intentionally Retained) |
|---|---|---|
| **A. Unused Imports & Dead Code Audit (`TypeScript 7` Static Analysis)** | `npx tsc --noEmit -p <config> --noUnusedLocals --noUnusedParameters --allowUnreachableCode false` across `tsconfig.app.json`, `tsconfig.server.json`, and `tsconfig.test.json` identified 5 unused imports and 1 unused local helper in `tsconfig.app.json` (`0` in server and test configs). | **Removed Proven-Safe Dead Code Only (6 files):**<br>- `src/contexts/GoogleSheetsSyncContext.tsx`: removed unused `SHEET_TAB_MAP` import.<br>- `src/contexts/ShopDataContext.tsx`: removed unused `getEffectiveBaseUnit` import.<br>- `src/hooks/useSalesAssistant.ts`: removed unused `filterEligibleUpsellCandidates` import.<br>- `src/pages/SalesPage.tsx`: removed unused `pluralizeUnit` import and dead local helper `stepRowQuantity` (`stepCreateRowQuantity` is active).<br>- `src/services/catalogBackfillService.ts`: prefixed unused API-compat parameter `_options?: { forceCheck?: boolean }` (callers such as `catalogTemplateService.ts:119` still pass 4 arguments).<br>- `src/utils/productTemplates.ts`: removed unused `OriginType` type import.<br>**Intentionally Retained:** `src/services/shopService.ts` (active test/compatibility barrel), all `src/components/*.tsx` (verified referenced in non-test `src/`), and existing service helper exports covered by regression tests. |
| **B. Smooth `ProductsPage` & Template Search (`src/pages/ProductsPage.tsx`, `src/components/ProductFormModal.tsx`)** | `ProductsPage.tsx` filtered the full `products` array and reset `catalogRenderLimit` synchronously on every `search` keystroke; Add-mode template search filtered `productTemplates` synchronously inside `ProductsPage`. | Added `deferredSearch = useDeferredValue(search)` in `ProductsPage.tsx` and `deferredTemplateSearch = useDeferredValue(templateSearch)` in `ProductFormModal.tsx`. Both `<input>` controls update immediately on keystroke while filtering, render-limit resets, and all 5 filters (category, brand, supplier, origin, active/inactive), sorting, and selection remain intact. |
| **C. Extracted Add/Edit Product Modal (`src/components/ProductFormModal.tsx`)** | Add/Edit modal state (`form`, `packagingUnits`, `templateSearch`, `quickType`, `savingLockRef`, etc.) and 1,400+ lines of modal JSX lived directly inside `ProductsPage.tsx`, causing typing/edits in the modal to re-render the full catalog page. | Extracted all modal state, packaging hierarchy helpers (`toFormPackagingRows`, `computeDerivedBasePrices`, `buildInitialModalState`), handlers (`applyProductTemplate`, `handleSubmit`, `handleQuickCreate`), and modal JSX into `src/components/ProductFormModal.tsx`. `ProductsPage.tsx` mounts `{modalState.open && <ProductFormModal key={modalState.sessionId} ... />}` with `useCallback` handlers, isolating modal typing so catalog rows have **0** extra re-renders while preserving validation, `roundMoney`/`roundMoneyUp` pricing, opening stock conversion, returnables, Edit mode, and `savingLockRef`. |
| **D. Non-Blocking `createProduct` Save (`src/services/productService.ts`)** | `createProduct` awaited `await syncCatalogProjectionsForProducts(...)` after `await batch.commit()`, hanging the Save Product dialog whenever Firestore `staff` / projection reads/writes stalled. | Preserved main `await batch.commit()` (product, `storefrontCatalog` if enabled, `stockMovements` + `inventoryBatches` when `initialStock > 0`, and `auditLogs`) verbatim. Moved `syncCatalogProjectionsForProducts(uid, [prodRef.id], { preloadedProducts: [createdProduct], syncStorefront: false })` to non-blocking background execution with `.catch(...)` calling `enqueueCatalogProjectionRetry(uid, [prodRef.id])` and preserving `enqueueSheetsBackgroundTask`. Kept `updateProduct` synchronous (now timeout-guarded by Section E). |
| **E. Firestore Timeout Protection (`src/services/catalogProjectionService.ts`)** | Network calls in `syncCatalogProjectionsForProducts` (`fetchProductsMapByIds`, `resolveAllowedStaffUids`, `resolvePendingReservations`, deleted-candidate `getDoc` probes, and `batch.commit()`) had no timeout bound or run-epoch superseding check. | Added `DEFAULT_CATALOG_PROJECTION_TIMEOUT_MS = 10_000`, `getCatalogProjectionTimeoutMs()`, `setCatalogProjectionTimeoutMs(ms)`, `CatalogProjectionTimeoutError`, `options?.timeoutMs`, and `createProjectionTimeoutGuard(timeoutMs)` guarding every Firestore read, order-item query, deleted-doc existence `getDoc`, and `batch.commit()` chunk. Added `.catch(() => undefined)` on wrapped promises to prevent late-reject unhandled rejections, skipped `projectionContextCache` updates when aborted, and added `latestProductSyncEpoch` so late/superseded runs neither commit stale `ops` nor overwrite newer projections; timeouts/failures cleanly call `enqueueCatalogProjectionRetry`. |

---

### Exact Files Created or Modified

1. `src/contexts/GoogleSheetsSyncContext.tsx` — Removed unused `SHEET_TAB_MAP` import.
2. `src/contexts/ShopDataContext.tsx` — Removed unused `getEffectiveBaseUnit` import.
3. `src/hooks/useSalesAssistant.ts` — Removed unused `filterEligibleUpsellCandidates` import.
4. `src/pages/SalesPage.tsx` — Removed unused `pluralizeUnit` import and dead local `stepRowQuantity` function.
5. `src/services/catalogBackfillService.ts` — Prefixed unused `options` parameter (`_options`) to preserve signature compatibility.
6. `src/utils/productTemplates.ts` — Removed unused `OriginType` type import.
7. `src/services/catalogProjectionService.ts` — Added configurable timeout guard (`CatalogProjectionTimeoutError`), promise rejection safety, aborted-cache skip, and `latestProductSyncEpoch` stale-run protection across all `syncCatalogProjectionsForProducts` Firestore calls.
8. `src/services/productService.ts` — Kept main `batch.commit()` intact and fired post-commit `syncCatalogProjectionsForProducts` in background with `.catch()` retry queuing.
9. `src/components/ProductFormModal.tsx` *(New)* — Extracted Add/Edit Product modal state, packaging/pricing logic, `savingLockRef`, and deferred template search.
10. `src/pages/ProductsPage.tsx` — Added `useDeferredValue(search)` for catalog filtering and switched modal rendering to keyed `<ProductFormModal />`.
11. `src/services/group2Phase3CatalogSync.test.ts` — Updated line 491–500 to await background `staffCatalog` projection sync via `vi.waitFor(...)` after `createProduct` returns immediately (`storefrontCatalog` still verified synchronously post-commit).
12. `src/services/productCreateAndTimeout.test.ts` *(New)* — Regression suite verifying zero/opening-stock `createProduct` batches, storefront toggle, non-blocking resolution under hung/failing background sync, retry enqueueing with zero unhandled rejections, timeout coverage across all 5 Firestore phases, and `latestProductSyncEpoch` stale-run protection.
13. `src/components/productModalAndSearchUi.test.tsx` *(New)* — UI suite verifying immediate search input typing + deferred filtering across filters, Add/Edit flows, whole-rupee template rounding, `savingLockRef` duplicate-click guard, and zero extra catalog row renders while typing inside `ProductFormModal`.
14. `docs/SALES_SEARCH_OPTIMIZATION_REPORT.md` — Appended this Section 9 summary.

> **Business Logic & Security Confirmation:** Zero changes were made to `firestore.rules`, `firestore.indexes.json`, Firestore document schemas, opening stock / FIFO / batch accounting logic, validation/pricing rounding semantics, sales/purchases/expenses, authentication/permissions, historical records, or live deployments.

---

### Verification Commands & Actual Results

| Check | Command | Exact Result |
|---|---|---|
| TypeScript Build & Project Refs | `npm run typecheck && npm run typecheck:app && npm run typecheck:server` (`tsc -b` + `-p tsconfig.app.json` + `-p tsconfig.server.json`) | **Passed** (`0` errors; root `npx tsc --noEmit` is an empty solution file with `"files": []`, so `tsc -b` and `-p` flags cover 100% of app, server, and test files) |
| Unused Locals / Params / Unreachable Code | `npx tsc --noEmit -p tsconfig.app.json --noUnusedLocals --noUnusedParameters --allowUnreachableCode false` (and same for `tsconfig.server.json` & `tsconfig.test.json`) | **Passed** (`0` unused locals, `0` unused parameters, `0` unreachable statements across all 3 projects) |
| ESLint & Workspace Lint | `npx eslint .` & `lint_applet` (`npm run lint`) | **Passed** (`0` errors, `0` warnings) |
| Targeted New & Modified Suites | `npx vitest run src/services/group2Phase3CatalogSync.test.ts src/services/productCreateAndTimeout.test.ts src/components/productModalAndSearchUi.test.tsx src/components/productActiveStatusUi.test.tsx src/pages/duplicateClickProtection.test.tsx` | **Passed** — `5` test files, `22 / 22` tests passed (`8.75s`) |
| Full Test Suite | `npm test -- --reporter=dot` | **Passed** — `53` test files, `246 / 246` tests passed (`86.14s`) |
| Production Build | `npm run build` & `compile_applet` | **Passed** — `dist/assets/ProductsPage-DMm7dYwP.js` (`109.89 kB` / `21.05 kB` gzip), `dist/assets/index-DacbbYEU.js` (`1,527.49 kB` / `443.56 kB` gzip), `dist-server/server.js` (`192.1kb`) |
| Git Status Check | `git status` | `fatal: not a git repository (or any of the parent directories): .git` (**Sandbox has no `.git` repo; local changes remain in `/app/applet`**) |

---

## 10. Non-Blocking `updateProduct` Catalog Projection Sync Fix

### Summary of Change

| Area | Before (Verified in Code) | After (Implemented) |
|---|---|---|
| **`updateProduct` Post-Commit Projection Sync (`src/services/productService.ts`)** | `updateProduct` called `await batch.commit();` and then `await syncCatalogProjectionsForProducts(uid, [productId]);`, causing a slow or failing projection sync to block or falsely report failure for an already-committed product update. | Preserved `await batch.commit();` intact as an awaited operation (product fields, whole-rupee pricing, audit log, and validation unchanged) and replaced the blocking projection `await` with the existing non-blocking pattern from `createProduct`: `void syncCatalogProjectionsForProducts(uid, [productId]).catch((projErr) => { enqueueCatalogProjectionRetry(uid, [productId]); console.warn('Background catalog projection sync failed after product update:', projErr); });` while preserving `enqueueSheetsBackgroundTask(...)`. |

### Exact Files Modified
1. `src/services/productService.ts` — Made `syncCatalogProjectionsForProducts(uid, [productId])` non-blocking after `await batch.commit()` inside `updateProduct`, queuing `enqueueCatalogProjectionRetry(uid, [productId])` and logging a warning on failure.
2. `src/services/group2Phase3CatalogSync.test.ts` — Updated post-`updateProduct` assertions on `staffCatalog` / `storefrontCatalog` to await background completion via `vi.waitFor(...)`.
3. `src/services/productActiveStatus.test.ts` — Updated post-`updateProduct` assertions on `staffCatalog` / `storefrontCatalog` to await background completion via `vi.waitFor(...)` while continuing to verify immediate `products` document updates synchronously after `await updateProduct(...)`.
4. `src/services/productCreateAndTimeout.test.ts` — Added regression tests covering healthy `updateProduct` background projection sync, non-blocking completion under hung or failing projection queries with `enqueueCatalogProjectionRetry` queueing and zero unhandled rejections, and preserved error propagation + skipped retry/Sheets queueing when `batch.commit()` fails.
5. `docs/SALES_SEARCH_OPTIMIZATION_REPORT.md` — Appended this Section 10 summary.

> **Business Logic & Security Confirmation:** Zero changes were made to `firestore.rules`, `firestore.indexes.json`, product update calculations, validation, Firestore batch contents, stock, FIFO, audit logs, permissions, `enqueueSheetsBackgroundTask`, or live deployments.

### Verification Commands & Actual Results

| Check | Command | Exact Result |
|---|---|---|
| TypeScript Checks & Unused Analysis | `npm run typecheck && npm run typecheck:app && npm run typecheck:server && npx tsc --noEmit -p tsconfig.test.json && npx tsc --noEmit -p tsconfig.app.json --noUnusedLocals --noUnusedParameters --allowUnreachableCode false` | **Passed** (`0` errors) |
| ESLint Check | `npx eslint .` | **Passed** (`0` errors, `0` warnings) |
| Targeted Product & Projection Suites | `npx vitest run src/services/productCreateAndTimeout.test.ts src/services/group2Phase3CatalogSync.test.ts src/services/productActiveStatus.test.ts` | **Passed** — `3` test files, `14 / 14` tests passed (`5.02s`) |
| Full Test Suite | `npm test -- --reporter=dot` | **Passed** — `53` test files, `248 / 248` tests passed (`84.93s`) |
| Production Build | `npm run build` | **Passed** — `dist/assets/ProductsPage-BRe3fGqR.js` (`109.99 kB` / `21.07 kB` gzip), `dist/assets/index-C3SFPBr-.js` (`1,527.49 kB` / `443.56 kB` gzip), `dist-server/server.js` (`192.1kb`) |

---

## 11. Scoped Concurrency & Safety Fixes (Late-Commit Race, Retry Queue Race, and FIFO Truncation Audit)

### Pre-Existing Completed Work Verified Untouched
- **`src/services/productService.ts` (`updateProduct` & `createProduct`)**: Verified `updateProduct` (lines 304–308) already executes `syncCatalogProjectionsForProducts(uid, [productId])` non-blocking after `await batch.commit()` with `.catch(...)` calling `enqueueCatalogProjectionRetry(uid, [productId])`. Left completely untouched.

---

### Audit & Implementation Summary

| Scope Item | Verified State Before | Action Taken & Rationale |
|---|---|---|
| **1. FIFO Allocation Truncation (`.slice(0, 50)`)** (`src/services/saleLedgerService.ts:243`, `src/services/staffService.ts:1274`, `src/services/salesService.ts:773`) | `batchAllocations` is truncated at 50 entries on sale creation, staff reconciliation, and sale edit. Although a single allocation `{ batchId, consumedBaseQty, unitCostInBase }` is ~80–120 bytes (so even ~495 allocations within Firestore's 500-write transaction limit is ~40–55 KiB, well under Firestore's 1 MiB document limit), `firestore.rules:583` (`isValidSaleItem`) strictly enforces `data.batchAllocations.size() <= 50`, `firestore.rules:557-563` and `525-529` enforce `hasOnly([...])` field allowlists, and undeclared subcollections are denied. Splitting a line item across multiple `saleItems` docs without rules/schema changes would break `editSale` (`salesService.ts` 1-item-per-`(productId, unitName)` key), `SalesPage` item-count checks, Sheets/Excel `Sales Details` export row semantics, and whole-rupee rounding. | **Left untouched (safely stopped per constraints).** Fixing this safely requires either: **(Option A — Simplest, backward-compatible)** raising `data.batchAllocations.size() <= 50` in `firestore.rules:583` to `<= 495` (or `<= 500`, bounded by Firestore's 500-write transaction ceiling) and removing `.slice(0, 50)` in all 3 services; or **(Option B — Unlimited multi-tx scale)** moving overflow allocations into a new `shops/{shopId}/saleItemAllocations` subcollection with matching `firestore.rules` and paginated cancellation/edit reads if transactions ever span > ~495 batches across multiple batched commits. |
| **2. Catalog Projection Late-Commit Race (`src/services/catalogProjectionService.ts`)** | `Promise.race` in `createProjectionTimeoutGuard` timed out the caller's promise after `timeoutMs`, but did not cancel an already-started `batch.commit()`. A newer `syncCatalogProjectionsForProducts` call could therefore commit first and subsequently be overwritten if the older `batch.commit()` settled late. | Added per-shop commit serialization (`shopCommitQueue = new Map<string, Promise<void>>()`) inside `commitBatchOps(shopId, ops, guard?)` (used by `syncCatalogProjectionsForProducts`, `syncCatalogProjectionsForStaffChange`, and `rebuildAllCatalogProjections`). Each commit queues behind `previousTail`, re-checks `guard?.isAborted()` and per-op `isActive()` (`isLatestForProduct(pid)`) immediately before staging and committing each chunk, prevents unhandled rejections on `executionPromise`, and always resolves `currentTail` + cleans up `shopCommitQueue` in `finally` so failed/rejected commits never deadlock later syncs. Updated `clearCachedCatalogProjectionContext(shopId?)` (test helper) to clear `shopCommitQueue`. *(Note: Firestore Web SDK `Promise.race` still cannot abort network transport of an already-started `batch.commit()`; serialization guarantees ordering against subsequent commits.)* |
| **3. Catalog Projection Retry Queue Concurrency Race (`src/services/catalogProjectionService.ts`)** | Both `flushPendingCatalogProjectionRetries` and `rebuildAllCatalogProjections` could drop product IDs enqueued while an async flush or rebuild was in flight (and did not guard against duplicate/whitespace-padded entries or same-ID re-enqueue mid-flush). | Added `retryEnqueueSeqCounter` and `lastRetryEnqueueSeq = new Map<string, number>()`, normalized/deduped trimmed IDs in `loadCatalogProjectionRetries`, `saveCatalogProjectionRetries`, and `enqueueCatalogProjectionRetry`, and introduced `snapshotCatalogProjectionRetries(shopId)` + `removeCatalogProjectionRetries(shopId, processedIds, snapshotSeqById)`. Both `flushPendingCatalogProjectionRetries` and `rebuildAllCatalogProjections` re-read `localStorage` synchronously post-`await` and remove only snapshot IDs whose enqueue sequence did not advance during the async operation. Failures in `flushPendingCatalogProjectionRetries` retain all queued IDs, and `clearCatalogProjectionRetries(shopId)` clears per-shop sequence tracking. |

---

### Exact Files Modified
1. `src/services/catalogProjectionService.ts` — Added `shopCommitQueue` per-shop commit serialization + per-op `isActive` guard + safe `finally` queue release in `commitBatchOps`, and sequence-tracked retry queue snapshot/removal (`snapshotCatalogProjectionRetries` / `removeCatalogProjectionRetries`) in `flushPendingCatalogProjectionRetries` and `rebuildAllCatalogProjections`.
2. `src/services/productCreateAndTimeout.test.ts` — Added `rejectHungBatchCommit` mock hook and 2 focused regression tests covering: (a) the 6-step late-commit race + rejected-older-commit queue recovery on `p_late_commit`, and (b) concurrent enqueue during `flushPendingCatalogProjectionRetries`, failure retention, same-ID re-enqueue preservation, duplicate normalization, and concurrent enqueue during `rebuildAllCatalogProjections`.
3. `docs/SALES_SEARCH_OPTIMIZATION_REPORT.md` — Appended this Section 11 summary.

> **Business Logic & Security Confirmation:** Zero changes were made to `firestore.rules`, `firestore.indexes.json`, `src/services/productService.ts` (`updateProduct`/`createProduct`), `src/services/saleLedgerService.ts`, `src/services/staffService.ts`, `src/services/salesService.ts`, `src/pages/SalesPage.tsx`, `server.ts`, `src/services/offlineSyncService.ts`, Excel import/export, FIFO/sales/purchase logic, or live deployments.

---

### Verification Commands & Actual Results

| Check | Command | Exact Result |
|---|---|---|
| Lint & TypeScript (`tsc -b` + `eslint .`) | `npm run lint` | **Passed** (`0` errors, `0` warnings) |
| Targeted Projection & Product Suites | `npx vitest run src/services/productCreateAndTimeout.test.ts src/services/group2Phase3CatalogSync.test.ts src/services/productActiveStatus.test.ts` | **Passed** — `3` test files, `16 / 16` tests passed (`2.65s`, including both new regression tests) |
| Full Test Suite | `npm test -- --reporter=dot` | **Passed** — `53` test files, `250 / 250` tests passed (`76.31s`) |
| Production Build | `npm run build` | **Passed** — `dist/assets/ProductsPage-CddSbnN5.js` (`109.99 kB` / `21.07 kB` gzip), `dist/assets/index-B1CBuvFu.js` (`1,528.65 kB` / `443.82 kB` gzip), `dist-server/server.js` (`192.1kb`) |






