# Care Mart — Group 1 Live Verification & Safe Rollout Report

**Date:** 2026-12-04  
**Reference Implementation Report:** [`docs/GROUP_1_SCALABILITY_IMPLEMENTATION_REPORT.md`](./GROUP_1_SCALABILITY_IMPLEMENTATION_REPORT.md)  
**Scope:** Group 1 Safe, Mechanical Optimizations Only (Group 2 remains untouched and unstarted)

---

## 1. Environment, Firebase Project & Access Check

### 1.1 Workspace & CLI Inspection Findings
- **Git History:** Not initialized in workspace (`.git` directory absent); inspected live repository state alongside `docs/GROUP_1_SCALABILITY_IMPLEMENTATION_REPORT.md`.
- **Firebase Configuration Provisioned for Staging/Sandbox:**
  - Initially, `firebase-applet-config.json`, `.firebaserc`, and `firebase.json` were absent from the repository root, and `VITE_FIREBASE_*` / `FIREBASE_*` environment variables were unset.
  - Following user approval (`asia-southeast1`), Firebase was initialized via the AI Studio provisioning workflow targeting:
    - **Firebase Project ID:** `gen-lang-client-0942179409`
    - **Firestore Database ID:** `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`
    - **Region:** `asia-southeast1`
    - **Config Artifact Written:** `firebase-applet-config.json` *(all secrets/tokens omitted from reports)*.
    - **Applet Isolation Check:** The database ID `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` embeds this workspace's AI Studio applet ID (`36596f53-ce10-4ba0-aae2-9d7f9051d6fe`), indicating it was provisioned specifically for this sandbox applet. However, because live GCP/Firebase access is unavailable, we **cannot independently verify** from Firestore whether `gen-lang-client-0942179409` / `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` contains any shared or non-staging shop data.
- **Firebase CLI & Runtime Access Check:**
  - `firebase --version`: `15.37.0` (`gcloud` CLI: not installed; `/root/.config/gcloud` and `/var/run/secrets`: absent)
  - `firebase login:list`: `No authorized accounts, run "firebase login"` (`~/.config/configstore/firebase-tools.json` exists with no active OAuth account)
  - `firebase projects:list`: Failed (`Failed to list Firebase projects` — unauthenticated CLI)
  - `firebase.json` & `.firebaserc`: **Absent** from repository root (left uncreated without explicit approval)
  - `firestore.indexes.json`: **Present** at repository root (`25` composite index definitions total: `14` baseline + `11` Group 1)
  - `GOOGLE_APPLICATION_CREDENTIALS`, `FIREBASE_TOKEN`, `CLOUDSDK_CORE_PROJECT`, `GCLOUD_PROJECT`, `GOOGLE_CLOUD_PROJECT`, `GCP_PROJECT`, `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`, `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_DATABASE_ID`, `OWNER_EMAIL`, `OWNER_GATE_SECRET`, `SESSION_SECRET`, `SERVICE_ACCOUNT_ENCRYPTION_KEY`: All **`UNSET`** in container environment
  - Local Emulator Suite / `java`: Not installed (`~/.cache/firebase/emulators` absent, `which java` empty)

> **Rollout Gate Decision (Stopped at Step 1):** Because the Firebase CLI is unauthenticated, `firebase.json` and `.firebaserc` are absent, and no live Firestore admin/CLI credentials or staging isolation confirmation are available in this sandbox, **Step 2 (staging index deployment) and Step 3 (live staging verification) were NOT executed**, and production deployment remains strictly blocked.

---

## 2. Composite Index Verification (`firestore.indexes.json`)

All **11 Group 1 composite indexes** in `firestore.indexes.json` were cross-checked line-by-line against every Group 1 query in `src/contexts/ShopDataContext.tsx`, `src/services/historyPaginationService.ts`, `src/services/productService.ts`, and `src/services/supplierService.ts`.

### 2.1 Code-to-Index Match & Live Deployment Status

| # | Collection | Index Fields | Application Query Match Verified in Code | Live Firestore Status (`gen-lang-client-0942179409` / Prod) |
|---|---|---|---|---|
| 1 | `products` | `(ownerUid ASC, supplierId ASC)` | `deleteSupplier` `limit(1)` query (`src/services/supplierService.ts`) | **UNVERIFIED (Access Unavailable)** |
| 2 | `purchases` | `(ownerUid ASC, supplierId ASC)` | `deleteSupplier` `limit(1)` query (`src/services/supplierService.ts`) | **UNVERIFIED (Access Unavailable)** |
| 3 | `saleItems` | `(ownerUid ASC, productId ASC)` | `deleteProduct` `limit(1)` query (`src/services/productService.ts`) | **UNVERIFIED (Access Unavailable)** |
| 4 | `purchaseItems` | `(ownerUid ASC, productId ASC)` | `deleteProduct` `limit(1)` query (`src/services/productService.ts`) | **UNVERIFIED (Access Unavailable)** |
| 5 | `auditLogs` | `(ownerUid ASC, createdAt DESC)` | Bounded live listener (`limit(100)`), `fetchAuditLogsPage`, `fetchAuditLogsByDate` | **UNVERIFIED (Access Unavailable)** |
| 6 | `backups` | `(ownerUid ASC, createdAt DESC)` | Bounded live listener (`limit(50)`), `fetchBackupsPage` | **UNVERIFIED (Access Unavailable)** |
| 7 | `stockAdjustments` | `(ownerUid ASC, createdAt DESC)` | Bounded live listener (`limit(100)`), `fetchStockAdjustmentsPage`, `fetchAllStockAdjustmentsForExport` | **UNVERIFIED (Access Unavailable)** |
| 8 | `websiteOrders` | `(ownerUid ASC, status ASC, createdAt DESC)` | Active queue listener (`status in [...]`, `orderBy('createdAt', 'desc')`), `fetchHistoricalWebsiteOrdersPage`, `fetchHistoricalWebsiteOrderCounts` | **UNVERIFIED (Access Unavailable)** |
| 9 | `staffSales` | `(ownerUid ASC, syncedToLedger ASC)` | Owner reconciliation listener (`where('syncedToLedger', '==', false)`) | **UNVERIFIED (Access Unavailable)** |
| 10 | `staffSales` | `(staffAuthUid ASC, saleDate DESC)` | Staff bounded live listener (`limit(100)`), `fetchStaffSalesPage` | **UNVERIFIED (Access Unavailable)** |
| 11 | `staffSales` | `(staffAuthUid ASC, status ASC)` | `fetchStaffCompletedSalesSummary` (`count()` + `sum('totalAmount')`) | **UNVERIFIED (Access Unavailable)** |

*Note on `firestore.rules`:* Verified via `npx eslint firestore.rules` (0 errors) that all Group 1 `allow list` / aggregation queries (`ownerUid == shopId` or `staffAuthUid == request.auth.uid`) comply with existing security rules without weakening any rule.

---

## 3. Staging Verification Matrix (Live Firebase Staging vs. Automated Coverage)

> **Important:** Automated Vitest suites use mocked Firestore/jsdom `localStorage` and **do NOT count as live staging verification**. Every live staging test below is explicitly marked **`NOT TESTED`** because authenticated Firebase/server access and a live staging browser session were unavailable in this environment.

| # | Verification Scenario | Live Staging Status | Production Status | Automated (Mocked) Coverage | What Still Needs Live Staging Verification |
|---|---|---|---|---|---|
| 1 | **Activity Logs** (`limit(100)` + Load Older + date filter, zero dupes/missing) | **NOT TESTED** | **NOT TESTED** | `mergeByIdKeepingPrimary` & `getKarachiDayTimestampRange` unit tests pass | Seed `>120` `auditLogs` in staging; verify initial 100, PKT date filter hit outside 100, and cursor pagination without duplicates/gaps |
| 2 | **Stock Adjustments** (`limit(100)` + Load Older + lossless export) | **NOT TESTED** | **NOT TESTED** | `mergeByIdKeepingPrimary` + `150`-row lossless merge unit test passes | Seed `>120` `stockAdjustments`; verify initial 100, Inventory Damaged tab pagination, and JSON backup completeness |
| 3 | **Backups** (`limit(50)` + Load Older + server total count) | **NOT TESTED** | **NOT TESTED** | `BACKUPS_LIVE_LIMIT === 50` & merge helper verified | Seed `>60` `backups` snapshots; verify initial 50, total KPI badge (`getCountFromServer`), and `"Load Older Backups"` |
| 4 | **Website Orders** (Active live queue + Delivered/Cancelled historical pagination) | **NOT TESTED** | **NOT TESTED** | `ACTIVE_WEBSITE_ORDER_STATUSES` & `HISTORICAL_WEBSITE_ORDER_STATUSES` verified | Verify active queue updates live and `Delivered` / `Cancelled/Rejected` load via `50`-row pages + server counts |
| 5 | **Staff Sales** (Owner unsynced-only reconciliation + Staff Load Older + live `allTotal`/`allCount`) | **NOT TESTED** | **NOT TESTED** | `STAFF_SALES_LIVE_LIMIT === 100`, offline queue, and `StaffPortalView.test.tsx` (6 tests: initial load, `<100`, `>=100`, backdated offline sync, out-of-order race, cancelled filtering) pass | Seed `>105` staff bills; verify owner loads only `syncedToLedger == false`, staff paginates older bills, and new sale #106 updates `allCount`/`allTotal` live |
| 6 | **Delete Protection** (Historical `saleItems`/`purchaseItems`/`products`/`purchases` blocks delete) | **NOT TESTED** | **NOT TESTED** | Mocked `deleteProduct` & `deleteSupplier` tests pass even with `{ hasHistoricalTransactions: false }` / `{ hasLinkedRecords: false }` | Attempt delete in staging UI on product/supplier linked only to historical records; confirm `limit(1)` query blocks deletion |
| 7 | **Offline Storage** (Compact owner cache, 1.5 MB staff cap, `QuotaExceededError` sale queue recovery) | **NOT TESTED** | **NOT TESTED** | `10,000`-product jsdom `localStorage` test passes (`<500B` owner meta, 1.5 MB cap, queue eviction retry, low-stock pruning) | Verify in real browser DevTools with 10k SKUs / simulated storage cap during offline checkout & reconnect sync |
| 8 | **Upsell Co-occurrence** (`>2,000` sales: zero auto `/rebuild` loops on boot + new sale ingestion) | **NOT TESTED** | **NOT TESTED** | `2,150`-sale `upsellCooccurrenceService.test.ts` regression passes | Seed `>2,050` completed sales in staging + running Express server; verify 0 `/rebuild` calls on reload and 2,051st sale ingests cleanly |
| 9 | **Google Sheets** (`Stock Adjustments` sync exports `>100` rows without duplicates) | **NOT TESTED** | **NOT TESTED** | `150`-row `mergeByIdKeepingPrimary` + `mapStockAdjustmentsRows` unit test passes | Connect staging Google Sheet + `>100` adjustments; run manual/auto sync and inspect target sheet row count & IDs |

### Existing Core Functionality Regression Status
- **Automated Regression Verification (`PASS` in mocked unit suite):** Existing Vitest suites covering FIFO batch costing, sales/purchase create/edit/cancel, supplier editing, inventory batch loading, startup TTL optimization, Firestore rules security specs, Google Sheets sync queue, AuthContext listener stability, and `StaffPortalView` summary refresh guards all passed (`37` files, `182` tests).
- **Live Staging Core Regression Verification (`NOT TESTED`):** Browser console/network logs and live Express server logs could not be inspected against a running staging Firebase + Express instance due to missing CLI/server credentials.

---

## 4. Bugs Found & Fixes Applied During Verification Audit

1. **Stale Staff Lifetime KPIs & Redundant Summary Refreshes (`src/pages/StaffPortalView.tsx`):**
   - **Initial Issue Found:** When a staff user already had `>= 100` bills (`staffSalesHasMore === true`), `remoteCompletedSummary` (`fetchStaffCompletedSalesSummary`) only fetched on `[shopId, user?.uid]` mount, leaving `ownStats.allCount`/`allTotal` stale after new bills until refresh.
   - **Follow-up Fix Applied:**
     - Removed the redundant direct `refreshRemoteCompletedSummary()` call inside `handleSaveStaffSale` (`createStaffSale(...)`), preventing extra aggregation queries below 100 bills and preventing double aggregation requests when `>= 100` bills exist.
     - Replaced `headRemoteSaleId` tracking with `remoteSalesFingerprint` (keyed by remote `id:status:totalAmount`, ignoring `syncedToLedger` metadata changes) so initial snapshot hydration triggers `0` duplicate requests, `< 100`-bill accounts stay exact from live listener + local pending sales with `0` post-sale aggregation calls, and `>= 100`-bill accounts trigger exactly `1` refresh per remote change (including backdated offline-to-Firestore syncs and status changes).
     - Added monotonic `summaryRequestSeqRef` + unmount protection so slower out-of-order `fetchStaffCompletedSalesSummary` responses never overwrite newer results.
2. **Additional Automated Coverage (`src/services/group1Scalability.test.ts`, `src/pages/StaffPortalView.test.tsx`):**
   - Added a regression test verifying lossless merging of a `100`-row live `stockAdjustments` window with a `150`-row historical export and `mapStockAdjustmentsRows` output (`150` unique rows, zero duplicates).
   - Added `src/pages/StaffPortalView.test.tsx` (`6` tests) verifying initial load, `<100` bills, `>=100` bills, backdated offline-to-Firestore sync, rapid consecutive / out-of-order responses, and cancelled-sale exclusion.

---

## 5. Verification Summary by Environment

### 5.1 Automated Tests, Lint & Build (Executed After Final Edit)

| Check | Command | Outcome | Notes |
|---|---|---|---|
| **Full Unit & Regression Test Suite** | `npx vitest run` | **PASS** (`37` test files, `182` tests) | Mocked Firestore / jsdom `localStorage`; verifies logic invariants & edge cases |
| **Firestore Security Rules Lint** | `npx eslint firestore.rules` | **PASS** (`exit code 0`) | Zero errors/warnings from `@firebase/eslint-plugin-security-rules` |
| **TypeScript Type Check** | `npm run lint` (`tsc --noEmit`) | **PASS** (`exit code 0`) | Zero type errors across client, shared, and server bundles |
| **Production Build** | `npm run build` | **PASS** (`exit code 0`) | Clean Vite client (`dist/`) + esbuild server (`dist-server/server.js`) |

### 5.2 Staging Verification
- **Status:** **NOT TESTED** (blocked by missing Firebase CLI authentication, missing `firebase.json` / `.firebaserc` targeting staging database `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`, and unset server secrets).

### 5.3 Production Verification
- **Status:** **NOT TESTED / DO NOT DEPLOY** (strictly gated on staging index deployment reaching `Enabled`, completion of staging checks 1–9, production index deployment reaching `Enabled`, and explicit owner approval).

---

## 6. Remaining Risks & Required Access / Steps to Proceed

1. **Required Access & Configuration to Deploy & Verify Indexes on Staging (`gen-lang-client-0942179409`):**
   - Provide Firebase CLI authorization **securely outside chat** via either:
     - Setting `GOOGLE_APPLICATION_CREDENTIALS` in the runtime environment / Secrets manager pointing to a staging-scoped Service Account JSON file with Cloud Datastore Index Admin (`roles/datastore.indexAdmin`) and Firebase Viewer (`roles/firebase.viewer`) permissions on `gen-lang-client-0942179409` (or running `firebase login` in an interactive local/CI shell outside chat).
   - Confirm from Firebase Console (`gen-lang-client-0942179409` → Firestore → `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`) that this database is an isolated staging database (or specify the exact staging Project ID + Database ID to target).
   - Grant explicit approval to create `firebase.json` targeting that exact staging database (`"firestore": { "database": "ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe", "rules": "firestore.rules", "indexes": "firestore.indexes.json" }`) and `.firebaserc`, followed by explicit approval to deploy **only** the 11 Group 1 composite indexes (`firebase deploy --only firestore:indexes --project gen-lang-client-0942179409`) and verify all 11 reach **`Enabled`** status.
2. **Required Runtime Configuration for Live Staging Testing:**
   - Configure staging server environment secrets (`OWNER_EMAIL`, `OWNER_GATE_SECRET`, `SESSION_SECRET`, `SERVICE_ACCOUNT_ENCRYPTION_KEY`, and optional `GOOGLE_SERVICE_ACCOUNT_JSON` / staging `GOOGLE_SPREADSHEET_ID`) before running `npm start` or `npm run dev`.
   - Execute Staging Verification Tests 1–9 against staging test data only, confirm zero `FAILED_PRECONDITION` or `permission-denied` errors in browser/server logs, and update this report with observed results.
3. **Production Safety Gate:**
   - Never deploy updated Group 1 application code to production until all 11 indexes in `firestore.indexes.json` are confirmed **`Enabled`** on the target production Firebase project and explicit release approval is granted.
