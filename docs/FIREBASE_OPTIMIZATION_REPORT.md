# CareMart Firebase & Firestore Cost Optimization Report

## 1. Previously Completed Optimizations (Verified Present Before This Pass)

The following optimizations were already implemented and verified intact in the repository prior to this pass:

- **P0-1 — Co-Occurrence Cache (`src/services/upsellCooccurrenceService.ts`):** Persists `lastFirestoreRevisionSaved` in `localStorage`, skips `runTransaction` on `upsellCache/cooccurrence_v2` when local revision has not advanced, coalesces rapid sales on a `90,000` ms (`90s`) debounce window, and preserves immediate in-memory upsell suggestions.
- **P0-2 — Stock Adjustment Reads (`src/services/shopService.ts`):** `createStockAdjustment()` uses the composite-indexed query (`ownerUid`, `productId`, `status == 'active'`) instead of scanning all `inventoryBatches`.
- **P0-3 — Module-Load Connection Probe (`src/lib/firebase.ts`):** Removed automatic module-load `getDocFromServer('test/connection')`, retaining `testConnection()` only as a manual helper.
- **P0-4 — Startup Verification Gating (`shopService.ts`, `websiteOrderService.ts`, `staffService.ts`):** Added `localStorage` verification/signature caching for `ensureShopInitialized()`, `syncStorefrontMeta()`, and `ensureUsernameStaffLookupIndexes()`.
- **P0-5 — Server REST Read Deduplication (`server.ts`):** Routed `/api/auth/owner-setup-status` through `getPrimaryOwnerUidCached()` and reused `staffMap` from `authorizeOwnerUser()` on staff routes.
- **P1-1 — Upsell Feedback Batching (`src/services/upsellFeedbackService.ts`, `server/upsellFeedbackStore.ts`, `server.ts`):** Coalesces `shown`, `accepted`, `dismissed`, and `removed_after_add` events on an `8,000` ms window (plus visibility/pagehide flush, `localStorage` cross-tab queue sync, retries, and `eventId` deduplication) without delaying live upsell suggestions.

---

## 2. Optimizations Implemented in This Pass

### 2.1 Initialization Cache TTL (`SHOP_INIT_CACHE_TTL_MS` → 24 Hours)
- **File:** `src/services/shopService.ts`
- **Change:** Changed `SHOP_INIT_CACHE_TTL_MS` from 7 days (`7 * 24 * 60 * 60 * 1000`) to **exactly 1 day / 24 hours** (`24 * 60 * 60 * 1000`). Preserved `forceVerify`, `shopName`, and `ownerName` cache-bypass conditions and missing-doc invalidation.
- **Test Coverage:** `src/services/startupCostOptimization.test.ts` (fake-timer TTL boundary check before/at 24h + bypass flag checks).

### 2.2 Historical Records Loading (Bounded Active Batches + UI Pagination)
- **Files:** `src/services/shopService.ts`, `src/contexts/ShopDataContext.tsx`, `src/pages/InventoryPage.tsx`
- **Implemented:**
  - Extended `ShopDataContext` `listenList` to accept `extraConstraints?: QueryConstraint[]` and scoped the permanent `inventoryBatches` live `onSnapshot` listener with `where('status', '==', 'active')` (zero new indexes required; active sales and website orders only ever consume `'active'` batches).
  - Added `fetchHistoricalInventoryBatches(uid)` (parallel queries for `'exhausted'` and `'cancelled'` using the existing `(ownerUid, status, purchaseDate)` index in `firestore.indexes.json`) and `mergeInventoryBatches()` in `src/services/shopService.ts`.
  - Updated `src/pages/InventoryPage.tsx` with an on-demand **"Load Exhausted & Cancelled Batches"** / **"Hide Historical Batches"** toggle (reusing cached results across toggles with zero duplicate Firestore reads) plus `50`-row UI pagination (`Show more` / `Show all`) for both **FIFO Batches** and **Stock Movements**.
- **Safely Deferred Scope (Integrity & Index Safety):**
  - Server-side date-windowing on `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `stockMovements`, `stockAdjustments`, `auditLogs`, and `staffSales` was intentionally **not** truncated. `firestore.indexes.json` currently has no `(ownerUid, saleDate)` / `(ownerUid, createdAt)` composite indexes for date-filtered queries (which would fail in live Firestore with `FAILED_PRECONDITION` until deployed), and `ReportsPage`, `AnalyticsPage`, `DashboardPage`, `GoogleSheetsSyncContext` (14-tab export + monthly summaries), `ProductsPage` delete-safety checks, `SettingsPage` manual backups, and `StaffPortalView` totals all require complete ledger records. `SalesPage` already paginates UI rows via `SALES_HISTORY_PAGE_SIZE`, and `persistentLocalCache` serves unchanged historical documents from IndexedDB.
- **Test Coverage:** `src/services/historicalBatchLoading.test.ts`, `src/pages/inventoryHistoricalBatches.test.tsx`.

### 2.3 Google Sheets Sync Read/Write Optimization & Failed-Queue Loop Fix
- **Files:** `src/services/sheetsQueueService.ts`, `src/contexts/GoogleSheetsSyncContext.tsx`
- **Changes:**
  - Updated `ensureIntegrationDoc()` to accept `options?: { knownIntegration?: GoogleSheetsIntegration | null }`, skipping `getDoc` when the live `integrations/googleSheets` listener already supplies state, skipping no-op `updateDoc` writes when normalized fields are unchanged, and falling back to `setDoc` only if `updateDoc` throws `not-found`.
  - Updated `enqueueOrUpdateSyncJob()` to accept `options?: { knownExisting?: SheetsSyncJob | null }`, skipping `getDoc` when live queue state is known, creating directly when `knownExisting === null`, and skipping no-op updates when `jobType`, `targetSheets`, `recordCount`, `status`, `retryCount`, `lastError`, and `summary` match.
  - Updated `src/contexts/GoogleSheetsSyncContext.tsx` to supply `knownIntegration` / `knownExisting` across integration status and queue helpers, and fixed a listener loop where `'failed'` jobs in `queueJobs` repeatedly re-triggered `executeSync` on error snapshots (now drains only `status === 'pending'` jobs once per shop/auth/online key while preserving retries and error handling).
- **Test Coverage:** `src/services/sheetsQueueService.test.ts`.

### 2.4 Purchase Cancellation (`cancelPurchase`) Query Optimization
- **Files:** `src/services/shopService.ts`, `src/pages/PurchasesPage.tsx`
- **Changes:**
  - Updated `cancelPurchase(uid, purchase, reason, options?)` to accept `{ preloadedItems?: PurchaseItem[]; knownPurchaseBatches?: InventoryBatch[] }`.
  - Skips the `purchaseItems` query when validated `preloadedItems` match `purchase.itemCount > 0` and `purchase.id`.
  - Matches `knownPurchaseBatches` against active line items per `productId`; skips `inventoryBatches` queries when all active items' batches are already known, and falls back to `30`-product `in`-chunked queries (`2 × ceil(U / 30)` instead of `2 × U`) for any missing/exhausted batches.
  - Always re-reads the authoritative `purchase`, `supplier`, `products`, and `inventoryBatches` inside `runTransaction` so concurrent partial sales, exhausted batches, stock restoration, FIFO checks, and duplicate-cancel protection remain strictly atomic and server-verified.
  - Updated `src/pages/PurchasesPage.tsx` to pass `preloadedItems` and `knownPurchaseBatches` from context state (defaulting `inventoryBatches = []` for partial test mocks).
- **Test Coverage:** `src/services/financialTransactions.test.ts` (12-product chunked query reduction, 0-query preloaded fast path + live `tx.get` race rejection + duplicate-cancel rejection, exhausted-batch fallback), `src/pages/duplicateClickProtection.test.tsx`, `src/components/supplierEditUi.test.tsx`.

### 2.5 Firestore Security Rules Lookup Optimization
- **File:** `firestore.rules`
- **Changes (Zero Security Weakening):**
  - Removed redundant `isOwnerAuthUser() && isNotStaffAccount(request.auth.uid)` re-evaluation inside `isAddedAdminOf(shopId)` because its sole caller (`isOwner(shopId)`) already enforces both checks immediately beforehand.
  - Ordered zero-lookup self-ID / path checks (`userId == request.auth.uid`, `adminUid == request.auth.uid`, `stateId == 'ownerSetup'`, and `staffAuthMap` self-read `(isStaffPasswordUser() && request.auth.uid == authUid)`) before database `exists()` / `get()` calls so denied requests or staff self-lookups short-circuit cleanly.
  - Removed redundant `shopExists(shopId)` (`exists(/shops/{shopId})`) lookups from `allow get`, `allow update`, and `allow delete` across `/shops/{shopId}/*` subcollections. `/shops/{shopId}` has `allow delete: if false;`, every subcollection `allow create` rule (plus root `adminLookup`/`adminAuthMap`/`staffLookup`/`staffAuthMap` creation and public `websiteOrders`/`items` creation) still enforces `shopExists()` (or `staffCanAddSales(shopId)` for `staffSales`), and all `get`/`update`/`delete` rules continue to enforce `isOwner(shopId)` / `staffCanAddSales(shopId)`, `existing().ownerUid == shopId`, field immutability, `hasOnly(...)`, and state-machine invariants.
- **Test & Lint Coverage:** `src/services/firestoreRulesSecurity.test.ts` (structural/security-invariant and lookup-order assertions + `dirtyDozenCases` matrix from `firestore.rules.test.ts`) and `npx eslint firestore.rules` (`@firebase/eslint-plugin-security-rules`).

---

## 3. Verification Runs & Observed Results

| Check | Command / Tool | Observed Result |
|---|---|---|
| **Full Automated Test Suite** | `npx vitest run` | **Passed:** `34` test files, `167` tests passed (`0` failures) |
| **Firestore Rules Security Linter** | `npx eslint firestore.rules` | **Passed:** exit code `0` (`0` errors, `0` warnings) |
| **TypeScript Type Check** | `lint_applet` (`tsc --noEmit`) | **Passed:** exit code `0` (`0` errors) |
| **Production Build** | `compile_applet` (`npm run build`) | **Passed:** Vite production bundle compiled cleanly |

---

## 4. Pending Actions & Environment Prerequisites

1. **Deploy Updated `firestore.rules`:** `firebase-applet-config.json` is not configured in this workspace, so updated rules in `firestore.rules` have **not** been deployed to a live Firebase project yet. Deploy `firestore.rules` before releasing to production (`firebase deploy --only firestore:rules`).
2. **Live Firebase Emulator Rules Unit Testing:** `java` is not installed in this container environment, so live `@firebase/rules-unit-testing` execution against the local Firestore Emulator could not be run. Once in an environment with Java / Firebase CLI, run the Emulator rules test suite against `dirtyDozenCases` (`firestore.rules.test.ts`).
3. **Optional Future Ledger Windowing:** If future transaction volume requires date-windowed listeners on `sales`, `saleItems`, `purchases`, `expenses`, or `auditLogs`, deploy the corresponding `(ownerUid, <dateField>)` composite indexes in `firestore.indexes.json` first and add historical range hydration for reports, analytics, backups, and Google Sheets exports.
