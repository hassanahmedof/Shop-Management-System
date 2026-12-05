# Care Mart — Group 1 Rollout, Firebase Connection Audit & Index Deployment Guide

**Date:** 2026-12-05  
**Scope:** Group 1 Safe Scalability Optimizations, `StaffPortalView` Refresh Fix, Read-Only Firebase Connection Verification, and Safe Index Deployment Options (Group 2 remains unstarted)  
**Target Firebase Project:** `gen-lang-client-0942179409`  
**Target Firestore Database:** `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`

> **CRITICAL PRODUCTION DATA NOTICE:**  
> The shop owner confirmed that Firestore database `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` inside project `gen-lang-client-0942179409` currently holds **real production shop data** (products, sales, purchases, and expenses). **Do NOT run destructive seeding, test writes, or automated CLI deployments against it without backups and explicit index checks.**

---

## 1. Executive Summary

| Area | Status | Summary |
|---|---|---|
| **Group 1 Code Implementation** | **PASS (Local/Mocked)** | Bounded listeners, cursor pagination, lossless Stock Adjustments sync/export, `limit(1)` delete checks, 10k-SKU `localStorage` protection, and `>2,000`-sale co-occurrence loop fix implemented. |
| **`StaffPortalView` Redundant Refresh Fix** | **PASS (Local/Mocked)** | Removed duplicate direct aggregation call after online checkout, added `remoteSalesFingerprint` tracking and monotonic race-condition protection, and added 6 Vitest regression tests. |
| **Automated Test, Lint & Build Suite** | **PASS** | `37` Vitest files / `182` tests passed (mocked Firestore/jsdom), `tsc --noEmit` passed, `eslint firestore.rules` passed, `npm run build` passed. |
| **AI Studio App Firebase Connection** | **VERIFIED (Code + Runtime)** | Both `server.ts` and `src/lib/firebase.ts` connect to project `gen-lang-client-0942179409` and database `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`. |
| **External / Deployed Live App Connection** | **NOT VERIFIED** | Shared preview URL returned HTTP `404`; dev preview URL is behind AI Studio's `302` auth gate; external hosting environment variables cannot be inspected from this sandbox. |
| **AI Studio Secrets for CLI Key Deployment** | **UNSUPPORTED FOR CLI** | AI Studio Secrets works for app runtime `process.env`, but does not mount secret files or pass secrets into the Firebase CLI shell. |
| **Live Firestore Index Deployment (`11` Indexes)** | **NOT DEPLOYED / UNVERIFIED** | `firestore.indexes.json` defines all 25 indexes (`14` baseline + `11` Group 1), but indexes have not yet been deployed or verified `Enabled` on `gen-lang-client-0942179409`. |
| **Live Staging / Production Verification** | **NOT TESTED** | Pending index creation and verification against live Firestore. |

---

## 2. Group 1 Scalability Implementation & Recent Fixes

### 2.1 Core Group 1 Changes Already in Repository
1. **Indexed `limit(1)` Referential-Integrity Delete Guards:**
   - `src/services/productService.ts` (`deleteProduct`) and `src/services/supplierService.ts` (`deleteSupplier`) always verify historical transactions (`saleItems`, `purchaseItems`, `products`, `purchases`) using indexed `limit(1)` queries unless a positive in-memory match already blocks deletion.
2. **Bounded Live Listeners & Cursor Pagination (`src/services/historyPaginationService.ts`, `src/contexts/ShopDataContext.tsx`):**
   - `auditLogs`: `limit(100)` + PKT date-range search + `"Load Older Events"` cursor pagination.
   - `backups`: `limit(50)` + `getCountFromServer` total KPI + `"Load Older Backups"` cursor pagination.
   - `stockAdjustments`: `limit(100)` + `getCountFromServer` KPI + `"Load Older Adjustments"` cursor pagination + lossless full export in Google Sheets (`Stock Adjustments` tab), XLSX export, and Settings JSON backup.
   - `websiteOrders`: Live listener bounded to active statuses (`Pending Confirmation`, `Confirmed`, `Out for Delivery`) + lazy `50`-row historical pagination and server counts for `Delivered` / `Cancelled/Rejected`.
   - `staffSales`: Owner listener bounded to `syncedToLedger == false`; Staff portal bounded to `limit(100)` + `"Load Older Bills"` + server aggregation summary (`fetchStaffCompletedSalesSummary`).
3. **`localStorage` Quota Protection at 10,000+ SKUs (`src/services/offlineSyncService.ts`, `src/services/lowInventoryNotificationService.ts`):**
   - Owner catalog cache writes compact v2 presence metadata (~160–220 bytes) instead of full SKU arrays; staff offline catalog enforces a `1.5 MB` cap; queued offline sales auto-evict non-critical caches on `QuotaExceededError`; healthy untripped low-stock entries (`ok` / `episodeSeq === 0`) are omitted from storage.
4. **Co-occurrence `>2,000`-Sale Rebuild Loop Prevention (`src/contexts/ShopDataContext.tsx`, `src/services/upsellCooccurrenceService.ts`):**
   - Completed sales are sorted chronologically oldest-to-newest before incremental sync, and saturated FIFO buffers (`>= 2,000` IDs) scan only the tail window (`slice(-2000)`), eliminating boot-time rebuild loops.

### 2.2 `StaffPortalView.tsx` Redundant Summary Refresh & Race Guard Fix
- **Root Causes Identified:**
  1. `handleSaveStaffSale` called `refreshRemoteCompletedSummary()` directly after `createStaffSale(...)`. For staff with `>= 100` bills, the live `onSnapshot` update immediately changed remote state and fired a **second** `fetchStaffCompletedSalesSummary` aggregation read. For staff with `< 100` bills, direct aggregation after every sale was completely unnecessary because the live listener already holds all bills.
  2. Tracking only `headRemoteSaleId` missed backdated offline-to-Firestore syncs (where a synced offline bill lands below index `0` in `orderBy('saleDate', 'desc')`) and remote status changes (`completed` → `cancelled`).
  3. Concurrent `fetchStaffCompletedSalesSummary` calls lacked sequence-number cancellation, risking stale slower responses overwriting newer totals.
- **Implemented Fix (`src/pages/StaffPortalView.tsx`):**
  - Removed the redundant direct `refreshRemoteCompletedSummary()` call inside `handleSaveStaffSale`.
  - Kept the single initial `fetchStaffCompletedSalesSummary` fetch on `[shopId, user?.uid]` mount.
  - Replaced `headRemoteSaleId` with `remoteSalesFingerprint` (`!s.isOfflinePending` mapped to `${s.id}:${s.status}:${s.totalAmount}`), so:
    - Initial snapshot hydration triggers `0` duplicate requests.
    - Owner reconciliation updates (`syncedToLedger: true`) trigger `0` requests.
    - Below 100 bills (`staffSalesHasMore === false`), lifetime `ownStats.allCount` and `ownStats.allTotal` derive directly from complete live + local pending data (`0` post-sale aggregation queries, including live cancellations).
    - At 100+ bills (`staffSalesHasMore === true`), each remote change—including same-day online sales, backdated offline syncs, and status changes—triggers **exactly 1** aggregation refresh without temporary double-counting.
  - Added `summaryRequestSeqRef` + `isMountedRef` guards and preserved prior loaded totals if a background refresh returns `{ totalCount: null, totalAmount: null }`.
- **Regression Suite Added (`src/pages/StaffPortalView.test.tsx`, 6 tests):**
  - Initial load & snapshot hydration without duplicate aggregation.
  - Below 100 bills online checkout (`0` post-sale aggregation calls).
  - 100+ bills online checkout (`1` refresh total per remote change; `0` on `syncedToLedger` metadata change).
  - Offline queue + backdated offline-to-Firestore sync without double-counting.
  - Rapid consecutive sales & out-of-order async resolution guard.
  - Cancelled sale exclusion alongside pending + completed remote sums.

---

## 3. Read-Only Firebase Connection Verification

### 3.1 Configuration & Code Path Evidence
| Component | Source Checked | Project ID | Firestore Database ID | Matches Target? |
|---|---|---|---|---|
| **Backend Server Runtime** | Running `tsx server.ts` process env (`FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`) | `gen-lang-client-0942179409` | `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` | **YES** |
| **Backend REST Calls** | `server.ts` (`firestoreGetDoc`, `firestoreListCollection`, `firestoreQuerySaleItemsBySaleId`, `firestoreBatchGetDocs`) | `gen-lang-client-0942179409` | `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` | **YES** |
| **Frontend Runtime Env** | Running Vite env (`VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_DATABASE_ID`) | `gen-lang-client-0942179409` | `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` | **YES** |
| **Local Config Fallback** | `firebase-applet-config.json` + `src/lib/firebase.ts` (`initializeFirestore`) | `gen-lang-client-0942179409` | `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` | **YES** |
| **External / Deployed Live App** | Shared URL returned HTTP `404`; Dev URL behind `302` auth gate; external hosts inaccessible | **UNVERIFIED** | **UNVERIFIED** | **NOT VERIFIED** |

### 3.2 Access Limitations
- Direct Firestore queries were **not** executed (read-only constraint, no CLI auth in sandbox, and zero customer/shop data inspection).
- If Care Mart is additionally hosted on an external platform (Cloud Run, Firebase Hosting, Vercel, Netlify, etc.) with its own `VITE_FIREBASE_*` / `FIREBASE_*` overrides, those external deployment variables cannot be read from this workspace and remain **NOT VERIFIED**.

---

## 4. AI Studio Secrets & Service Account Key Deployment Check

Evaluated whether this exact Google AI Studio development environment supports storing and using a Google Cloud Service Account JSON private key (`caremart-index-deployer` on project `gen-lang-client-0942179409`) for Firebase CLI index deployment:

| # | Verification Question | Result | Technical Finding Observed in Environment |
|---|---|---|---|
| 1 | **Does this environment provide a secure Secrets manager?** | **YES** | AI Studio's **Secrets** panel stores server secrets and injects them into the running application server (`tsx server.ts`). |
| 2 | **Can it store the complete JSON credential without exposing it in source code, GitHub, frontend, browser, logs, or chat?** | **YES** | Any non-`VITE_` secret (such as `GOOGLE_SERVICE_ACCOUNT_JSON`) is excluded from Vite browser bundles, source code, GitHub, and chat (assuming code does not log `process.env`). |
| 3 | **Can the runtime securely write that Secret value to a protected JSON file?** | **NO** | AI Studio Secrets only injects environment variable strings into the app server process; it does not mount Secrets as protected files on disk (`/var/run/secrets` does not exist). Writing raw keys into workspace files creates exposure risk, and `/tmp` is ephemeral. |
| 4 | **Can `GOOGLE_APPLICATION_CREDENTIALS` point to that actual file?** | **NO** | Because Secrets are not mounted as files on disk and are not injected into the separate CLI shell, `GOOGLE_APPLICATION_CREDENTIALS` has no persistent protected file path to reference. |
| 5 | **Can Firebase CLI access this credential during index deployment?** | **NO** | The standalone CLI shell does not receive AI Studio Secrets (`firebase login:list` shows no accounts; `GOOGLE_APPLICATION_CREDENTIALS` and `FIREBASE_TOKEN` are unset in the CLI shell). |
| 6 | **Does the Secret persist securely across environment restarts?** | **YES / NO** | **YES** for Secrets stored in AI Studio's **Secrets** panel; **NO** for any temporary JSON file written inside container `/tmp`. |

---

## 5. Safest Non-Developer Ways to Create the 11 Group 1 Indexes

Because `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` contains **live shop data**, avoid storing deployer private keys in the AI Studio sandbox. Use **Option A** (safest, zero CLI) or **Option B** (Cloud Shell, zero key files).

### Option A (Safest & Easiest — Zero CLI, Zero Private Keys): Create Indexes Directly in Firebase Console
Creating indexes individually in Firebase Console **cannot delete any existing indexes** and requires no JSON keys or terminal commands:

1. Open [Firebase Console](https://console.firebase.google.com/) signed in with your owner Google account and select project **`gen-lang-client-0942179409`**.
2. In the left sidebar, click **Build → Firestore Database**.
3. At the top database selector, confirm **`ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`** is selected (not `(default)`).
4. Open the **Indexes** tab → **Composite** → click **Add Index** (Query scope: **Collection**) and add each missing index from the table below:

| # | Collection ID | Field 1 (Order) | Field 2 (Order) | Field 3 (Order) | Purpose in Care Mart |
|---|---|---|---|---|---|
| 1 | `products` | `ownerUid` (`Ascending`) | `supplierId` (`Ascending`) | — | Supplier delete protection (`limit(1)`) |
| 2 | `purchases` | `ownerUid` (`Ascending`) | `supplierId` (`Ascending`) | — | Supplier delete protection (`limit(1)`) |
| 3 | `saleItems` | `ownerUid` (`Ascending`) | `productId` (`Ascending`) | — | Product delete protection (`limit(1)`) |
| 4 | `purchaseItems` | `ownerUid` (`Ascending`) | `productId` (`Ascending`) | — | Product delete protection (`limit(1)`) |
| 5 | `auditLogs` | `ownerUid` (`Ascending`) | `createdAt` (`Descending`) | — | Bounded Activity Logs (`limit(100)`) + Load Older + Date filter |
| 6 | `backups` | `ownerUid` (`Ascending`) | `createdAt` (`Descending`) | — | Bounded Backups (`limit(50)`) + Load Older |
| 7 | `stockAdjustments` | `ownerUid` (`Ascending`) | `createdAt` (`Descending`) | — | Bounded Stock Adjustments (`limit(100)`) + Load Older + Exports |
| 8 | `websiteOrders` | `ownerUid` (`Ascending`) | `status` (`Ascending`) | `createdAt` (`Descending`) | Active Website Orders queue + Delivered/Cancelled pagination |
| 9 | `staffSales` | `ownerUid` (`Ascending`) | `syncedToLedger` (`Ascending`) | — | Owner unsynced staff sales reconciliation |
| 10 | `staffSales` | `staffAuthUid` (`Ascending`) | `saleDate` (`Descending`) | — | Staff Portal bounded bills (`limit(100)`) + Load Older |
| 11 | `staffSales` | `staffAuthUid` (`Ascending`) | `status` (`Ascending`) | — | Staff Portal completed bills `count()` & `sum()` aggregation |

5. Wait until every index displays green **`Enabled`** status before deploying or publishing Group 1 client query changes to live users.

### Option B (Zero Key Files, Command-Line): Google Cloud Shell
1. Open [Google Cloud Console](https://console.cloud.google.com/) on project **`gen-lang-client-0942179409`** and click **Activate Cloud Shell** (`>_`).
2. **Pre-check (Important):** Before deploying `firestore.indexes.json`, open Firebase Console → Firestore → Indexes on `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` and confirm there are **no extra custom indexes** missing from `firestore.indexes.json` (because `firebase deploy --only firestore:indexes` deletes remote composite indexes not listed in `firestore.indexes.json`).
3. Create a `firebase.json` in a temporary Cloud Shell working directory pointing specifically to the named database:
   ```json
   {
     "firestore": {
       "database": "ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe",
       "indexes": "firestore.indexes.json"
     }
   }
   ```
4. Place `firestore.indexes.json` alongside it and run:
   ```bash
   firebase deploy --only firestore:indexes --project gen-lang-client-0942179409
   ```
5. Confirm all 11 Group 1 indexes (25 total) show **`Enabled`** in Firebase Console.

---

## 6. Verification Evidence Matrix

### 6.1 Automated Checks Executed in Workspace (Mocked Firestore / jsdom)
| Check | Command | Outcome | Notes |
|---|---|---|---|
| **Full Vitest Suite** | `npx vitest run` | **PASS** (`37` files, `182` tests) | Includes `StaffPortalView.test.tsx` (6 tests), `group1Scalability.test.ts`, `upsellCooccurrenceService.test.ts`, `financialTransactions.test.ts`, and `firestoreRulesSecurity.test.ts` |
| **Firestore Rules Lint** | `npx eslint firestore.rules` | **PASS** (`exit code 0`) | Zero security-rule lint errors |
| **TypeScript Type Check** | `npm run lint` (`tsc --noEmit`) | **PASS** (`exit code 0`) | Zero compiler errors across client, shared, and server |
| **Production Build** | `npm run build` | **PASS** (`exit code 0`) | Builds `dist/` (Vite) and `dist-server/server.js` (esbuild) |

### 6.2 Live Environment Checks (Remaining Blockers)
| Check | Status | Requirement to Unblock |
|---|---|---|
| **11 Composite Indexes Deployed & `Enabled`** | **NOT DEPLOYED / UNVERIFIED** | Create via Firebase Console (Option A) or Cloud Shell (Option B) on `gen-lang-client-0942179409` / `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` |
| **External Deployed App Target Verification** | **NOT VERIFIED** | Inspect environment config on any external hosting provider if Care Mart is deployed outside AI Studio |
| **Live Group 1 Functional Smoke Checks (1–9)** | **NOT TESTED** | Verify after all 11 indexes are `Enabled`: Activity Logs pagination/date filter, Stock Adjustments pagination & Google Sheets export, Backups pagination, Website Orders tabs, Staff Portal >100 bills live summary & Load Older, delete protection, 10k-SKU `localStorage` behavior, and >2,000-sale co-occurrence sync |
