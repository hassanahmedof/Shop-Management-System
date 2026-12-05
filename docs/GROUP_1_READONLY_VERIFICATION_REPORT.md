# Care Mart — Group 1 Read-Only Verification Report

**Date:** 2026-12-05  
**Scope:** Read-only verification of Group 1 scalability code, query-to-index alignment, core business logic integrity, and build/publish status. No code, rules, indexes, settings, or production records were modified or deployed.

---

## Summary Table

| # | Verification Item | Status | Notes |
|---|---|---|---|
| **1** | **Correct Firebase Project & Named Database in App Code** | **PASS** | `src/lib/firebase.ts`, `server.ts`, `firebase-applet-config.json`, and the running `tsx server.ts` process all target project `gen-lang-client-0942179409` and database `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`. |
| **2** | **Group 1 Queries Match the 11 Composite Indexes (`firestore.indexes.json` vs. Console)** | **PASS (Code)** / **NOT VERIFIED (Live Console)** | All 11 Group 1 queries match `firestore.indexes.json` field-for-field and sort-for-sort in code. Live **`Enabled`** status in Firebase Console could not be independently queried from this unauthenticated sandbox. |
| **3** | **Missing Indexes or Query/Index Mismatches** | **PASS** | Full read-only scan of `src/` found `0` missing composite indexes and `0` field/order mismatches across all 25 indexes (`14` baseline + `11` Group 1) and single-field queries. |
| **4** | **Bounded Listeners, Pagination & "Load Older" Integration** | **PASS (Code)** / **NOT VERIFIED (Live UI)** | Bounded `ShopDataContext` listeners, `OfflineSyncContext`, lossless `Stock Adjustments` Sheets/XLSX/JSON exports, and `Load Older` UI pagination are cleanly wired in code; live runtime execution against production data was not run. |
| **5** | **Existing Sales, Purchases, Inventory, FIFO, Permissions & Reports Unchanged** | **PASS** | `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, and `stockMovements` remain full live subscriptions; FIFO batch math, `firestore.rules` permissions, and Dashboard/Reports formulas are unchanged. |
| **6** | **Included in Current Build & Published to Live App** | **FAIL (No Local Prod Build)** / **NOT VERIFIED (Live App)** | Dev server (`npm run dev`) is running the latest code inside AI Studio preview (`HTTP 200` on `/api/health`), but `dist/` and `dist-server/` production build folders do not exist on disk, the Shared App URL returned HTTP `404`, and no external live hosting deployment can be verified from this sandbox. |

---

## Item-by-Item Evidence

### 1. Firebase Project & Named Database (`PASS`)
- **`firebase-applet-config.json`:** Specifies `"projectId": "gen-lang-client-0942179409"` and `"firestoreDatabaseId": "ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe"`.
- **Running Server Runtime (`tsx server.ts`):** `FIREBASE_PROJECT_ID`, `VITE_FIREBASE_PROJECT_ID` = `gen-lang-client-0942179409`; `FIREBASE_DATABASE_ID`, `VITE_FIREBASE_DATABASE_ID` = `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`.
- **Frontend & Backend Clients:** `src/lib/firebase.ts` passes `firestoreDatabaseId` to `initializeFirestore(app, ..., firestoreDatabaseId)` / `getFirestore(app, firestoreDatabaseId)`, and `server.ts` routes REST calls through `/projects/${getFirebaseProjectId()}/databases/${FIRESTORE_DB_ID}/documents/...`.

### 2 & 3. Group 1 Queries vs. 11 Composite Indexes (`PASS` in Code; Live Console `NOT VERIFIED`)
Every Group 1 query in `src/contexts/ShopDataContext.tsx`, `src/services/historyPaginationService.ts`, `src/services/productService.ts`, and `src/services/supplierService.ts` matches `firestore.indexes.json`:
- `products`: `(ownerUid ASC, supplierId ASC)` — `deleteSupplier` `limit(1)` and supplier rename sync.
- `purchases`: `(ownerUid ASC, supplierId ASC)` — `deleteSupplier` `limit(1)`.
- `saleItems`: `(ownerUid ASC, productId ASC)` — `deleteProduct` `limit(1)`.
- `purchaseItems`: `(ownerUid ASC, productId ASC)` — `deleteProduct` `limit(1)`.
- `auditLogs`: `(ownerUid ASC, createdAt DESC)` — live `limit(100)`, `fetchAuditLogsPage`, and `fetchAuditLogsByDate`.
- `backups`: `(ownerUid ASC, createdAt DESC)` — live `limit(50)` and `fetchBackupsPage`.
- `stockAdjustments`: `(ownerUid ASC, createdAt DESC)` — live `limit(100)`, `fetchStockAdjustmentsPage`, and `fetchAllStockAdjustmentsForExport`.
- `websiteOrders`: `(ownerUid ASC, status ASC, createdAt DESC)` — active `status in [...]` listener, `fetchHistoricalWebsiteOrdersPage`, and `fetchHistoricalWebsiteOrderCounts` prefix filters.
- `staffSales` (Owner): `(ownerUid ASC, syncedToLedger ASC)` — `where('syncedToLedger', '==', false)`.
- `staffSales` (Staff History): `(staffAuthUid ASC, saleDate DESC)` — live `limit(100)` and `fetchStaffSalesPage`.
- `staffSales` (Staff Summary): `(staffAuthUid ASC, status ASC)` — `fetchStaffCompletedSalesSummary` (`count()` + `sum('totalAmount')`).

*Limitation:* Because the Firebase CLI in this sandbox is unauthenticated (`firebase login:list` has no account), live **`Enabled`** index status in Firebase Console could not be directly queried from here.

### 4. Bounded Listeners, Pagination & Load Older (`PASS` in Code; Live UI `NOT VERIFIED`)
- `ShopDataContext.tsx` bounds `auditLogs` (`100`), `backups` (`50`), `stockAdjustments` (`100`), `websiteOrders` (active statuses only), Owner `staffSales` (`syncedToLedger == false`), Staff `staffSales` (`100`), and `inventoryBatches` (`status == 'active'`).
- `Load Older` pagination and server count/summary helpers are wired across `ActivityLogsPage.tsx`, `StockAdjustmentsPage.tsx`, `InventoryPage.tsx`, `SettingsPage.tsx`, `WebsiteOrdersPage.tsx`, and `StaffPortalView.tsx` (including the redundant summary-refresh removal and race-condition guard).
- `GoogleSheetsSyncContext.tsx` and `SettingsPage.tsx` hydrate full `stockAdjustments` via `fetchAllStockAdjustmentsForExport` whenever `stockAdjustmentsHasMore` is true.

### 5. Core Business Logic & Permissions Unchanged (`PASS`)
- `ShopDataContext.tsx` keeps full real-time listeners on `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, and `stockMovements`.
- FIFO batch logic (`inventoryBatches`), financial calculations (Dashboard/Reports/P&L), and `firestore.rules` permissions were not altered.

### 6. Current Build & Live Publish Status (`FAIL` for Local Prod Build / `NOT VERIFIED` for Live App)
- **AI Studio Dev Preview:** Currently running `npm run dev` (`tsx server.ts`, `NODE_ENV=development`), which serves the latest source code inside the AI Studio preview (`LOCAL_HEALTH=200`, `DEV_URL_HEALTH=302`).
- **Compiled Production Build (`dist/`, `dist-server/`):** Absent from the workspace disk right now.
- **Published Live App:** The Shared App URL returned HTTP `404` on `/api/health`, and any external deployment outside AI Studio cannot be inspected from this sandbox (`NOT VERIFIED`).

---

## Remaining Steps (In Simple Language)

1. **Double-Check the 11 Indexes in Firebase Console (2 minutes):**
   - Open Firebase Console → Project **`gen-lang-client-0942179409`** → **Firestore Database** → select **`ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`** → **Indexes** → **Composite**, and verify all 11 new indexes show a green **`Enabled`** badge.
2. **Build & Publish the Updated App:**
   - Because `dist/` and `dist-server/` are not currently built on disk and the live app has not been published yet, push your latest code to GitHub, run `npm run build` during deployment, and publish via AI Studio (**Share / Publish**) or your production hosting platform.
3. **Quick Read-Only Check After Publishing (Real Shop Safety):**
   - Open your published live app, log in as Owner, and open **Activity Logs**, **Inventory**, **Stock Adjustments**, **Website Orders** (`Delivered` tab), and **Settings → Backups** to verify they load quickly with **zero** `"The query requires an index"` console errors.
   - Check the **Staff Portal** dashboard to verify total bill counts and amounts display accurately.
