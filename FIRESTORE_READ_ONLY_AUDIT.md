# Firestore Read-Only Audit Report

**Scope:** Read-only audit of Firestore queries/listeners, `firestore.rules`, `firestore.indexes.json`, and checkout/order transaction paths, preserving compatibility with the companion `Website-for-Care-Mart` storefront app.

---

## High Risk

### 1. [Reads / Startup] Dashboard & Expenses auto-load historical windows on mount, bypassing the 7-day hot window
- **Locations:** `src/App.tsx:250`, `src/pages/DashboardPage.tsx:103,128-150`, `src/pages/ExpensesPage.tsx:273-282`, `src/services/ledgerQueryService.ts:17`
- **Issue:** While `ShopDataContext` restricts live listeners to `GROUP2_HOT_WINDOW_DAYS = 7`, the app opens directly onto `DashboardPage` (`activeSection = 'dashboard'`), whose default `fromDate` is 30 days (`today - 29d`). On mount, `DashboardPage` computes a 60-day lookback (`minStart`) and calls `ensureDateRangeLoaded(minStart, toDate, ['sales', 'saleItems', 'expenses', 'salesReturns'])` via `getDocs` (in-memory range cache resets on every page reload). If `stockAdjustmentsHasMore` is true (>10 docs), `DashboardPage.tsx:128-134` also triggers `ensureAllStockAdjustmentsLoaded()`, scanning all `stockAdjustments`. Similarly, `ExpensesPage.tsx:273-282` fetches 6 months of `expenses` via `getDocs` on mount.
- **Estimated Impact:** **~5,000–35,000+ document reads per owner startup/refresh** on active shops (mostly `saleItems`, typically 3–10× `sales` volume), largely negating the 7-day live-window reduction.

### 2. [Reads / Startup & POS Sales] Owner startup runs ~49+ aggregates/probes, and every POS checkout re-fires 27 server aggregations
- **Locations:** `src/contexts/ShopDataContext.tsx:1691-1697,2930-3075,3218-3229`, `src/services/ledgerQueryService.ts:333-349,432-586`, `src/services/historyPaginationService.ts:293-362`
- **Issue:**
  - On every owner bootstrap, `ShopDataContext` runs: `fetchShopLifetimeKPIs` (**27** `getAggregateFromServer` queries + full `fetchAllStockAdjustmentsForExport` paginated read when `stockAdjustments > 10`), `verifyCollectionDateCompleteness` (**12** `getCountFromServer` queries), and **10** `probeOlderExists` / `probeExhaustedCreditsExists` `limit(1)` queries (~49+ queries total).
  - After every live change to `liveSales`, `liveSaleItems`, `livePurchases`, `liveExpenses`, `liveCustomerPayments`, etc., `ShopDataContext.tsx:3218-3229` schedules `refreshLifetimeKPIs()` 800ms later—re-running all **27** `getAggregateFromServer` queries across lifetime/yearly/monthly windows after **every single POS sale or purchase**.
- **Estimated Impact:** Firestore bills aggregations at **1 read per 1,000 index entries scanned (min 1 per query)**. At 200 sales/day with 15k `sales` and 50k `saleItems`, this generates **5,400+ aggregate queries/day per open owner session** (~100–250+ billed read units per checkout).

### 3. [Security / Storefront] Unauthenticated callers can deplete `storefrontCatalog` stock without creating an order
- **Locations:** `firestore.rules:2394-2416`
- **Issue:** `storefrontCatalog/{productId}` `allow update` permits any unauthenticated client (`request.auth == null`) to decrement `currentStock` all the way to `0` (`incoming().currentStock < existing().currentStock && incoming().currentStock >= 0`) without verifying a companion `websiteOrders` write (`existsAfter(...)` is not checked).
- **Estimated Impact:** High availability/DoS risk — any unauthenticated script can set `currentStock = 0` across all active storefront products on `Website-for-Care-Mart`. *(Note: Fixing this safely requires either an atomic backend/Cloud Function order endpoint or deterministic order-ID binding so existing `Website-for-Care-Mart` checkout stays compatible.)*

### 4. [Security / Storefront] Unauthenticated `websiteOrders` allow arbitrary `unitPrice` and are confirmed at order price
- **Locations:** `firestore.rules:1245-1272,1296-1314,2429-2434,2512-2519`, `src/services/websiteOrderService.ts:623-629`, `src/services/saleLedgerService.ts:184-202,240`, `src/utils/packaging.ts:734-818`
- **Issue:**
  - `isValidWebsiteOrderItemDoc` checks `unitPrice >= 0` and arithmetic consistency (`lineTotal ≈ unitPrice * quantity`, `subtotal + deliveryFee ≈ totalAmount`), but does **not** verify `unitPrice` against `storefrontCatalog/{productId}.salePrice`.
  - When an owner confirms the order (`confirmWebsiteOrder`), `websiteOrderService.ts:628` passes `salePricePerUnit: item.unitPrice` into `stageValidatedSaleLedgerWrites`. Because `recordedByRole` is `'website'` (retail), `assertSaleLineValidForSaleType` validates unit enablement and quantity, **not** retail price equality (`lineTotal = unitQuantity * line.salePricePerUnit`).
- **Estimated Impact:** Unauthenticated callers can submit forged orders with tampered low prices (e.g., PKR 1), and unless manually spotted before clicking Confirm, the POS sale and inventory COGS/profit ledger book the tampered price.

### 5. [Writes & Reads / Checkout] Post-sale `scheduleCatalogProjectionSync` reads products and writes both `staffCatalog` and `storefrontCatalog` unconditionally
- **Locations:** `src/services/salesService.ts:624`, `src/services/purchasesService.ts:500`, `src/services/websiteOrderService.ts:786`, `src/services/catalogProjectionService.ts:220-255,483-550,563-595,762-788`
- **Issue:** Every `createSale`, `createPurchase`, and `confirmWebsiteOrder` triggers `scheduleCatalogProjectionSync(uid, involvedPids)` **without** passing `preloadedProducts`. It re-reads each sold `products/{pid}` doc via `fetchProductsMapByIds`, resolves pending reservations (querying `websiteOrders` + subcollection `items` if any pending order hasn't loaded items yet), and writes **both** `staffCatalog/{pid}` and `storefrontCatalog/{pid}` when enabled (`getStorefrontCatalogEnabled` defaults to `true` unless `probeStorefrontCatalogEnabled` explicitly detects empty `storefrontCatalog` with existing products).
- **Estimated Impact:** Adds **1–3+ extra reads and 2 extra document writes per sold SKU** on every POS checkout, even in single-owner shops with zero active staff (`allowedStaffUids.length === 0`) or unused storefront.

---

## Medium Risk

### 6. [Reads / Startup] Unbounded live `onSnapshot` listeners on growing collections
- **Locations:** `src/contexts/ShopDataContext.tsx:1256-1263,1277-1282,1308-1313,1417-1420,1426-1435`
- **Issue:** Owner startup attaches `onSnapshot` with no `limit()` on `products`, `productTemplates`, `customers`, `suppliers`, `inventoryBatches` (`status == 'active'`), `openCreditSales` (`balanceDue > 0`), `unpaidPurchases` (`balanceDue > 0`), and active `websiteOrders`. Although `persistentLocalCache` (`src/lib/firebase.ts:135`) and `localStorage` warm-start reduce repeat network traffic on an unchanged client, any cold device/session, cache eviction, or long-running shop with hundreds of `customers`/`products` or aging unpaid credit invoices downloads and watches every matching doc on startup.
- **Estimated Impact:** Scales linearly (**O(N)** reads on cold start and re-syncs) as `products`, `customers`, and historical unpaid invoices accumulate.

### 7. [Security / Staff] `staffCatalog` allows active staff to decrement stock without proving a `staffSales` write; `allow list` omits active-status check
- **Locations:** `firestore.rules:1568-1615`
- **Issue:**
  - `staffCatalog/{productId}` `allow update` (`1595-1601`) lets any `staffCanAddSales` user reduce `currentStock` down to `0` without requiring an accompanying `staffSales` creation (`existsAfter` / `getAfter` is not checked).
  - `staffCatalog` (`1574-1575`) and `staffSales` (`1613-1614`) `allow list` intentionally omit `isActiveStaffOf(shopId)` (to avoid `get()` in `list`), allowing a newly deactivated staff user with an active Auth token to continue listing their historical `staffSales` (or `staffCatalog` until removed from `allowedStaffUids`).
- **Estimated Impact:** Moderate internal abuse / stale-session exposure window until staff token expires or `allowedStaffUids` is pruned (owner `products.currentStock` is unaffected since staff cannot write `products`).

### 8. [Reads / Confirm Order & Checkout] Redundant reads in `confirmWebsiteOrder` and non-cached `createSale` seller lookups
- **Locations:** `src/services/websiteOrderService.ts:618,646,665-684`, `src/services/salesService.ts:240-290`
- **Issue:**
  - `confirmWebsiteOrder` runs `fetchWebsiteOrderItems` (`getDocs` on `websiteOrders/{orderId}/items`), then inside `runTransaction` calls `tx.get` on **every** `/items/{iid}` doc (`subItemIds.map(...)`, L667-669) solely to verify existence, even though `firestore.rules:2520` forbids updates/deletes on `/items/{itemId}` (items are immutable).
  - `createSale` falls back to 1 `getDoc` (`settings/general` if `displayName` is empty, L272) or 2 `getDoc`s (`adminAuthMap` + `adminMembers` for secondary admins, L246-251) whenever `options.recordedBy` is incomplete. (`SalesPage.tsx:1855-1903` avoids this by passing `recordedBy`, `expectedStockByProduct`, and `activeBatchIds`, so only direct/fallback callers pay the penalty.)
- **Estimated Impact:** `1 + N` extra reads per website order confirmation; `1–2` extra reads per fallback `createSale` call.

---

## Low Risk

### 9. [Writes / Checkout] `upsellCache/cooccurrence_v2` runs a read-modify-write transaction after sales
- **Locations:** `src/services/salesService.ts:616`, `src/services/websiteOrderService.ts:778`, `src/services/upsellCooccurrenceService.ts:650-691`, `src/contexts/ShopDataContext.tsx:3500-3634`
- **Issue:** Incremental checkout/reconcile updates enqueue co-occurrence persistence to `shops/{shopId}/upsellCache/cooccurrence_v2` via `runTransaction` (`tx.get` + `tx.set`/`tx.update`), throttled on a 90-second timer. Document size stays bounded (`MAX_PROCESSED_SALE_IDS`), keeping overhead small, though unnecessary if a shop does not use upsell suggestions.
- **Estimated Impact:** Low (<1% of daily reads/writes; max 1 tx read + 1 tx write per 90s burst).

### 10. [Security / Bootstrap] `gateSecret()` and `appState/ownerSetup` visibility
- **Locations:** `firestore.rules:56-58,1332-1363`
- **Issue:** `gateSecret()` (`'cm_gate_'`) is embedded in `firestore.rules` and `appState/ownerSetup` allows unauthenticated `get`. Once `appState/ownerSetup` is created at initial shop setup, `allow create` on `appState/ownerSetup` and `admins` (`isOwnerSetupAuthorizedFor`) locks permanently to that single owner UID, so impact on live shops is negligible; only relevant during initial provisioning of an uninitialized project.
- **Estimated Impact:** Negligible post-setup; low pre-setup race risk.

---

## Composite Index Verification (`firestore.indexes.json`)
- **Result: 0 missing composite indexes found** across all active `query(...)` calls in `src/`.
- Verified coverage for all compound equality, inequality, `in`, `array-contains`, and `orderBy` queries across `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenses`, `inventoryBatches`, `customerPayments`, `customerCredits`, `supplierCredits`, `salesReturns`, `purchaseReturns`, `ownerWithdrawals`, `stockAdjustments`, `stockMovements`, `websiteOrders`, `staffCatalog`, `staffSales`, `storefrontCatalog`, `products`, `productTemplates`, and `customers`.
- `where('ownerUid', '==', shopId)` combined with `where(documentId(), 'in', chunk)` (`ledgerQueryService.ts:1515`, `catalogProjectionService.ts:587`, `backupRestoreService.ts:2215`) is served by Firestore's built-in `(ownerUid, __name__)` single-field index and does not throw runtime index errors.
