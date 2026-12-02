# CareMart Shop Manager — Firebase Usage & Cost Optimization Audit

**Audit Scope & Status:** Initial audit lines 1–366 documented the read-only baseline codebase; **Section 11** documents the verified implementation of **P0-1 through P0-5** and **P1-1 (Upsell Feedback Batching)** plus the **Historical `sales` / `saleItems` Pagination Safety Assessment** (completed with **zero** changes to `firestore.rules`, `firestore.indexes.json`, or Firestore document schemas).  
**Firebase Project Target:** CareMart on **Firebase Blaze (Pay-as-you-go)** vs. free daily quotas (**50,000 document reads/day**, **20,000 document writes/day**, **20,000 document deletes/day**, 1 GiB stored data, 10 GiB/month egress).

---

## Executive Summary

CareMart already incorporates several thoughtful cost optimizations—most notably Firestore IndexedDB persistence (`persistentLocalCache`), fast-path minimal FIFO batch prefix locking on owner sales (`createSale`), incremental diff-based `staffCatalog` / `storefrontCatalog` syncing, zero-lookup `allow list` security rules for staff queries (`staffCatalog`, `staffSales`), and in-memory backend caching for `upsellCache/cooccurrence_v2` (`appState/ownerSetup` cached in `server.ts`).

However, several **high-frequency read/write multipliers and avoidable startup/per-action operations** push a single-shop deployment close to—or over—the **50,000 reads/day** free tier as transaction history grows, multiple staff/admin devices stay open, or pages are refreshed frequently:

1. **Critical Bug — Co-occurrence Cache Writes on Every Owner Page Load (`src/services/upsellCooccurrenceService.ts:212, 564, 1065–1066`):** `lastFirestoreRevisionSaved` resets to `-1` in RAM on every refresh, forcing `runTransaction` (1 read + 1 write + Security Rule lookups) on `upsellCache/cooccurrence_v2` every time the owner refreshes or reloads the app—even when 0 sales occurred.
2. **Critical Scan Bug — Full `inventoryBatches` Collection Scan on Stock Reductions (`src/services/shopService.ts:5106`):** `createStockAdjustment()` queries the entire `inventoryBatches` collection (`where('ownerUid', '==', uid)`) and filters `productId` / `status === 'active'` in JavaScript instead of querying with the composite index (`productId`, `status`).
3. **25+ Permanent Unbounded `onSnapshot` Listeners on Owner Boot (`src/contexts/ShopDataContext.tsx:670–785`, `src/contexts/GoogleSheetsSyncContext.tsx:409, 434`):** Every owner cold boot or cache-miss/reconnect downloads **100% of all-time history** (`sales`, `saleItems`, `purchases`, `purchaseItems`, `inventoryBatches`, `stockMovements`, `stockAdjustments`, `auditLogs`, `productTemplates` [668 docs], `brands` [282 docs], etc.).
4. **High Security Rules Lookup Amplification (`firestore.rules:41–118, 1323–1926`):** Almost every client `get`, `create`, `update`, `delete` inside `shops/{shopId}/*` invokes `isOwner(shopId)` + `shopExists(shopId)`, triggering **3 to 5 additional Security Rule document lookups (`exists`/`get`)** per request.
5. **Avoidable Startup Reads & Module-Load Server Probe (`src/lib/firebase.ts:186`, `shopService.ts:212`, `staffService.ts:665`, `websiteOrderService.ts:364`):** Module boot fires `getDocFromServer('test/connection')` (always hits network and fails `permission-denied`), `ensureShopInitialized` runs 5 sequential `getDoc` calls every refresh, `syncStorefrontMeta` runs 1 `getDoc`, and `ensureUsernameStaffLookupIndexes` runs `S` `getDoc` calls on every owner mount.
6. **Express API Auth & Upsell Feedback Amplification (`server.ts:588–790, 1658–1825, 2293–2365`):** Every `shown` upsell impression fires `POST /api/upsell/feedback`, executing **2–5 uncached Firestore REST reads** on the server. Staff Discord sale notifications and upsell routes also re-read `staffAuthMap/{uid}` twice (`server.ts:614, 1670, 1799`).
7. **Secondary Catalog & Sheets Sync Write Amplification (`ShopDataContext.tsx:998–1203`, `GoogleSheetsSyncContext.tsx:643, 801`):** Every owner sale/purchase/adjustment triggers extra writes to `staffCatalog`, `storefrontCatalog` (even with no public storefront UI active), `upsellCache/cooccurrence_v2`, and 2 extra reads + 2 writes on `integrations/googleSheets`.

---

## Epistemic Status & Methodology

> **Important Note on Verification Boundaries**
> - **Verified Results:** Every file path, line number, listener count, transaction structure, query predicate, REST call, and security rule expression reported below was directly verified by inspecting the CareMart repository source files.
> - **Code-Based Estimates:** Per-workflow read/write totals and daily quota projections are exact algebraic formulas derived from the verified code paths, combined with illustrative shop traffic scenarios (small/medium/busy).
> - **Untested Assumptions:** `java` is not installed in the audit environment, so **no live Firebase Firestore Emulator run was executed**. Consequently:
>   - Exact Firestore Security Rules request-level caching edge cases (e.g., whether a multi-statement `runTransaction` or `writeBatch` deduplicates `isOwner()` rule reads across all documents in the batch vs. per rule path) rely on documented Firestore Rules billing behavior (up to 10 `get`/`exists` cached per document evaluation, 20 per batched request).
>   - `persistentLocalCache` IndexedDB hit rates on warm reloads depend on browser storage retention, offline duration (`>30 minutes` offline causes listen stream resume tokens to degrade in some cases), and multi-device usage.
>   - Server memory cache hit rates (`cachedPrimaryOwnerUid`, `cooccurrence` / `feedback` file caches) depend on Cloud Run / Node instance lifetime and cold-start frequency.

---

## 1. Complete Inventory of Firestore Operations & Server REST Calls

### 1.1 Client-Side `onSnapshot` Listeners

| Listener Scope | File & Lines | Query / Document Target | Bounded / Filtered? |
|---|---|---|---|
| **Module-Level Startup** | `src/lib/firebase.ts:186` | `getDocFromServer(doc(db, 'test', 'connection'))` *(not `onSnapshot`, runs once per JS module load)* | Bypasses local cache |
| **Auth — Staff Status** | `src/contexts/AuthContext.tsx:478` | `shops/{shopId}/staff/{staffId}` (doc) | Single doc |
| **Auth — Added Admin Status** | `src/contexts/AuthContext.tsx:525` | `adminAuthMap/{uid}` (doc) | Single doc *(inline fn in deps line 547 causes teardown on AuthContext re-render)* |
| **Staff — Sanitized Catalog** | `src/contexts/ShopDataContext.tsx:509` | `shops/{shopId}/staffCatalog` where `ownerUid == shopId` AND `allowedStaffUids array-contains uid` | No `limit()` (all active+inactive products) |
| **Staff — Own Sales** | `src/contexts/ShopDataContext.tsx:550` | `shops/{shopId}/staffSales` where `ownerUid == shopId` AND `staffAuthUid == uid` | **Unbounded all-time history** |
| **Staff — Website Orders** | `src/contexts/ShopDataContext.tsx:591` *(only if `canAddSales`)* | `shops/{shopId}/websiteOrders` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Settings** | `src/contexts/ShopDataContext.tsx:726` | `shops/{shopId}/settings/general` (doc) | Single doc |
| **Owner — Categories** | `src/contexts/ShopDataContext.tsx:687, 738` | `shops/{shopId}/categories` where `ownerUid == shopId` | No `limit()` (~19+ docs) |
| **Owner — Brands** | `src/contexts/ShopDataContext.tsx:687, 742` | `shops/{shopId}/brands` where `ownerUid == shopId` | No `limit()` (~282+ docs) |
| **Owner — Suppliers** | `src/contexts/ShopDataContext.tsx:687, 746` | `shops/{shopId}/suppliers` where `ownerUid == shopId` | No `limit()` |
| **Owner — Products** | `src/contexts/ShopDataContext.tsx:687, 750` | `shops/{shopId}/products` where `ownerUid == shopId` | No `limit()` (entire catalog) |
| **Owner — Product Templates** | `src/contexts/ShopDataContext.tsx:687, 754` | `shops/{shopId}/productTemplates` where `ownerUid == shopId` | **Unbounded (~668 docs)** |
| **Owner — Sales** | `src/contexts/ShopDataContext.tsx:687, 758` | `shops/{shopId}/sales` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Sale Items** | `src/contexts/ShopDataContext.tsx:687, 759` | `shops/{shopId}/saleItems` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Purchases** | `src/contexts/ShopDataContext.tsx:687, 760` | `shops/{shopId}/purchases` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Purchase Items** | `src/contexts/ShopDataContext.tsx:687, 761` | `shops/{shopId}/purchaseItems` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Expense Categories** | `src/contexts/ShopDataContext.tsx:687, 762` | `shops/{shopId}/expenseCategories` where `ownerUid == shopId` | No `limit()` (~10+ docs) |
| **Owner — Expenses** | `src/contexts/ShopDataContext.tsx:687, 763` | `shops/{shopId}/expenses` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Stock Movements** | `src/contexts/ShopDataContext.tsx:687, 764` | `shops/{shopId}/stockMovements` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Stock Adjustments** | `src/contexts/ShopDataContext.tsx:687, 765` | `shops/{shopId}/stockAdjustments` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Inventory Batches** | `src/contexts/ShopDataContext.tsx:687, 766` | `shops/{shopId}/inventoryBatches` where `ownerUid == shopId` | **Unbounded all-time (incl. exhausted & cancelled)** |
| **Owner — Audit Logs** | `src/contexts/ShopDataContext.tsx:687, 767` | `shops/{shopId}/auditLogs` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Backups** | `src/contexts/ShopDataContext.tsx:687, 768` | `shops/{shopId}/backups` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Staff Members** | `src/contexts/ShopDataContext.tsx:687, 769` | `shops/{shopId}/staff` where `ownerUid == shopId` | Small doc set |
| **Owner — Admin Members** | `src/contexts/ShopDataContext.tsx:687, 770` | `shops/{shopId}/adminMembers` where `ownerUid == shopId` | Small doc set |
| **Owner — Staff Catalog** | `src/contexts/ShopDataContext.tsx:687, 771` | `shops/{shopId}/staffCatalog` where `ownerUid == shopId` | Mirror of `products` |
| **Owner — Staff Sales** | `src/contexts/ShopDataContext.tsx:687, 772` | `shops/{shopId}/staffSales` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner — Storefront Catalog** | `src/contexts/ShopDataContext.tsx:687, 773` | `shops/{shopId}/storefrontCatalog` where `ownerUid == shopId` | Mirror of `products` |
| **Owner — Website Orders** | `src/contexts/ShopDataContext.tsx:687, 774` | `shops/{shopId}/websiteOrders` where `ownerUid == shopId` | **Unbounded all-time history** |
| **Owner/Staff — Pending Website Order Items** | `src/contexts/ShopDataContext.tsx:867` | `shops/{shopId}/websiteOrders/{orderId}/items` (1 listener per order with `status === 'Pending Confirmation'`) | Scoped per pending order |
| **Owner — Sheets Integration** | `src/contexts/GoogleSheetsSyncContext.tsx:409` | `shops/{shopId}/integrations/googleSheets` (doc) | Single doc |
| **Owner — Sheets Sync Queue** | `src/contexts/GoogleSheetsSyncContext.tsx:434` | `shops/{shopId}/sheetsSyncQueue` where `ownerUid == shopId` | Active/failed jobs only |

**Total Simultaneous Permanent Listeners:**
- **Owner / Added Admin:** `23` (ShopDataContext) + `2` (GoogleSheetsSyncContext) + `K` (pending website orders) + `1` (`adminAuthMap` if Added Admin) = **25 to 26+ active listeners**.
- **Sales Staff:** `1` (`AuthContext` staff doc) + `2 to 3` (`staffCatalog`, `staffSales`, and `websiteOrders` if `canAddSales`) + `K` pending website order `/items` = **3 to 4+ listeners**.

---

### 1.2 Client-Side One-Off Reads, Writes, Batches, and Transactions

| File | Function & Lines | Firestore Reads (`getDoc`/`getDocs`) | Firestore Writes / Batches / Transactions |
|---|---|---|---|
| `src/lib/firebase.ts` | `testConnection` (`174–186`) | 1 `getDocFromServer('test/connection')` on module import | 0 |
| `src/contexts/AuthContext.tsx` | `initializeForUser` staff branch (`280, 295`) | 2 `getDoc` (`staffAuthMap/{uid}`, `shops/{shopId}/staff/{staffId}`) | 0 (calls `recordStaffLoginAudit` via `sessionStorage` gate) |
| `src/services/shopService.ts` | `ensureShopInitialized` (`212–415`) | 5 `getDoc` on every mount/login (`appState/ownerSetup`, `admins/{uid}`, `users/{uid}`, `shops/{uid}`, `settings/general`) | First setup only: `runTransaction` (2r, 2w) + `setDoc`/`writeBatch` (3w) |
| `src/services/shopService.ts` | `ensureDefaultCategories` (`453–680`) | 0 if passed arrays from context; else `getDocs` (`categories`, `products`) | 0 when already canonical; else `writeBatch` |
| `src/services/shopService.ts` | `runDefaultBrandsSync` (`886–1050`) | 0 if passed non-empty arrays (`existingBrands`, `existingCategories`); else `getDocs` (`brands`, `categories`) | 0 when up-to-date; else `writeBatch` (<=400/chunk) |
| `src/services/shopService.ts` | `runDefaultProductTemplatesSync` (`2034–2238`) | 0 if passed non-empty arrays; else `getDocs` (`productTemplates`, `categories`, `brands`) | 0 when up-to-date; else `writeBatch` (<=400/chunk) |
| `src/services/shopService.ts` | `runLiveCatalogAuditAndSync` (`2293–2410`) | **4 full `getDocs`** (`categories`, `brands`, `productTemplates` ~668, `products`) + optional 5th `getDocs(productTemplates)` | Optional backfill `writeBatch` |
| `src/services/shopService.ts` | `createCategory`/`updateCategory` (`750–830`) | 1 `getDocs(categories)` duplicate check | 1 `setDoc` / `updateDoc` + 1 `auditLogs` `setDoc` (inside `writeBatch`) |
| `src/services/shopService.ts` | `createBrand`/`updateBrand` (`1100–1250`) | 1 `getDocs(brands)` duplicate check | `writeBatch` (2 writes) |
| `src/services/shopService.ts` | `createSupplier`/`updateSupplier` (`1300–1430`) | 1 `getDocs(suppliers)` duplicate check | `writeBatch` (2 writes) |
| `src/services/shopService.ts` | `deleteSupplier` (`1433–1500`) | 1 `getDoc(supplier)`; if `hasLinkedRecords === undefined`: **full `getDocs(products)` + `getDocs(purchases)`** | `writeBatch` (2 writes: delete + audit) |
| `src/services/shopService.ts` | `createProduct`/`updateProduct` (`1520–1760`) | `writeBatch` or `setDoc` (note `createProduct` creates product + optional `initial_stock` `inventoryBatches` + `stockMovements` + `auditLogs`) | `writeBatch` (2–4 writes) |
| `src/services/shopService.ts` | `deleteProduct` (`1768–1860`) | 3 `getDoc` (`product`, `staffCatalog`, `storefrontCatalog`) + 2 `limit(1)` queries + fallback full `getDocs(saleItems)` & `getDocs(purchaseItems)` if `hasHistoricalTransactions === undefined` | `writeBatch` (2–4 deletes + 1 audit write) |
| `src/services/shopService.ts` | `createProductTemplate`/`updateProductTemplate` (`2464–2560`) | **1 full `getDocs(productTemplates)` (~668 docs!)** | `writeBatch` (2 writes) |
| `src/services/shopService.ts` | `deleteProductTemplate` (`2565–2595`) | 1 `getDoc` | `writeBatch` (2 writes) |
| `src/services/shopService.ts` | `createSale` (`3052–3444`) | `0–2 getDoc` (seller, skipped if `recordedBy` passed) + `0` or chunked `in` query (`inventoryBatches`, skipped via `fastPath`) + `runTransaction` (`U` products + `B` batches) | `runTransaction`: `2M + U + B_mut + 2` (`sales`, `M×saleItems`, `M×stockMovements`, `U×products`, `B_mut×batches`, `auditLogs`) |
| `src/services/shopService.ts` | `editSale` (`3446–4095`) | `0` or `saleItems` query + active batch `in` query + `runTransaction` (`1` sale + `old` saleItems + `U` products + `B` batches) | `runTransaction` (`sales` update + `saleItems` delta + `stockMovements` + `products` + `batches` + `auditLogs`) |
| `src/services/shopService.ts` | `cancelSale` (`4104–4208`) | `getDocs(saleItems where saleId == id)` + `runTransaction` (`1` sale + `M` saleItems + `U` products + `B` batches) | `runTransaction` (`1` sale + `M` saleItems + `U` products + `B` batches + `M` movements + `1` audit) |
| `src/services/shopService.ts` | `createPurchase` (`4211–4585`) | `runTransaction` (`1` supplier + `U` products) | `runTransaction`: `3M + U + 3` (`purchase`, `M×purchaseItems`, `M×inventoryBatches`, `M×stockMovements`, `U×products`, `supplier`, `auditLog`) |
| `src/services/shopService.ts` | `settlePurchaseBalance` (`4590–4685`) | `runTransaction` (`1` purchase + `1` supplier) | `runTransaction` (3 writes: `purchase`, `supplier`, `auditLog`) |
| `src/services/shopService.ts` | `cancelPurchase` (`4688–4915`) | `1` `purchaseItems` query + **`2 × U` separate queries** on `inventoryBatches` (`active` & `exhausted` per product) + `runTransaction` | `runTransaction` (`1` purchase + `1` supplier + `M` purchaseItems + `B` batches + `U` products + `M` movements + `1` audit) |
| `src/services/shopService.ts` | `createExpense`/`update`/`delete` (`4925–5075`) | 0–1 `getDoc` | `writeBatch` (2 writes: expense + auditLog) |
| `src/services/shopService.ts` | `createStockAdjustment` (`5080–5280`) | If type !== `'add'`: **FULL COLLECTION `getDocs(inventoryBatches where ownerUid == uid)`** + `runTransaction` (`1` product + `B` batches) | `runTransaction` (`product` + `stockAdjustment` + `stockMovement` + `auditLog` + `1` new batch or `B_mut` batch updates) |
| `src/services/shopService.ts` | `updateShopSettings` (`5285–5325`) | 0 | `writeBatch` (4 writes: `settings/general`, `shops/{uid}`, `storefront/meta`, `auditLogs`) |
| `src/services/shopService.ts` | `recordBackupSnapshot` (`5328–5355`) | 0 | `writeBatch` (2 writes: `backups`, `settings/general`) |
| `src/services/shopService.ts` | `recordOwnerLoginAudit` (`5357–5373`) | 0 | 1 `setDoc` (`auditLogs`) — gated by `sessionStorage` |
| `src/services/staffService.ts` | `ensureUsernameStaffLookupIndexes` (`665–690`) | **`S` `getDoc` calls** (`staffLookup/u_{username}`) on every owner mount | 0–`S` `setDoc` calls |
| `src/services/staffService.ts` | `createStaffSale` (`729–960`) | `runTransaction` (`U` `staffCatalog` docs) | `runTransaction` (`U` `staffCatalog` updates + `1` `staffSales` doc) |
| `src/services/staffService.ts` | `reconcileStaffSaleToOwnerLedger` (`1001–1275`) | Chunked active batch `in` query + `runTransaction` (`staffSale` + `sale` + `U` `products` + `B` `batches`) | `runTransaction` (`1` `sale` + `M` `saleItems` + `M` `stockMovements` + `U` `products` + `B_mut` `batches` + `1` `staffSales` update + `1` `auditLog`) |
| `src/services/staffService.ts` | `recordStaffLoginAudit` (`1327–1339`) | 0 | 1 `setDoc` (`auditLogs`) — gated by `sessionStorage` |
| `src/services/websiteOrderService.ts` | `syncStorefrontMeta` (`364–405`) | **1 `getDoc(storefront/meta)` on every owner mount** | 0–1 `setDoc` |
| `src/services/websiteOrderService.ts` | `syncStorefrontCatalogDocuments` (`441–595`) | 0 | `writeBatch` (`<=400`/chunk) on diffs |
| `src/services/websiteOrderService.ts` | `fetchWebsiteOrderItems` (`100–130`) | `getDocs(websiteOrders/{id}/items)` on expand if not yet loaded | 0 |
| `src/services/websiteOrderService.ts` | `confirmWebsiteOrder` / `rejectWebsiteOrder` / `cancelConfirmedWebsiteOrder` | `runTransaction` + subcollection reads | `runTransaction` (sale ledger writes + `websiteOrder` update) |
| `src/services/upsellCooccurrenceService.ts` | `loadCooccurrenceFromFirestore` (`508–539`), `persistCooccurrenceToFirestore` (`541–594`) | 1 `getDoc` if backend cold/unreachable + `1 tx.get` inside `runTransaction` | `1 tx.update/set` on `upsellCache/cooccurrence_v2` |
| `src/services/sheetsQueueService.ts` | `ensureIntegrationDoc` (`20–109`), `enqueueOrUpdateSyncJob` (`111–179`), `deleteSyncJob` (`181–189`) | 1 `getDoc` per `ensureIntegrationDoc` / `enqueueOrUpdateSyncJob` call | 1 `setDoc` / `updateDoc` / `deleteDoc` per call |
| `src/services/recordSearchService.ts` | `queryOwnerCollectionSlice` (`110–145`) | `getDocs(..., limit(safeLimit))` (up to `1000–2000` docs on manual Refresh in `PurchasesPage` / `StockAdjustmentsPage`) | 0 |
| `src/services/adminService.ts` | `createAdminMember`/`update`/`resetPassword` | 2–4 `getDoc` (`adminLookup` / `staffLookup`) | `runTransaction` / `writeBatch` (4–6 writes) |

---

### 1.3 Server-Side Firestore REST API Operations (`server.ts`)

`server.ts` uses direct Firestore REST calls (`firestoreGetDoc`, `firestoreListCollection`, `firestoreQuerySaleItemsBySaleId`, `firestoreBatchGetDocs`) — **there is no local Firestore cache on the server**, except `cachedPrimaryOwnerUid` (`server.ts:576–586`) which caches `appState/ownerSetup` in process memory.

| Endpoint / Middleware | `server.ts` Lines | Firestore REST Calls per HTTP Request |
|---|---|---|
| `authorizeOwnerUser` (shared helper) | `588–699` | **Primary Owner:** `1` (`staffAuthMap/{uid}`) + `0` when `cachedPrimaryOwnerUid` warm (`1` cold boot).<br>**Added Admin:** `1` (`staffAuthMap/{uid}`) + `0–1` (`ownerSetup`) + `1` (`adminAuthMap/{uid}`) + `1` (`shops/{shopId}/adminMembers/{id}`) = **3–4 REST reads**. |
| `requireStaffMiddleware` | `734–790` | **2 REST reads:** `staffAuthMap/{uid}` + `shops/{shopId}/staff/{staffId}`. |
| `GET /api/auth/owner-setup-status` | `982–996` | **1 REST read:** `appState/ownerSetup` *(uncached; ignores `getPrimaryOwnerUidCached`)*. |
| `POST /api/auth/verify-owner` | `998–1040` | `1–4` REST reads (`authorizeOwnerUser`). |
| `POST /api/auth/verify-staff` | `1045–1068` | `2` REST reads (`requireStaffMiddleware`). |
| `POST /api/staff/lookup` / `POST /api/admin/lookup` | `1091–1195` | `1` REST read (`staffLookup/{key}` or `adminLookup/{key}`). |
| `GET /api/admin/staff` | `1209–1220` | `1–4` (`requireOwner`) + `S` (`firestoreListCollection` of staff). |
| `POST /api/notifications/discord` | `1600–1720` | **Owner/Admin:** `1–4` (`authorizeOwnerUser`).<br>**Staff sale:** **`3` REST reads** (`authorizeOwnerUser` reads `staffAuthMap` once [`614`], rejects; fallback reads `staffAuthMap` **a second time** [`1670`] + `staff` [`1678`]). |
| `GET /api/upsell/cooccurrence` | `1993–2040` | `1–4` (`resolveShopIdForUpsellRoute`) + `1` (`upsellCache/cooccurrence_v2` if server cache file empty). |
| `POST /api/upsell/cooccurrence/update` | `2067–2106` | `1–4` auth + `1` (`sales/{id}` or `staffSales/{id}`) + `M` (`runQuery` on `saleItems` returning `M` items for owner sales). |
| `POST /api/upsell/cooccurrence/rebuild` | `2108–2199` | `1–4` auth + `firestoreBatchGetDocs` requesting **`2 × N` paths** (`sales/{id}` + `staffSales/{id}`) per 300-sale chunk. |
| `POST /api/upsell/suggest` | `2201–2254` | `1–4` auth reads (`resolveShopIdForUpsellRoute`). |
| `GET /api/upsell/feedback` | `2256–2291` | `1–4` auth reads (`resolveShopIdForUpsellRoute`). |
| `POST /api/upsell/feedback` | `2293–2382` | `1–4` auth reads + **`1–2` product catalog reads** (`products/{id}` / `staffCatalog/{id}` [`2343–2356`]). |

---

## 2. Login & Boot Read/Write Analysis (Owner/Admin vs. Staff)

### A. Primary Owner Login / Full Page Reload
1. **Module Load (`src/lib/firebase.ts:186`):** `1` forced server probe (`getDocFromServer('test/connection')`) + `1` rule evaluation (`allow read: false`).
2. **Pre-Auth Setup Check (`AuthContext.tsx:146`):** `GET /api/auth/owner-setup-status` -> `1` server REST read (`appState/ownerSetup`).
3. **Owner Token Verify (`AuthContext.tsx:338`):** `POST /api/auth/verify-owner` -> `1` server REST read (`staffAuthMap`) + `0–1` (`ownerSetup`).
4. **Shop Initialization (`AuthContext.tsx:371` -> `shopService.ts:212`):** `5` sequential client `getDoc` calls (`appState/ownerSetup`, `admins/{uid}`, `users/{uid}`, `shops/{uid}`, `settings/general`) + security rule checks.
5. **Login Audit (`AuthContext.tsx:385`):** `1` `setDoc(auditLogs)` *(once per browser tab via `sessionStorage`, `0` on same-tab reload)*.
6. **25 Permanent Listeners Attached (`ShopDataContext` 23 + `GoogleSheetsSyncContext` 2):**
   - **Cold Boot (empty IndexedDB / new browser / incognito):** Downloads **every document in all 23 collections** (`~980` static catalog/setup docs alone: 668 `productTemplates` + 282 `brands` + 19 `categories` + 10 `expenseCategories` + `1` settings, **PLUS 100% of historical `products`, `sales`, `saleItems`, `purchases`, `purchaseItems`, `inventoryBatches`, `stockMovements`, `stockAdjustments`, `auditLogs`, `expenses`, `backups`, `staffCatalog`, `storefrontCatalog`, `staffSales`, `websiteOrders`**).
   - **Warm Reload (`persistentLocalCache` active):** IndexedDB serves unchanged cached docs (`0` billable reads for unchanged docs), billing **only server-changed deltas** since the listen token. *(Caveat: if offline >30 min or cache evicted, Firestore bills full re-reads).*
7. **Post-Settle Background Effects (`ShopDataContext.tsx:977–1431`):**
   - `syncStorefrontMeta` (`1098`): **`1` `getDoc(storefront/meta)`** on every mount.
   - `ensureUsernameStaffLookupIndexes` (`1214`): **`S` `getDoc(staffLookup/u_{username})`** on every mount (e.g., 5 staff = 5 reads).
   - `syncCooccurrenceWithBackend` (`1373`): `GET /api/upsell/cooccurrence` (`1` REST read) + **`1 tx.get` + `1 tx.update` on `upsellCache/cooccurrence_v2`** on **EVERY reload** due to `lastFirestoreRevisionSaved = -1` (`upsellCooccurrenceService.ts:1065`)!
   - `syncFeedbackWithBackend` (`1380`): `GET /api/upsell/feedback` (`1` REST read).
   - `GoogleSheetsSyncContext` (`486`): `GET /api/admin/sheets/capabilities` (`1` REST read).
   - `recordBackupSnapshot` (`ShopDataContext.tsx:1252`): `1` `writeBatch` (`2` writes) once per calendar day (`Asia/Karachi`).

### B. Added Admin Login / Full Page Reload
- Same as Primary Owner **PLUS**:
  - `AuthContext.tsx:525`: extra `onSnapshot(adminAuthMap/{uid})`.
  - Every `server.ts` API call costs **3–4 REST reads** (`staffAuthMap` + `adminAuthMap` + `adminMembers`) instead of 1–2.
  - Every Firestore Security Rule `isOwner(shopId)` check performs **5 rule reads** instead of 2–3 (`firestore.rules:66–89`).
  - **Bug (`AuthContext.tsx:547`):** `rejectUnauthorizedSession` is an un-memoized inline callback in the `useEffect` dependency array alongside `onSnapshot(adminAuthMap/{uid})`, causing listener unsubscribe/re-subscribe whenever `AuthProvider` state changes.

### C. Sales Staff Login / Full Page Reload
1. **Module Load:** `1` `getDocFromServer('test/connection')`.
2. **Pre-Login Lookup (`LoginScreen` -> `POST /api/staff/lookup`):** `1` REST read (`staffLookup/{key}`) *(login action only)*.
3. **Auth Verification (`AuthContext.tsx:246, 280, 295`):** `POST /api/auth/verify-staff` (`2` server REST reads: `staffAuthMap` + `staff`) + `2` client `getDoc` calls (`staffAuthMap` + `staff`) = **4 doc reads** *(plus 2 more server REST reads each time browser `'online'` fires, `AuthContext.tsx:439`)*.
4. **Login Audit:** `1` `setDoc(auditLogs)` *(sessionStorage-gated, + 3 Security Rule reads on create `firestore.rules:1649–1656`)*.
5. **Listeners (`ShopDataContext.tsx:509, 550, 591` & `AuthContext.tsx:478`):** `staff/{staffId}` + `staffCatalog` (filtered by `allowedStaffUids`) + **`staffSales` (unbounded all-time history for that staff)** + **`websiteOrders` (unbounded all-time shop orders if `canAddSales === true`)** + pending order `/items`.
6. **Upsell Hydration (`ShopDataContext.tsx:1373–1383`):** Calls `/api/upsell/cooccurrence` (`3` REST reads for staff) + `/api/upsell/feedback` (`3` REST reads for staff).

---

## 3. Unbounded Collections & Historical Growth Risk

| Collection | Current Query (`ShopDataContext.tsx`) | Growth Rate | Cost Risk Over 1–3 Years |
|---|---|---|---|
| `saleItems` | `where('ownerUid', '==', uid)` (no `limit`, no date filter) | `3–10×` `sales` (e.g., 100 sales/day × 4 items = **146,000 docs/yr**) | **Extreme** — dominates cold loads, reconnects, & `deleteProduct` fallback |
| `stockMovements` | `where('ownerUid', '==', uid)` (no `limit`, no date filter) | `~1.1×` (`saleItems` + `purchaseItems` + `adjustments`) | **Extreme** — ledger-only audit log, never needed in full during daily POS |
| `inventoryBatches` | `where('ownerUid', '==', uid)` (loads **exhausted & cancelled** batches forever) | `~1×` `purchaseItems` + `adj_add` | **High** — POS only needs `status == 'active'`; `createStockAdjustment` also scans all docs! |
| `sales` & `staffSales` | `where('ownerUid', '==', uid)` (loaded by Owner AND Staff) | 1 doc per sale (18k–50k/yr) | **High** — even Staff loads 100% of historical `staffSales` |
| `purchases` & `purchaseItems` | `where('ownerUid', '==', uid)` (no `limit`, no date filter) | Growing weekly/daily | **Medium-High** |
| `auditLogs` & `backups` | `where('ownerUid', '==', uid)` (no `limit`) | Every mutation + login + backup | **Medium-High** — pure historical log; Settings/Dashboard only view recent entries |
| `productTemplates` | `where('ownerUid', '==', uid)` (~668 docs) | Mostly static (~668 docs/shop) | **High on cold loads & template mutations** — 668 reads per cold boot AND per template add/edit (`shopService.ts:2464, 2519`)! |
| `expenses` & `stockAdjustments` | `where('ownerUid', '==', uid)` | Daily/weekly | **Medium** |
| `websiteOrders` | `where('ownerUid', '==', uid)` (Owner **and Staff** with `canAddSales`) | Per online order | **Medium** — Staff portal doesn't even manage historical delivered/cancelled website orders |

---

## 4. Repeated Reads from Navigation, Remounts, Listeners & Reconnects

1. **Page Navigation (`Dashboard`, `Sales`, `Purchases`, `Expenses`, `Inventory`, `Reports`, `WebsiteOrders`):**  
   Because `ShopDataProvider` and `GoogleSheetsSyncProvider` sit at the app root (`App.tsx`), switching between pages generally causes **0 extra Firestore reads** — **EXCEPT**:
   - Navigating to **`SettingsPage`** (`SettingsPage.tsx:207–210`): triggers `fetchDiscordCapabilities()` -> `GET /api/admin/discord/capabilities?verify=1` -> **`1–4` server REST reads** every time `SettingsPage` mounts!
   - Opening **Catalog Template Manager / Audit (`CatalogTemplateManagerSection.tsx:507`)**: triggers `runLiveCatalogAuditAndSync()`, executing **4–5 full-collection `getDocs`** (`~1,000+` doc reads per click).
   - Clicking **Refresh** in **`PurchasesPage.tsx:173, 179`** or **`StockAdjustmentsPage.tsx:165`**: invokes `queryOwnerCollectionSlice` (`recordSearchService.ts:110`), executing a fresh `getDocs` of up to **1,000–2,000 documents** even though real-time listeners already hold the full collection in memory!
   - Navigating inside **`SalesPage` / `StaffPortalView`** and building a cart: every new cart state showing an upsell suggestion fires `POST /api/upsell/feedback` (`useSalesAssistant.ts:447`), which costs **`2–5` server REST reads per item scanned**!
2. **Browser Reconnect (`window` `'online'` event):**
   - `AuthContext.tsx:432–472`: Every `'online'` event for Staff calls `/api/auth/verify-staff` (`2` REST reads).
   - Firestore Web SDK resumes all `25+` active listeners; if disconnected `<30 min`, only deltas are billed; if `>=30 min` or token invalidated, **all 25 collections are re-read from server**.
3. **Owner Page Refresh (`F5`):**
   - Every refresh pays **~13–17 guaranteed network reads + 1 guaranteed transaction write** (`testConnection` server probe + `ensureShopInitialized` 5 reads + `syncStorefrontMeta` 1 read + `ensureUsernameStaffLookupIndexes` `S` reads + `upsellCache` `runTransaction` 1r/1w + 4 Express API auth REST checks).

---

## 5. Firestore Security Rules Lookup Overhead (`firestore.rules`)

In Firestore billing, `exists()` / `get()` / `existsAfter()` / `getAfter()` inside Security Rules count as **billable document reads** (cached per unique document path within a single request, up to 10 per document evaluation and 20 per batched/transaction request).

### Lookup Helpers (`firestore.rules:41–118`)
- `isNotStaffAccount(uid)` (`42`): `!exists(staffAuthMap/{uid})` -> **1 lookup**
- `isAuthorizedAdminDoc(uid)` (`61–63`): `exists/get(admins/{uid})` -> **1 lookup** (same path cached once)
- `isAddedAdminOf(shopId)` (`69–80`): `adminAuthMap/{uid}` + `shops/{shopId}/adminMembers/{id}` -> **2 lookups**
- `isOwner(shopId)` (`83–90`): Primary Owner = **2 lookups** (`staffAuthMap`, `admins`); Added Admin = **3 lookups** (`staffAuthMap`, `adminAuthMap`, `adminMembers`) *(assuming short-circuit after checking `admins` vs `request.auth.uid == shopId`: `admins` isn't evaluated when `uid != shopId`, so Primary = 2, Added Admin = 3)*.
- `shopExists(shopId)` (`100`): `exists(shops/{shopId})` -> **1 lookup**
- `isActiveStaffOf(shopId)` (`103–108`): `staffAuthMap/{uid}` -> **1 lookup**
- `staffCanAddSales(shopId)` (`110–118`): `staffAuthMap/{uid}` + `shops/{shopId}/staff/{staffId}` -> **2 lookups**

### Per-Operation Rule Lookup Cost Table

| Collection (`shops/{shopId}/...` unless noted) | `allow list` (Query) | `allow get` (Owner / Admin / Staff) | `allow create / update / delete` |
|---|---|---|---|
| `products`, `sales`, `saleItems`, `purchases`, `purchaseItems`, `inventoryBatches`, `stockMovements`, `stockAdjustments`, `categories`, `brands`, `suppliers`, `expenses`, `expenseCategories`, `auditLogs`, `backups`, `settings`, `productTemplates`, `integrations`, `sheetsSyncQueue`, `staff`, `adminMembers` | **2** (Primary) / **3** (Added Admin) rule lookups **once per query** | **3** (Primary) / **4** (Added Admin) (`isOwner` + `shopExists`) | **3** (Primary) / **4** (Added Admin) per unique request; shared cache across docs in same `runTransaction`/`writeBatch` |
| `staffCatalog` (`1233–1263`) | **0** for Staff (`1240` explicit zero-lookup); **2–3** for Owner | **1** for Staff (`isActiveStaffOf`); **2–3** for Owner (`no shopExists` on get) | Owner: **3–4**; Staff `update` on sale: **2** (`staffCanAddSales`) |
| `staffSales` (`1266–1295`) | **0** for Staff (`1273` explicit zero-lookup); **2–3** for Owner | **1** for Staff (`isActiveStaffOf`); **2–3** for Owner | Staff `create`: **2** (`staffCanAddSales`); Owner `update`: **2–3** (`no shopExists`) |
| `auditLogs` (`1639–1659`) | **2–3** (Owner) | **3–4** (Owner) | Owner: **3–4**; Staff `STAFF_LOGIN`: **2** (`staffAuthMap` + `staff`) + `1` (`shopExists`) = **3** |
| `upsellCache` (`1748–1777`) | `false` | Owner: **3–4**; Staff: **3** (`staffCanAddSales` + `shopExists`) | Owner: **3–4** |
| `storefront/meta` (`1780–1798`) | `false` | Public: **0** | Owner: **3–4** |
| `storefrontCatalog` (`1801–1834`) | Public: **0** | Public: **0** | Owner: **3–4**; Public stock decrement: **1** (`shopExists`) |
| `websiteOrders` (`1838–1908`) | Owner: **2–3**; Staff: **2** | Owner: **3–4**; Staff: **3** | Public create: **1** (`shopExists`); Owner confirm: **3–4** + **1 `existsAfter(sales/{id})`** (`1881`) |
| `websiteOrders/*/items` (`1910–1926`) | Owner: **2–3**; Staff: **2** | Owner: **3–4**; Staff: **3** | Public create: **1** (`shopExists`) + **1 `getAfter(websiteOrders/{id})`** (`1923–1924`) |

> **Key Billing Takeaway:** Inside a single `runTransaction` or `writeBatch`, Firestore caches Security Rule `get()`/`exists()` paths at the **request level**. Thus, a 15-write `createSale` transaction does **not** multiply rule reads by 15—it pays `~3–4` cached rule lookups once for the transaction commit (plus `~3` on `tx.get` read phase if split). However, **separate sequential calls** (`ensureShopInitialized`, `ensureIntegrationDoc`, `syncStorefrontMeta`, `syncStaffCatalogDocuments` batch, `syncStorefrontCatalogDocuments` batch, `upsellCache` tx) each pay rule lookups **independently**.

---

## 6. Per-Workflow Firestore Read/Write Breakdown & Daily Quota Model

*Notation: `M` = line items in bill, `U` = unique products in bill, `B` = FIFO batches touched/read, `S` = active staff count, `R_rule` = Security Rule lookups (~3 Primary Owner, ~4 Added Admin, ~2 Staff).*

### 6.1 Exact Per-Workflow Breakdown

| Workflow | Client Reads | Client Writes | Server REST Reads | Rule Lookups (Est.) | Total Reads / Writes (Primary Owner) |
|---|---|---|---|---|---|
| **Owner Cold Boot** *(N = total shop docs across all 23 collections)* | `7 + S + N` *(probe + init + storefrontMeta + staffLookup + upsell tx + N docs)* | `1` *(upsellCache bug)* + `0 or 2` *(daily backup)* + `0 or 1` *(login audit)* | `4–5` *(setup + verify + cooccurrence + feedback + sheets)* | `~55–70` | **~`N + 75` reads**, **`1–4` writes** *(e.g. if N=2,500 -> ~2,575 reads)* |
| **Owner Warm Reload (`F5`)** *(IndexedDB cache warm)* | `7 + S + deltas` | `1` *(upsellCache bug)* | `4–5` | `~15–20` | **~`28 + S` reads**, **`1` write** *(still ~30+ reads + 1 wasted write per refresh!)* |
| **Staff Cold Boot** | `5 + N_staff` *(`staffCatalog` + all historical `staffSales` + `websiteOrders`)* | `0–1` *(session login audit)* | `7–9` *(setup + verify + coocc + feedback)* | `~6–10` | **~`N_staff + 22` reads**, **`0–1` writes** |
| **Normal Owner Sale (`M=4, U=4, B=4`, fast-path + Sheets + Discord + Upsell)** | `U + B + 1(upsell tx) + 2(Sheets)` = **`11`** | `2M + U + B_mut + 2` *(tx: ~16)* + `U` *(`staffCatalog`)* + `U` *(`storefrontCatalog`)* + `1` *(`upsellCache`)* + `2` *(`integrations/googleSheets`)* = **`~27`** | `1–2`(Discord) + `1–2`(coocc auth) + `1`(sale) + `M`(saleItems) = **`~8`** | `~18` *(across 5 client calls)* | **~`37` reads, `27` writes** *(+ upsell `shown` feedback = +3–5 REST reads per item scanned!)* |
| **Normal Staff Sale (`M=3, U=3`) + Owner Reconciliation** | **Staff:** `U` (`3`)<br>**Owner Reconcile:** `B_query` (`~3`) + `2 + U + B` (`~8`) + `2` (`Sheets`) | **Staff:** `U + 1` (`4`)<br>**Owner Reconcile:** `2M + U + B_mut + 3` (`~15`) + `U` (`storefrontCatalog`) + `1` (`upsellCache`) + `2` (`Sheets`) | **Staff:** `3` (Discord) + `3` (coocc update) = `6`<br>**Owner Reconcile:** `0` | `~14` | **~`34` reads, `~27` writes** *(combined Staff + Owner)* |
| **Normal Purchase (`M=5, U=5`, with or without sell price change)** | `1 + U` (`6`) + `2` (`Sheets`) = **`8`** | `3M + U + 3` (`23`) + `U` (`staffCatalog`) + `U` (`storefrontCatalog`) + `2` (`Sheets`) = **`~35`** | `1–2` (Discord) | `~13` | **~`22` reads, `~35` writes** |
| **Stock Adjustment (`type='reduce'`, e.g. 1 item)** | **`N_batches` (ENTIRE batch history!)** + `1 + B` + `2` (`Sheets`) | `4 + B_mut` + `1` (`staffCatalog`) + `1` (`storefrontCatalog`) + `2` (`Sheets`) | `0` | `~12` | **~`N_batches + 15` reads** *(e.g., 500–5,000+ reads if shop has 500–5,000 historical batches!)*, **`~10` writes** |
| **Normal Expense (`createExpense`)** | `2` (`Sheets`) | `2` (`expense` + `audit`) + `2` (`Sheets`) | `1–2` (Discord) | `~9` | **~`12` reads, `4` writes** |
| **Website Order Confirm (`M=4, U=4`)** | `1 + M + U + B` (`~13`) + `2` (`Sheets`) | `2M + U + B_mut + 3` (`~16`) + `U` (`staffCatalog`) + `U` (`storefrontCatalog`) + `2` (`Sheets`) | `0–2` | `~13 + 1 existsAfter` | **~`28` reads, `~27` writes** |
| **Website Order Reject** | `1` | `2` (`order` + `audit`) + `U` (`storefrontCatalog` unreserve) | `0` | `~6` | **~`7` reads, `~2+U` writes** |
| **Dashboard Load / Report Load (in-session navigation)** | **`0`** | **`0`** | **`0`** | **`0`** | **0 reads / 0 writes** *(pure in-memory `useMemo` over listeners)* |
| **Settings Page Open** | `0` | `0` | `1–4` (`/api/admin/discord/capabilities`) | `0` | **1–4 server reads, 0 writes** |

---

### 6.2 Daily Usage Projection vs. Blaze Free Tier (50,000 Reads / 20,000 Writes)

Assume a **6-month-old CareMart shop** (`N = 12,000` historical docs across `sales`, `saleItems`, `purchases`, `purchaseItems`, `stockMovements`, `inventoryBatches`, `auditLogs`, `productTemplates`; `1,500` historical `inventoryBatches`; `S = 3` staff; `2` shop devices).

| Scenario (1 Day) | Estimated Daily Reads | % of 50k Free Reads | Estimated Daily Writes | % of 20k Free Writes |
|---|---|---|---|---|
| **Quiet Day:** 30 sales, 2 purchases, 1 expense, 1 adjustment, 2 cold/warm loads | `~6,000 – 16,000` *(depends on cold vs warm boots & adjustments)* | **12% – 32%** | `~1,000` | **5%** |
| **Normal Busy Day:** 80 sales (350 upsell impressions), 3 purchases, 2 adjustments, 3 expenses, 1 Owner + 2 Staff logins, 6 reloads/reconnects | `~22,000 – 45,000` *(cold/reconnect spikes can push past 50k)* | **44% – 90%** *(can breach 50k on cold boots or multi-tab/cache misses)* | `~2,600` | **13%** |
| **Peak / Multi-Device Growth Scenario (12–18 mo history, `N = 45,000`, `5,000` batches):** 120 sales, 4 cold device loads/reconnects, 3 stock reductions, 500 upsell `shown` pings, 5 manual refreshes | **`~195,000 – 250,000+`** *(4 cold loads × 45k + 3 × 5k batch scans + 2.5k upsell pings)* | **390% – 500%+ (Over Quota)** | `~3,800` | **19%** |

**Key Conclusion:** **Reads—not writes—are the primary Blaze billing risk** for CareMart. Writes stay comfortably under 20,000/day (~1,000–4,000/day), whereas unbounded cold/reconnect listener reads + full-collection `inventoryBatches` scans + per-impression `upsell/feedback` REST lookups can easily breach 50,000 reads/day as history grows or browsers clear/miss IndexedDB cache.

---

## 7. Amplification Analysis: Secondary Catalogs, Caches & Background Syncs

1. **`staffCatalog` (`ShopDataContext.tsx:998–1089`, `staffService.ts:168`):**
   - Already optimized with `onlyProductIds` delta checks and `0`-lookup `allow list` rules (`firestore.rules:1240`).
   - Still adds **`U` extra writes per Owner sale, purchase, and stock adjustment** whenever `staffMembers` exist (plus triggers `staffCatalog` listener delivery on every logged-in staff device).
2. **`storefrontCatalog` & `storefront/meta` (`ShopDataContext.tsx:1092–1203`, `websiteOrderService.ts:364, 441`):**
   - `syncStorefrontMeta` performs `1` `getDoc` on every single owner boot even though `settings/general` is already loaded.
   - `syncStorefrontCatalogDocuments` writes **`U` extra docs on every sale, purchase, stock adjustment, and product edit**, plus is loaded by `ShopDataContext` (`773`)—even though there is currently **no public storefront route mounted in `src/App.tsx`** (only admin/staff `WebsiteOrdersPage`).
3. **`upsellCache/cooccurrence_v2` (`upsellCooccurrenceService.ts:541, 658, 1065`):**
   - **Refresh Bug:** `state.lastFirestoreRevisionSaved` starts at `-1` on every page load (`upsellCooccurrenceService.ts:212`). Because `state.store.totalCompletedSales > 0 && state.lastFirestoreRevisionSaved < 0` is true after `/api/upsell/cooccurrence` returns (`1065`), it executes a `runTransaction` (read + full document write + rule lookups) on **every single Owner page load/refresh**.
   - **Per-Sale Amplification:** Every single sale triggers `POST /api/upsell/cooccurrence/update` (`3 + M` server REST reads) AND schedules `persistCooccurrenceToFirestore` (`1 tx.get` + `1 tx.update` + rule lookups) 5 seconds later.
4. **Google Sheets Integration (`GoogleSheetsSyncContext.tsx:643, 801`, `sheetsQueueService.ts:20`):**
   - Every debounced auto-sync (which triggers on virtually every sale, purchase, expense, adjustment, or product change) calls `ensureIntegrationDoc` **twice** (`lastSyncStatus: 'syncing'` then `'synced'`), generating **2 extra `getDoc` reads + 2 extra `updateDoc` writes + ~8 rule lookups** per sync cycle just for UI status metadata.
5. **Upsell Feedback (`useSalesAssistant.ts:447`, `upsellFeedbackService.ts:335`, `server.ts:2293–2365`):**
   - Fires immediately for every `shown` suggestion during POS cart entry (no client batching).
   - Each POST runs `resolveShopIdForUpsellRoute` (`1–4` REST reads) **plus** `firestoreGetDoc(products/{id})` (`1–2` REST reads) — **2 to 6 server REST reads per upsell impression**.
6. **Admin/Staff Lookup Backfills & Auth Verification:**
   - `ensureUsernameStaffLookupIndexes` (`staffService.ts:665`): runs `S` `getDoc` calls on every owner boot despite `staffMembers` already being settled and indexes already created on staff creation/update.
   - `server.ts` does not cache `staffAuthMap` / `adminAuthMap` / `admins` across rapid API calls (short TTL cache or batching is absent) and calls `staffAuthMap` twice on staff Discord/upsell routes (`614`, `1670`, `1799`).

---

## 8. Priority-Ranked Findings & Safe Optimization Recommendations

*All recommendations below strictly preserve RBAC security, FIFO costing, stock accuracy, packaging conversions, atomic transactions, audit trails, financial reports, `persistentLocalCache`, offline queues, Google Sheets sync, and Discord alerts—without Cloud Functions or full-scan POS regressions.*

### Priority P0 — Quick Wins / High-Impact Bugs (Minimal Risk, Highest Cost ROI)

| # | Issue & Exact Location | Impact | Safe Optimization Recommendation | Estimated Savings |
|---|---|---|---|---|
| **P0-1** | **Unconditional Co-occurrence Firestore Transaction on Every Owner Refresh**<br>`src/services/upsellCooccurrenceService.ts:212, 1065–1066` | Every owner refresh fires a `runTransaction` (`1` read + `1` write + `~4` rule reads) even when `totalCompletedSales` & `revision` match Firestore. | When `loadCooccurrenceFromFirestore` or backend `GET /api/upsell/cooccurrence` loads the snapshot—or track `persistedRevision` inside the localStorage offline mirror / server metadata—skip `scheduleFirestorePersistence` unless `state.store.revision` actually advanced locally vs. the last Firestore-persisted revision. Also batch/debounce `persistCooccurrenceToFirestore` across multiple rapid sales (e.g., 60–120s instead of 5s). | **~100% of refresh-time co-occurrence tx reads/writes**; cuts per-sale `upsellCache` writes by **~80–90%** during active POS hours. |
| **P0-2** | **Full-Collection `inventoryBatches` Scan in `createStockAdjustment()`**<br>`src/services/shopService.ts:5105–5117` | Every non-`add` stock adjustment downloads **100% of all historical `inventoryBatches`** (including thousands of exhausted/cancelled docs across all products) and filters in JS. | Query using the existing composite index (`firestore.indexes.json:77–91`): `where('ownerUid', '==', uid)`, `where('productId', '==', input.productId)`, `where('status', '==', 'active')` (or pass prefix/active batch IDs from `ShopDataContext` with fast-path guard, matching `createSale`). | Cuts stock reduction reads from **`O(N_all_batches)` (thousands)** to **`O(B_active_for_product)` (1–5 docs)**. |
| **P0-3** | **Forced Server Read Probe on Every App Boot (`testConnection`)**<br>`src/lib/firebase.ts:174–186` | `getDocFromServer('test/connection')` runs on every page load, bypasses IndexedDB, hits Firestore servers, and is guaranteed to fail `permission-denied`. | Remove the automatic module-level `void testConnection()` call (keep only behind an explicit debug helper if ever needed). | **1 server read + 1 rule eval saved on every single app/tab load** across all users. |
| **P0-4** | **Unconditional Startup `getDoc` Calls (`ensureShopInitialized`, `syncStorefrontMeta`, `ensureUsernameStaffLookupIndexes`)**<br>`shopService.ts:212`, `websiteOrderService.ts:364`, `staffService.ts:665` | Fires `5 + 1 + S` `getDoc` calls on every owner page load even after setup/sync already succeeded. | - Cache `ensureShopInitialized` verification per `uid` + `sessionStorage` flag once verified (re-verify only on setup/missing shop doc).<br>- Gate `syncStorefrontMeta` with a hash signature in `localStorage` (`shopId + name + phone + address`) and call `setDoc` directly only when `settings` differ.<br>- Gate `ensureUsernameStaffLookupIndexes` per `shopId` + staff signature in `localStorage` (`u_<username>` indexes are already written on `createStaffMember`/`updateStaffMember`). | Saves **`6 + S` client reads + `~15–20` Security Rule lookups** on every warm owner refresh. |
| **P0-5** | **Duplicate `staffAuthMap` Read & Uncached `ownerSetup` on Express Server**<br>`server.ts:984, 1669–1678, 1798–1807` | Staff Discord & upsell routes read `staffAuthMap/{uid}` twice (`authorizeOwnerUser` + staff fallback); `/api/auth/owner-setup-status` bypasses `getPrimaryOwnerUidCached()`. | - Use `getPrimaryOwnerUidCached()` in `/api/auth/owner-setup-status` (`server.ts:984`).<br>- Have `authorizeOwnerUser` return the fetched `staffMap` when rejecting a staff user (or skip `authorizeOwnerUser` when `email.endsWith('@staff.caremart.app')` / let `resolveShopIdForUpsellRoute` reuse it) to eliminate the duplicate `staffAuthMap` REST read. | Saves **`1` REST read per staff Discord/upsell call** and **`1` REST read per login page load**. |

---

### Priority P1 — Medium-Effort High-Impact Optimizations (POS, Syncs & API Batching)

| # | Issue & Exact Location | Impact | Safe Optimization Recommendation | Estimated Savings |
|---|---|---|---|---|
| **P1-1** | **`POST /api/upsell/feedback` Fires Unbatched Per Impression (`2–6` Server REST Reads Each)**<br>`useSalesAssistant.ts:447`, `upsellFeedbackService.ts:335`, `server.ts:2293–2365` | Every single `shown` cart suggestion triggers an immediate HTTP POST -> `1–4` auth REST reads + `1–2` catalog doc reads (`products`/`staffCatalog`). | 1. **Buffer/batch** `upsellFeedbackService` events in memory/`localStorage` and flush once every 10–15s or on sale completion/page hide via a `POST /api/upsell/feedback/batch` endpoint.<br>2. Validate `productIds` in a single `firestoreBatchGetDocs` call (or skip Firestore product existence lookup for `shown` since `recordServerFeedbackEventWithStatus` already validates IDs and stores bounded per-shop counters). | Cuts upsell feedback REST reads by **80–95%** (e.g. from ~1,000–2,000 REST reads/day down to ~50–100/day). |
| **P1-2** | **Added Admin `AuthContext` Listener Instability (`useEffect` Deps)**<br>`src/contexts/AuthContext.tsx:525–547` | Un-memoized `rejectUnauthorizedSession` in `useEffect` deps detaches and re-subscribes `onSnapshot(adminAuthMap/{uid})` whenever `AuthProvider` renders. | Wrap `rejectUnauthorizedSession` in `useCallback` (or move inside `useEffect` / use ref) so `adminAuthMap` listener stays stably attached for the session. | Eliminates spurious re-subscribes and rule evaluations for Added Admins. |
| **P1-3** | **`GoogleSheetsSyncContext` Double `ensureIntegrationDoc` Reads/Writes Per Sync**<br>`GoogleSheetsSyncContext.tsx:643, 801`, `sheetsQueueService.ts:20` | Every debounced transaction sync reads `integrations/googleSheets` + writes `'syncing'`, then reads again + writes `'synced'`. | Skip writing the transient `'syncing'` status to Firestore (`isSyncing` is already tracked in React state for the active tab!), and pass existing `integration` state / use `updateDoc` directly without a pre-`getDoc` once `integration` doc is known to exist. | Cuts `integrations/googleSheets` Firestore reads by **100%** and writes by **50%** during auto-sync (`~200–400` ops/day saved). |
| **P1-4** | **`cancelPurchase` Fires `2 × U` Sequential/Parallel Batch Queries**<br>`src/services/shopService.ts:4705–4724` | Queries `status == 'active'` AND `status == 'exhausted'` separately for each product `U` (`2 × U` queries). | Query once per `30`-product chunk with `where('purchaseId', '==', purchaseId)` (exact match for that PO's batches—can even reuse a single composite index `(ownerUid, purchaseId)`), turning `2 × U` queries into **1 query** returning only that PO's batches! | Reduces `cancelPurchase` pre-queries from `2 × U` to **1 query** and eliminates touching unrelated batches. |
| **P1-5** | **Unnecessary `queryOwnerCollectionSlice` Refresh Reads & Template Duplicate Scans**<br>`PurchasesPage.tsx:173`, `StockAdjustmentsPage.tsx:165`, `shopService.ts:2464, 2519` | - Refresh buttons re-query `1,000–2,000` docs already synced by `onSnapshot`.<br>- `createProductTemplate`/`updateProductTemplate` re-read all ~668 `productTemplates` despite context having them. | - Pass `existingTemplates` from `ShopDataContext` into `createProductTemplate`/`updateProductTemplate` (and pass `hasExistingList` / avoid unnecessary full-slice `getDocs` when live listener is already connected and settled, or cap slice refresh to `limit(100)` recent rows). | Saves **~668 reads** per template edit and **~1,000–2,000 reads** per manual Refresh click. |
| **P1-6** | **Redundant `storefrontCatalog` Writes When Storefront Disabled / Unused**<br>`ShopDataContext.tsx:1104–1203` | Every sale, purchase, and stock adjustment writes `U` docs to `storefrontCatalog` (plus `ShopDataContext` listens to all `storefrontCatalog` docs) even though no public storefront view is active in `App.tsx`. | Add an explicit shop setting toggle (e.g., `storefrontEnabled` / `settings`) or lazy-enable `storefrontCatalog` sync only when the shop activates its public storefront; keep `websiteOrders` management working independently. | Saves **`U` writes per sale/purchase/adjustment** and eliminates 1 full catalog listener on Owner boot when storefront is off. |

---

### Priority P2 — Architectural Optimizations (Long-Term Scalability as Shop History Grows)

| # | Issue & Exact Location | Impact | Safe Optimization Recommendation (Preserving 100% Features & Reports) | Estimated Savings |
|---|---|---|---|---|
| **P2-1** | **Unbounded Historical Collection Listeners on Boot (`sales`, `saleItems`, `purchases`, `purchaseItems`, `stockMovements`, `stockAdjustments`, `auditLogs`, `backups`, `inventoryBatches`, `staffSales`)**<br>`ShopDataContext.tsx:550, 591, 670–785` | Cold boots, new devices, cache evictions, and >30m offline reconnects download **all-time history** (10k–100k+ docs). Staff portal downloads all-time `staffSales` & `websiteOrders`. | **Two-tier hydration preserving full reports & FIFO:**<br>1. **`inventoryBatches`:** Live-listen ONLY `where('status', '==', 'active')` (`remainingBaseQty > 0`) — exact FIFO costing and POS only ever consume active batches; fetch historical batches on demand only if cancelling an older PO (`P1-4`).<br>2. **Ledger logs (`stockMovements`, `auditLogs`, `backups`, `stockAdjustments`):** Live-listen to recent window (e.g., last 60–90 days or `limit(200)` ordered by `createdAt desc`) and load older pages on demand in History/Audit views.<br>3. **Staff (`staffSales`, `websiteOrders`):** Filter `staffSales` to recent window (e.g., last 30–60 days) and only subscribe to `websiteOrders` where `status in ['Pending Confirmation', 'Confirmed', 'Out for Delivery']` (Staff doesn't need all-time delivered/cancelled orders).<br>4. **Reports (`sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`):** Keep hot window (e.g., last 90–180 days) live via `onSnapshot` so Dashboard, today's sales, edits, and recent reports are instant (`0` extra clicks), and fetch older date ranges on demand in `ReportsPage` when the user selects a custom historical range (`> 180` days), caching results in IndexedDB/`localStorage`. | Cuts cold-boot / reconnect reads by **75%–95%** at 1+ year of shop history without truncating any financial report! |
| **P2-2** | **668+ `productTemplates` Stored as Individual Firestore Docs per Shop**<br>`ShopDataContext.tsx:754`, `shopService.ts:2034` | Every shop duplicates ~668 static `DEFAULT_PRODUCT_TEMPLATES` in Firestore -> 668 reads per cold boot + 668 writes during initial shop creation & catalog migrations. | Store **only custom/user-edited templates** (`isCustom: true` or overridden defaults) in `shops/{shopId}/productTemplates` and merge them in memory with `DEFAULT_PRODUCT_TEMPLATES` bundled in the client JS! Preserves custom templates, edits, and category/brand filtering identically. | Eliminates **~668 doc writes on setup/migration** and **~668 doc reads per cold boot** per shop. |
| **P2-3** | **Server Auth & Security Rule Lookup Cost Reduction**<br>`server.ts:588–790`, `firestore.rules:41–118` | Every Express request pays `1–4` REST reads; every Firestore client write pays `3–5` rule `get()`/`exists()` reads. | - On `server.ts`, add a **short-lived TTL cache (e.g., 30–60s)** keyed by `(uid, token.iat)` for `staffAuthMap` and `adminAuthMap`/`adminMembers` (immediately invalidated on admin/staff deactivate or password reset endpoints), reducing repeated API auth checks to near zero while remaining strictly server-authoritative.<br>- In `firestore.rules`, evaluate removing redundant `shopExists(shopId)` (`1` extra `exists()` read) on subcollections where `isOwner(shopId)` already verified `admins/{uid}` or `adminMembers` + `shopId` ownership (except root creation / public storefront routes). | Cuts server REST auth reads by **~80–90%** and trims **1 rule read** per owner write across 15+ collections. |

---

## 9. Other Billable Firebase Services Check

Inspected `package.json`, `src/`, `server.ts`, and `server/`:
- **Firebase Authentication:** Used (Email/Password + Google OAuth). Within Spark/Blaze free tier (unlimited standard Email/Google MAUs up to 50,000 MAUs on Identity Platform free tier).
- **Cloud Firestore:** Used (Client Web SDK + Server REST API). Primary cost driver evaluated above.
- **Firebase Storage:** **Not used** (`0` imports/references).
- **Cloud Functions for Firebase:** **Not used** (`0` imports/references).
- **Firebase Realtime Database / FCM / Analytics:** **Not used** (`0` imports/references).
- **External Non-Firebase APIs:** Google Sheets API (`server/googleSheetsService.ts`), Discord Webhooks (`server/discordNotifier.ts`), and Gemini Upsell Fallback (`server/upsellAdvisor.ts`, rate-limited/debounced & fallback-only).

---

## 10. Summary Matrix: Verified Facts vs. Estimates vs. Untested Assumptions

| Category | Items |
|---|---|
| **Verified Results (Exact Code)** | All 25+ owner `onSnapshot` listeners (`ShopDataContext.tsx:670–785`, `GoogleSheetsSyncContext.tsx:409, 434`); `testConnection()` `getDocFromServer` (`firebase.ts:186`); `ensureShopInitialized` 5 `getDoc`s (`shopService.ts:212`); `ensureUsernameStaffLookupIndexes` `S` `getDoc`s (`staffService.ts:665`); `syncStorefrontMeta` `1` `getDoc` (`websiteOrderService.ts:364`); `upsellCooccurrenceService` `lastFirestoreRevisionSaved = -1` transaction on every owner load (`1065–1066`); `createStockAdjustment` full `inventoryBatches` scan (`shopService.ts:5106`); `cancelPurchase` `2×U` batch queries (`4705–4724`); `POST /api/upsell/feedback` per-impression REST auth+product reads (`useSalesAssistant.ts:447`, `server.ts:2293–2365`); `GoogleSheetsSyncContext` double `ensureIntegrationDoc` calls (`643, 801`); `server.ts` duplicate `staffAuthMap` read (`614, 1670, 1799`); all `firestore.rules` `get`/`exists`/`existsAfter`/`getAfter` counts; `668` templates / `282` brands / `19` categories; zero usage of Storage/Functions/RTDB/FCM/Analytics. |
| **Code-Based Estimates** | Exact per-workflow read/write totals (`M`, `U`, `B`, `S`, `N`), request-level rule read totals (`~3–5` cached per transaction/batch), and daily Blaze free-tier quota percentages (`12%–500%+` of 50k reads/day depending on warm cache hit rate, cold boots, history depth, and stock adjustments). |
| **Untested Assumptions** | Live Firebase Firestore Emulator telemetry was not executed (`java` binary absent in environment). Warm `persistentLocalCache` hit/miss ratios in real shop browsers, multi-statement transaction rule-cache sharing boundaries, and Cloud Run server warm instance lifetimes are modeled from documented Firebase behavior rather than measured in live billing logs. |

---

## 11. Implementation Results & Verification Summary (P0-1 – P0-5, P1-1 & Pagination Review)

All P0 optimizations and background upsell feedback batching were implemented sequentially, one optimization at a time, with targeted regression tests after each change and zero modifications to `firestore.rules`, `firestore.indexes.json`, or Firestore document schemas.

### 11.1 Audit Discrepancies Found During Implementation
1. **P0-1 Debounce Interval:** The baseline audit estimated a `5s` debounce before `persistCooccurrenceToFirestore`; inspecting `src/services/upsellCooccurrenceService.ts:20` showed the actual value was even shorter (`FIRESTORE_PERSIST_DEBOUNCE_MS = 1200` ms / `1.2s`). Updated to `90_000` ms (`90s`, fixed window coalescing across rapid sales).
2. **P0-5 Staff Email Short-Circuit:** `authorizeOwnerUser` (`server.ts:608`) already short-circuits `@staff.caremart.app` emails before reading `staffAuthMap/{uid}`, so the duplicate `staffAuthMap/{uid}` read occurred specifically when custom/non-domain staff credentials hit `authorizeOwnerUser` followed by the staff fallback in `/api/notifications/discord` and `resolveShopIdForUpsellRoute`. Both paths now reuse `ownerCheck.staffMap` cleanly.

### 11.2 Implemented Optimizations & Measured Savings

| Item | Files & Functions Modified | Summary of Safe Implementation | Measured Before → After (Unit Tests & `perfMonitor`) |
|---|---|---|---|
| **P0-1: Co-occurrence Cache** | `src/services/upsellCooccurrenceService.ts` (`loadCooccurrenceFromFirestore`, `persistCooccurrenceToFirestore`, `syncCooccurrenceWithBackend`, `scheduleFirestorePersistence`), `src/services/upsellCooccurrenceService.test.ts` | Persisted `lastFirestoreRevisionSaved` in `localStorage` (`cm_upsell_fs_rev_v2_${shopId}`) updated on load/save; skipped `runTransaction` unless `store.revision > lastFirestoreRevisionSaved` (plus server guard inside transaction); fixed `90_000` ms (`90s`) coalescing debounce across rapid sales; live suggestions remain synchronous from in-memory + localStorage cache. | **Owner refresh write:** `1 tx` (1r + 1w + rule checks) → **`0` reads / `0` writes** when unchanged.<br>**Rapid sale burst (3 sales in <90s):** `3` Firestore tx → **`1` coalesced tx**. |
| **P0-2: Stock Adjustment Reads** | `src/services/shopService.ts` (`createStockAdjustment`), `src/services/financialTransactions.test.ts` | Replaced full-collection `where('ownerUid', '==', uid)` query on `inventoryBatches` with existing composite-indexed query (`ownerUid`, `productId`, `status == 'active'`) matching `firestore.indexes.json:84–90`; added `perfMonitor` telemetry (`firebase_tx:create_stock_adjustment_batch_query`). | **Measured test (40 historical exhausted/cancelled/other-product batches + 2 target active batches):** `docsRead: 42+` → **`docsRead: 2`**, `queries: 1` (`0.2ms` in unit telemetry). Preserves exact FIFO deduction. |
| **P0-3: Module-Load Connection Probe** | `src/lib/firebase.ts` (`testConnection`), `src/lib/firebase.test.ts` | Removed automatic module-level `void testConnection()` (`getDocFromServer('test/connection')`) while retaining exported `testConnection()` solely as an explicit manual debug helper. | **`1` forced server `getDocFromServer` + `1` rule eval → `0` on import/boot** across all Owner, Admin, and Staff sessions. |
| **P0-4: Startup Read Gating** | `src/services/shopService.ts` (`ensureShopInitialized`), `src/contexts/ShopDataContext.tsx`, `src/services/websiteOrderService.ts` (`syncStorefrontMeta`), `src/services/staffService.ts` (`ensureUsernameStaffLookupIndexes`), `src/services/startupCostOptimization.test.ts` | Cached `ensureShopInitialized` verification (`cm_shop_init_verified_v1_*`, 7-day TTL; auto-invalidated if server `settings/general` missing), gated `syncStorefrontMeta` with `localStorage` signature (`cm_storefront_meta_sig_v1_*`, writing directly only when settings change), and gated `ensureUsernameStaffLookupIndexes` (`cm_staff_lookup_sig_v1_*`, checking only newly added/changed staff). Added `startup:*` `perfMonitor` metrics. | **Warm Owner reload (`S=2` staff measured):**<br>- `ensure_shop_initialized`: `5` reads → **`0` reads**<br>- `sync_storefront_meta`: `1` read → **`0` reads** (`0` writes if unchanged, `0` reads + `1` write on edit)<br>- `ensure_staff_lookup_indexes`: `2` (`S`) reads → **`0` reads** (`+1` read only for a newly added staff member). |
| **P0-5: Server REST Read Dedup** | `server.ts` (`getPrimaryOwnerUidCached`, `authorizeOwnerUser`, `/api/auth/owner-setup-status`, `/api/notifications/discord`, `resolveShopIdForUpsellRoute`), `server/serverSecurity.test.ts` | Routed `/api/auth/owner-setup-status` through `getPrimaryOwnerUidCached()` (for live `firestoreGetDoc`); returned `staffMap` from `authorizeOwnerUser` on rejection so `/api/notifications/discord` and `resolveShopIdForUpsellRoute` reuse it without re-reading `staffAuthMap/{uid}`. | **`GET /api/auth/owner-setup-status`:** `1` REST read/hit → **`1` per cold server instance (`0` on subsequent hits)**.<br>**Staff Discord/upsell auth:** `staffAuthMap` read deduplicated (`<=1` read even for non-domain emails); RBAC 100% preserved. |
| **P1-1: Upsell Feedback Batching** | `server/upsellFeedbackStore.ts` (`recordServerFeedbackBatchWithStatus`), `server.ts` (`POST /api/upsell/feedback/batch`), `src/services/upsellFeedbackService.ts` (`FEEDBACK_BATCH_FLUSH_MS = 8000`, `visibilitychange`/`pagehide` flush, `404` fallback), `src/services/upsellFeedbackService.test.ts`, `server/serverSecurity.test.ts` | Buffered `shown`/`accepted`/`dismissed`/`removed_after_add` events into `pendingQueue` with immediate local snapshot/mirror update (`0ms` delay to live `getUpsellFeedbackAdjustment` ranking), coalescing rapid UI events over an 8s fixed window (or `50` events / tab hide) into one `POST /api/upsell/feedback/batch` with single auth resolution, single deduplicated `firestoreBatchGetDocs` ownership check, `eventId` replay deduplication, and exponential backoff retries. | **Measured 3-event sequence (`shown` + `dismissed` + `accepted`):** `3` HTTP calls (`~6–18` REST reads) → **`1` batch HTTP call** (`1` auth check + `1` `firestoreBatchGetDocs` across unique `productIds`), with `0` impact on live upsell suggestions. |

### 11.3 Historical `sales` & `saleItems` Pagination Assessment (Safety Decision)
- **What Already Exists:** `SalesPage.tsx:1682–1704` already applies windowed UI rendering pagination (`SALES_HISTORY_PAGE_SIZE`, verified by `src/pages/salesPagePaginationUi.test.tsx`), and Firestore IndexedDB `persistentLocalCache` serves unchanged historical `sales` and `saleItems` locally on warm reloads (`0` server reads for unchanged records).
- **Why Live Listeners Were Kept Complete (Not Truncated):** Direct code inspection verified that **six core features** read the complete in-memory `sales` / `saleItems` arrays from `ShopDataContext`:
  1. `ReportsPage.tsx` (`sales`, `seller_performance`, `monthly_business`, and product/category/brand reports — including custom historical date ranges and all-time COGS/profit).
  2. `AnalyticsPage.tsx` (`computeMonthlyComparison`, `computeYearlyComparison`, `buildProfitTrendSeries`, and slow/no-sales/declining SKU detection).
  3. `DashboardPage.tsx` (`computeDashboardSummary`, custom-range trends, and monthly comparisons).
  4. `GoogleSheetsSyncContext.tsx` (`buildSheetSyncPayload` exports full `Sales` and `Sale Items` tabs).
  5. `ProductsPage.tsx:1113` (`saleItems.some(...)` delete-protection guard).
  6. `ShopDataContext.tsx:1273` (completed-sales co-occurrence catch-up/reconciliation).
- **Index & Integrity Constraint:** `firestore.indexes.json` currently has **no** `(ownerUid, saleDate)` or `(ownerUid, createdAt)` composite indexes for date-bounded `sales`/`saleItems` queries. Adding a naive `limit()` or cutoff filter without both deploying new composite indexes and building an on-demand historical range fetcher across all consumers would silently under-report profit/tax/revenue reports and Google Sheets exports. Per safety constraints, live `sales`/`saleItems` listeners remain intact; **P2-1** below remains the recommended future architectural refactor when single-shop history reaches multi-year scale (`10k–50k+` invoices).

### 11.4 Verification Runs & Modeled Impact
- **Full Automated Test Suite (`npx vitest run`):** **`30` test files, `142` tests passed (0 failures)** — including all existing financial, FIFO, offline queue, packaging, staff RBAC, Discord webhook, Google Sheets, and upsell tests plus new regressions in `src/services/upsellCooccurrenceService.test.ts`, `src/services/financialTransactions.test.ts`, `src/lib/firebase.test.ts`, `src/services/startupCostOptimization.test.ts`, `src/services/upsellFeedbackService.test.ts`, and `server/serverSecurity.test.ts`.
- **Modeled Daily Impact *(Estimate based on Section 6 assumptions, not live Blaze billing logs)*:** Eliminates per-refresh startup reads (`6 + S` client reads + `1` server probe + `1` wasted co-occurrence tx write), reduces stock reduction reads from `O(N_batches)` to `O(B_active)`, reduces co-occurrence `runTransaction` writes during busy POS hours via 90s batching, eliminates duplicate staff `staffAuthMap` REST reads, and cuts per-impression upsell feedback HTTP/REST traffic by ~70–90% depending on interaction cadence.
- **Remaining Deferred Roadmap Items:** **P1-2** (`AuthContext` `adminAuthMap` callback memoization), **P1-3** (`GoogleSheetsSyncContext` skipping transient `'syncing'` status doc writes), **P1-4** (`cancelPurchase` query by `purchaseId`), **P1-5** (`PurchasesPage`/`StockAdjustmentsPage` refresh slice & template scan reuse), **P1-6** (optional `storefrontCatalog` toggle), and **P2-1 – P2-3** (archiving/tiered historical range loading, bundled default templates, server short-TTL auth cache).

---

## 12. Focused Batching Safety Audit & Verification Results (`8s` Feedback & `90s` Co-Occurrence)

A dedicated failure-mode audit and test pass verified both background batching pipelines while keeping exact batch intervals (`FEEDBACK_BATCH_FLUSH_MS = 8,000` ms, `FIRESTORE_PERSIST_DEBOUNCE_MS = 90,000` ms), security rules, permissions, document schemas, live upsell ranking, and checkout performance untouched.

### 12.1 Safety Gaps Identified & Fixed

1. **8-Second Upsell Feedback Batching (`src/services/upsellFeedbackService.ts`)**
   - **Pre-close `<4ms` drop gap:** `applyEventToSnapshot`, `saveMirror`, and `enqueuePendingFeedback` previously executed inside `setTimeout(..., 0)`. Moved local snapshot + `localStorage` queue persistence to run synchronously inside `recordUpsellFeedbackEvent` (`<0.2ms`), while keeping HTTP batch uploads strictly coalesced on the `8,000` ms timer (or `50` events).
   - **Multi-tab `localStorage` queue overwrite race:** `enqueuePendingFeedback`, `flushPendingFeedbackEvents`, and `markChunkRetry` previously overwrote the `pending` key from each tab's in-memory array. Updated queue writes and committed-chunk deletions (`removeCommittedIds`) to merge/filter against the latest `localStorage` state by `eventId`, plus added cross-tab `'storage'` synchronization so concurrent tabs never erase each other's queued events.
   - **Offline reconnect & token retry stall:** Added an `'online'` listener in `ensureLifecycleFlushListeners` (attached before offline checks in `syncFeedbackWithBackend` and `flushPendingFeedbackEvents`) and scheduled backoff retries if `getIdToken()` transiently throws or returns `null` while the queue is non-empty. Added a monotonic counter sequence to `generateFeedbackEventId()` matching `VALID_FEEDBACK_EVENT_ID_RE`.

2. **90-Second Co-Occurrence Cache Batching (`src/services/upsellCooccurrenceService.ts`)**
   - **In-flight close & premature retry drop (>5 retries):** `enqueueSaleCooccurrenceUpdate` now persists pending sale intent into `localStorage` before dispatching `POST /api/upsell/cooccurrence/update` and removes permanently invalid requests cleanly. `flushPendingCooccurrenceUpdates` now bails cleanly when `navigator.onLine === false`, and `queuePendingServerUpdate` caps backoff at `90,000` ms instead of dropping pending sales after `MAX_RETRY_ATTEMPTS = 5` during multi-minute outages.
   - **Offline/transient Firestore `90s` transaction recovery:** Updated the `'online'` listener and `persistCooccurrenceToFirestore` catch handler (for non-permission transient errors) to reschedule `scheduleFirestorePersistence` cleanly whenever `store.revision > lastFirestoreRevisionSaved`, and added supplementary `pagehide` mirror flushing.
   - **Multi-tab stale overwrite & duplicate transaction prevention:** Added `getEffectivePersistedFirestoreRevision` (re-reading `cm_upsell_fs_rev_v2_*` + `'storage'` sync across tabs), guarded `postSingleSaleUpdateToBackend` so a tab behind on `totalCompletedSales` hydrates the authoritative backend snapshot before advancing revision, and guarded `runTransaction` against overwriting a Firestore snapshot that already holds more completed sales (`existingTotal > boundedCopy.totalCompletedSales && !state.dirtyRebuild`).

### 12.2 Scenario Verification Matrix (`vitest` Automated Simulations)

| Scenario Audited | Automated Verification Outcome | Test Evidence & Assertions |
|---|---|---|
| **1. Multiple events / 4. Rapid consecutive sales (`90s`)** | **Verified (Pass)** | `upsellCooccurrenceService.test.ts` (`uses a 60-120s Firestore debounce...`), `server/upsellCooccurrenceStore.test.ts` — 3 rapid sales batch into `1` Firestore transaction with exact pair counts & duplicate `saleId` idempotency. |
| **2. Browser close/reopen before `8s` / `90s`** | **Verified (Pass)** | `upsellFeedbackService.test.ts` (`hard close without pagehide`) & `upsellCooccurrenceService.test.ts` (`closes hard immediately or before 90s`) — simulated via memory eviction (`evict*MemoryStateForTest`) with `localStorage` preserved; zero lost or duplicate events/sales on reopen. |
| **3. Internet disconnection & reconnect** | **Verified (Pass)** | Simulated via `navigator.onLine = false/true` + `'online'` event in both test suites (including multi-minute outages and closing/reopening offline) — auto-resumes with zero dropped updates. |
| **5. Multiple feedback actions (`8s`)** | **Verified (Pass)** | `upsellFeedbackService.test.ts` — rapid `shown`, `dismissed`, `accepted`, and `removed_after_add` within `8s` coalesce into `1` `/api/upsell/feedback/batch` call with unique valid `eventId`s and instant live adjustment. |
| **6. Multiple tabs (simulated)** | **Verified (Pass)** | `upsellFeedbackService.test.ts` & `upsellCooccurrenceService.test.ts` — simulated concurrent shared `localStorage` writes during in-flight POST and stale partial snapshot updates; zero clobbered counts or extra Firestore transactions. |
| **7. Retry failures (Backend & Firestore)** | **Verified (Pass)** | Simulated `503` bursts (`>5` failures), `null` auth tokens, and transient Firestore `runTransaction` errors (`unavailable`); queues stay intact until recovery. |
| **8. No unnecessary writes** | **Verified (Pass)** | `upsellCooccurrenceService.test.ts` (`fires ZERO Firestore transactions or reads on owner page refresh`) — `0` `getDoc` / `runTransaction` / updates on reload with `0` new sales. |

### 12.3 Full Verification & Honest Limitations
- **Focused suite (`5` files, `43` tests):** Passed (`upsellCooccurrenceService.test.ts`, `upsellFeedbackService.test.ts`, `useSalesAssistant.test.ts`, `server/serverSecurity.test.ts`, `server/upsellCooccurrenceStore.test.ts`).
- **Full repository test suite (`npx vitest run`):** **`30` test files, `150` tests passed (`0` failures)**.
- **Test-Environment Boundaries & Remaining Risks:**
  - All automated tests ran in **Vitest (`jsdom` + Node)** with mocked Firebase (`fsMock`), mocked HTTP `fetch`, fake timers, and simulated single-process multi-tab `localStorage`/`evict*MemoryStateForTest` — **not** across multiple live Chromium browser tabs or a live Firestore Emulator (`java` unavailable).
  - **Residual Architectural Risks (By Design / Browser Limits):** `localStorage` quota exhaustion or Safari/private browsing storage blocking prevents cross-reload persistence; rapid simultaneous writes within the same millisecond in `localStorage` have no native browser cross-tab lock (`navigator.locks`) beyond same-origin server deduplication by `saleId` / `eventId`; and Cloud Run backend `.caremart-cache` files remain ephemeral across container restarts (mitigated by Firestore `upsellCache/cooccurrence_v2` recovery and Owner login backfill).

