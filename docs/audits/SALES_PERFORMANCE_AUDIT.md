# Real-World Mobile Sales Save Performance Audit

**Audit Scope:** Owner/Admin POS checkout flow (`SalesPage.tsx` -> `createSale()` -> Firestore Transaction + Rules -> `ShopDataContext.tsx` / `GoogleSheetsSyncContext.tsx` / Background Services)  
**Target Environment:** Real mobile phone over cellular/shop Wi-Fi using Firebase Web SDK (`persistentLocalCache` + `experimentalAutoDetectLongPolling: true`)  
**Status:** **Implemented & Verified (`P1–P5` + `window.__cmPerf.getSalesSaveBreakdown()`)** — zero changes to business logic, FIFO costing, stock rules, or `firestore.rules`.

---

## 1. Executive Summary

Saving a sale on a real mobile phone feels slow not because of one isolated delay, but because **every checkout triggers a synchronous network waterfall followed by a heavy post-commit cascade across 23 full-collection listeners, two secondary Firestore batch writes, `localStorage` JSON serialization, and full-history React re-renders**:

1. **Blocking Pre-Transaction Batch Scan (`createSale()`):** Even though `SalesPage.tsx` already passes live `activeBatchIds` from `ShopDataContext`, `fetchCandidateActiveBatchIds()` (`src/services/shopService.ts:2518–2556`) **unconditionally runs chunked `getDocs` queries (`where('status', '==', 'active')`) before `runTransaction`**, fetching **all** active batches across every sold SKU.
2. **All-Batch Transaction Read Locks (`runTransaction`):** `createSale()` (`src/services/shopService.ts:2922–2927`) issues `tx.get()` locks for **every active batch of every sold product**, even when the oldest 1 FIFO batch already satisfies the sold quantity (`remainingBaseQty >= reqBase`). On a mature shop where fast-moving SKUs have `B` active batches (`5–20+`), both the pre-tx `getDocs` payload and the `tx.get()` lock count scale as `P × B`.
3. **2L + P + M + 2 Atomic Document Writes + Rule Evaluation:** A `10`-line sale (10 SKUs, 1 batch each) atomically writes **`42` documents** (`10 saleItems + 10 stockMovements + 10 products + 10 inventoryBatches + 1 sale + 1 auditLog`). On mobile long-polling / IndexedDB cache + server-side security rule checks, commit + local cache flush latency scales steeply with line count `L`.
4. **Post-Commit Listener & Secondary Write Storm (`ShopDataContext.tsx`):** As soon as `createSale` commits, **6 separate collection listeners** (`products`, `sales`, `saleItems`, `inventoryBatches`, `stockMovements`, `auditLogs`) fire asynchronously across **23 unbounded full-collection subscriptions** (`ShopDataContext.tsx:453–558`). Because `products.currentStock` changed, `ShopDataContext` immediately runs **two more Firestore `writeBatch().commit()` calls** (`syncStaffCatalogDocuments` and `syncStorefrontCatalogDocuments`), `JSON.stringify`s the entire catalog to `localStorage` (`saveCachedOwnerCatalog`), rebuilds TF-IDF vectors (`scheduleCatalogIntelligenceBuild`), scans full history for co-occurrence (`syncCooccurrenceWithBackend`), and triggers `GoogleSheetsSyncContext` full-snapshot diffing.
5. **Unbounded `O(N)` UI & History Re-render (`SalesPage.tsx`):** Every post-sale snapshot forces `SalesPage` to recompute totals, groupings, and frequent-activity rankings over **all historical `sales` and `saleItems`**, and `filteredSales` mounts **every historical row twice in the DOM** (both mobile card list and desktop table, toggled only via CSS `md:hidden` / `hidden md:block`).

---

## 2. Exact Network Document Read / Write Budget per Checkout

Let:
- **`L`** = merged distinct `(productId, unitName)` cart lines
- **`P`** = distinct products (`P ≤ L`)
- **`B`** = average active batches (`status == 'active' && remainingBaseQty > 0`) per sold product
- **`M`** = batches actually touched by FIFO (`1 ≤ M ≤ P × B`, usually `M ≈ P` for single-unit/small-qty retail bills)

### A. Blocking Path Inside `await createSale(...)` (`src/services/shopService.ts:2821–3019`)

| Step | Network Operation | Documents Read | Documents Written | Notes |
|---|---|---|---|---|
| 1 | Optional seller identity lookup (`shopService.ts:2850–2897`) | `0–2` (`getDoc`) | `0` | Skipped when `SalesPage` passes non-empty `options.recordedBy`; `1–2` `getDoc` reads if caller omits `recordedBy` (`adminAuthMap` + `adminMembers` or `settings/general`). |
| 2 | `fetchCandidateActiveBatchIds` (`shopService.ts:2518–2556`) | `P × B` across `ceil(P / 30)` `getDocs` queries | `0` | **Always runs** even when `options.activeBatchIds` is supplied! Fetches every active batch for every sold SKU. |
| 3 | `runTransaction` Phase 1 reads (`shopService.ts:2924–2927`) | `P + (P × B)` per attempt (`× retries`) | `0` | `Promise.all` of `P` `products` reads + `P × B` `inventoryBatches` reads. Multiplied if OCC aborts & retries (up to 5 attempts). |
| 4 | `runTransaction` Phase 2 staged commit (`shopService.ts:2688–2798`) | `0` (server rule checks use cached `admins`/`shops`/`adminMembers` reads) | `2L + P + M + 2` | `L` `saleItems` + `L` `stockMovements` + `P` `products` + `M` `inventoryBatches` + `1` `sales` + `1` `auditLogs` (hard limit: `500`). |
| **Total Blocking** | **`1 + txAttempts` round-trip phases** | **`2(P × B) + P` (+ `0–2` seller)** | **`2L + P + M + 2`** | Every `tx.get` doc is read **twice** overall: once in `getDocs` pre-query, once in `tx.get`. |

### B. Concrete Checkout Scenarios (Assuming `B = 4` active batches/SKU, `M = P`, 0 retries)

| Scenario | Pre-Tx `getDocs` Reads | Tx `tx.get` Reads | Total Docs Read (Blocking) | Total Docs Written (Blocking Tx) | Post-Commit Cascade Writes (`staffCatalog` + `storefrontCatalog`) |
|---|---|---|---|---|---|
| **1-item sale** (`L=1, P=1`) | 4 batches | 1 prod + 4 batches = 5 | **9 reads** | **6 writes** | Up to `2` extra doc writes (`1 staffCatalog` + `1 storefrontCatalog`) |
| **10-item sale** (`L=10, P=10`) | 40 batches | 10 prod + 40 batches = 50 | **90 reads** | **42 writes** | Up to `20` extra doc writes (`10 staffCatalog` + `10 storefrontCatalog`) |
| **50-item sale** (`L=50, P=50`) | 200 batches (2 chunk queries) | 50 prod + 200 batches = 250 | **450 reads** | **202 writes** | Up to `100` extra doc writes (`50 staffCatalog` + `50 storefrontCatalog`) |

> **Impact of Mature Batch Accumulation:** If a fast-moving SKU accumulates `B = 15` active batches from small restocks, a **10-item bill** jumps from `90` reads to **`310` document reads** (`150` in `getDocs` + `160` in `tx.get`), even though FIFO only needs the oldest `1` batch per product (`20` tx reads total, `0` pre-tx `getDocs` reads in the fast path).

---

## 3. Detailed Findings by Investigation Area

### Investigation 1 & 2: `createSale()` Queries, Batch Reads, FIFO Optimization Safety

**Locations inspected:**
- `src/services/shopService.ts`: `normalizeAndMergeSaleLines` (`2475–2516`), `fetchCandidateActiveBatchIds` (`2518–2556`), `stageValidatedSaleLedgerWrites` (`2579–2819`), `createSale` (`2821–3019`).
- `src/utils/packaging.ts`: `allocateFifoFromBatches` (`739–809`).
- `firestore.indexes.json`: `83–100`.

**Root causes in `createSale()`:**
1. **Duplicate / Unbounded Pre-Query:** `SalesPage.tsx:580–587` already filters `inventoryBatches` from live `ShopDataContext` (`activeBatchIds`) and passes them as `options.activeBatchIds`. Inside `createSale()`, `fetchCandidateActiveBatchIds` (`shopService.ts:2518–2556`) unions `hintBatchIds` with an **unfiltered, unordered** `getDocs(query(..., where('productId', 'in', chunk), where('status', '==', 'active')))`.
   - It **always** incurs at least `ceil(P / 30)` sequential network round-trips *before* `runTransaction` can even start (`120–600ms+` on mobile cellular).
   - It fetches **all** active batches for every SKU in the bill, regardless of how small `baseQuantity` is.
   - Note also `firestore.indexes.json:83–100` has `(ownerUid, productId, status)` and `(ownerUid, status, purchaseDate)`, **not** `(ownerUid, productId, status, purchaseDate)`. So server-side `orderBy('purchaseDate')` + `limit()` per SKU is not supported without a new index.
2. **All-Batch Locking in `runTransaction`:** `shopService.ts:2924–2927` calls `tx.get(inventoryBatches/{batchId})` for **every** ID returned by `fetchCandidateActiveBatchIds`. Because `batchIdSet` includes every active batch for each sold SKU, Firestore locks and transfers all `P × B` batch documents inside the transaction and re-reads all of them on any optimistic concurrency conflict (OCC retry).
3. **Unavoidable Required Writes:** `2L + P + M + 2` writes per bill (`saleItems`, `stockMovements`, `products`, `inventoryBatches`, `sales`, `auditLogs`) are all required business/audit ledger records and **must remain atomic in a single transaction**.

#### Safe Optimization Without Changing FIFO, COGS, or Stock Accuracy

We can eliminate **100% of pre-transaction `getDocs` round-trips** in the normal case AND shrink `inventoryBatches` `tx.get` locks from `P × B` down to **only the minimal FIFO prefix needed (`≈ P`)** using a **Minimal FIFO Prefix + Transaction Safety-Verify Fallback**:

1. **Client-Side Minimal FIFO Prefix Selection (`SalesPage.tsx` / `shopService.ts`):**
   - Instead of passing *all* active batches for involved products, group `inventoryBatches` (already live in `ShopDataContext`) by `productId`, sort each SKU's active batches with the **exact same comparator as `allocateFifoFromBatches`** (`purchaseDate ASC`, then `createdAt` `tsMillis ASC` — see `src/utils/packaging.ts:757–761`), and take **only the oldest prefix** whose `remainingBaseQty` sum reaches `requestedBaseQty` (e.g., if Batch #1 has `50` left and customer buys `2`, select **only Batch #1** — `1` doc instead of `15`).
2. **Zero-Staleness Concurrency & Back-Dated Purchase Guard Inside `runTransaction`:**
   - Pass `{ prefixBatchIds, expectedStockByProduct }` (from the live `ShopDataContext` snapshot) to `createSale()`.
   - On **Attempt 1**, skip `fetchCandidateActiveBatchIds()` completely and execute `runTransaction` reading only `involvedPids` + `prefixBatchIds`.
   - Inside `runTransaction`, **before** staging writes, verify per product `pid`:
     1. **Did `product.currentStock` change since the client snapshot?** (`txProd.currentStock !== expectedStockByProduct[pid]`). A concurrent purchase (including a back-dated purchase with an older `purchaseDate`), stock adjustment, or concurrent sale modifies `products/{pid}.currentStock` atomically in the same transaction.
     2. **Was an allocated batch concurrently depleted?** Check whether the locked prefix batches still have `sum(remainingBaseQty) >= reqBase` whenever the product had enough stock to cover `reqBase` from batches (`expectedBatchedCover >= reqBase` -> `txPrefixAvail < reqBase`).
   - If **either** check detects a mismatch (rare race condition), abort cleanly with an internal `RETRY_FULL_BATCHES` sentinel, call `fetchCandidateActiveBatchIds(uid, involvedPids)` once to fetch all active batches from server, and re-run `runTransaction`.
   - **Correctness Proof:** When `products/{pid}.currentStock` is unchanged from the live snapshot *and* the oldest-sorted active batches in the prefix still sum to `>= reqBase`, no newer batch can precede the locked prefix unless a concurrent write ran (which mutates `currentStock` or batch `remainingBaseQty`), so `allocateFifoFromBatches()` produces the **bit-for-bit identical** batch allocations, COGS, `lineProfit`, and `remainingBaseQty` while cutting blocking network round-trips by `1` RTT and batch `tx.get` reads by `70–90%` in mature shops.

---

### Investigation 3: `SalesPage.tsx` Unnecessary Work Before & After Save

**Locations inspected:** `src/pages/SalesPage.tsx:125–240, 294–357, 463–635, 795–831, 1264–1451`; `src/hooks/useSalesAssistant.ts:88–120, 269–289, 528–543`; `src/utils/sellerAttribution.ts:107–145`.

**Before Save (During Cart Entry & `handleSaveSale` Submission):**
1. **Linear `inventoryBatches.filter` scan on Save (`SalesPage.tsx:580–587`):** Scans every batch in the entire shop (`O(totalBatches)`) on save instead of maintaining a `batchesByProductId` map or taking only the minimal FIFO prefix.
2. **`resolveCurrentAdminSeller` scans `sales` (`SalesPage.tsx:589–595` -> `sellerAttribution.ts:81–91`):** Only if `settings.ownerName` and `user.displayName` are generic/missing, `sales.find(...)` scans historical sales.
3. **`searchableItems` / `allowedUnitsByProductId` (`SalesPage.tsx:172–191`):** Whenever `products` updates (including right after a sale commits and `currentStock` decrements), `mapProductsToSearchable()` runs across **all** active products (`O(products × avgWords)`), allocating new search index strings and template lookup maps even though only `currentStock` changed. `useSalesAssistant` (`src/hooks/useSalesAssistant.ts:88–115`) also loops `catalog.map(...)` and `effectiveCatalog` map rebuilds.

**After Save (Blocking Responsiveness of UI Reset / Next Bill):**
1. **`setSubmitting(false)` waits for everything in `try` (`SalesPage.tsx:601–634`), while state resets (`setRows([])`, `notifyAssistantSaleSaved()`) trigger immediate `useSalesAssistant` + `SalesPage` re-renders.**
2. **Unbounded `O(sales + saleItems)` Recomputations on Every Sale (`SalesPage.tsx`):**
   - `salesTotals` (`lines 226–239`): loops over **every `Sale` ever recorded** to compute today/month/year totals.
   - `saleItemsBySaleId` (`lines 215–223`): rebuilds a `Map<string, SaleItem[]>` over **all historical `saleItems`**.
   - `frequentHistoryProductIds` (`lines 163–166`) & `frequentHistoryStaffIds` (`lines 167–170`): `computeTopActivityValues()` counts frequencies over **all `saleItems` and all `sales`** on every single sale!
   - `historyStaffOptions` (`lines 149–161`): `buildSellerFilterOptions()` scans **all `sales`** (`sellerAttribution.ts:266, 289, 301`) on every `sales` update.
   - `historyProductOptions` (`lines 125–139`): re-runs `formatStockBreakdown()` over **all `products`** when any 1 product's `currentStock` changes.
3. **Double DOM Rendering of Full Sales History (`SalesPage.tsx:1264–1451`):**
   - `filteredSales` has **no pagination or windowing** (`filteredSales.slice(0, limit)`).
   - Worse, `SalesPage` renders **all `filteredSales`** inside `<div className="md:hidden">` (`lines 1264–1359`) **AND** renders **all `filteredSales`** again inside `<div className="hidden md:block">` (`lines 1362–1451`)! On mobile, the desktop table DOM nodes (11 `<td>` cells per row + Lucide icons + formatted currency strings) are **still mounted and updated in memory on every keystroke and after every sale**, doubling reconciliation cost!

---

### Investigation 4: `ShopDataContext.tsx` (23 Listeners, Full Subscriptions & Post-Sale Cascade)

**Locations inspected:** `src/contexts/ShopDataContext.tsx:452–1030`; `src/services/staffService.ts:142–234`; `src/services/websiteOrderService.ts:419–481`; `src/contexts/GoogleSheetsSyncContext.tsx:66–208, 1291–1333`.

1. **23 Unbounded Full-Collection Owner Listeners (`ShopDataContext.tsx:452–558`):**
   - Subscribes to `settings/general` plus **22 full collections** (`categories`, `brands`, `suppliers`, `products`, `productTemplates`, `sales`, `saleItems`, `purchases`, `purchaseItems`, `expenseCategories`, `expenses`, `stockMovements`, `stockAdjustments`, `inventoryBatches`, `auditLogs`, `backups`, `staff`, `adminMembers`, `staffCatalog`, `staffSales`, `storefrontCatalog`, `websiteOrders`), **all without `limit()` or date bounds**.
   - Plus **dynamic subcollection listeners** (`lines 576–661`) for **every** document in `websiteOrders` (`/websiteOrders/{orderId}/items`), even completed/cancelled historical orders!
2. **Post-Sale Rerender & Write Amplification Cascade:**
   When a single `createSale` commits on mobile, here is the exact chain reaction fired immediately afterward:
   - **Wave 1 (6 `onSnapshot` deliveries -> up to 6 Context Re-renders):** `products`, `sales`, `saleItems`, `inventoryBatches`, `stockMovements`, and `auditLogs` snapshots arrive asynchronously across the WebChannel/long-polling stream. Each `setter(...)` creates a new array reference, invalidating `ShopDataContext`'s provider value and re-rendering `App` + `SalesPage`.
   - **Wave 2 (`syncStaffCatalogDocuments`, `ShopDataContext.tsx:730–773` -> `staffService.ts:142–234`):** Triggered immediately when `products` updates. Builds full string signatures across all `products` and `staffCatalog` (including `JSON.stringify(packagingUnits)` per product), then executes a **second Firestore `batch.commit()`** updating `staffCatalog/{pid}` for every sold product (which causes **another local + server `staffCatalog` `onSnapshot`** delivery = 1–2 more Context re-renders, even when no staff view is active on this device!). *Note:* when `staffMembers.length === 0 && staffCatalog.length === 0` it short-circuits, but any shop with staff triggers this on every single sale.
   - **Wave 3 (`syncStorefrontCatalogDocuments`, `ShopDataContext.tsx:788–837` -> `websiteOrderService.ts:419–481`):** Triggered immediately when `products` updates **even if the shop doesn't actively use the public storefront or stock didn't cross a reservation threshold**, scanning all `products`, all pending `websiteOrders`, and all `storefrontCatalog`, then executing a **third Firestore `batch.commit()`** updating `storefrontCatalog/{pid}` for every sold product (producing yet another `storefrontCatalog` `onSnapshot` local + server delivery = 1–2 more Context re-renders!).
   - **Wave 4 (`saveCachedOwnerCatalog`, `ShopDataContext.tsx:694–714`):** 350ms after `products` updates, serializes `categories`, `brands`, `products`, and `productTemplates` via synchronous `JSON.stringify` into `localStorage` on the UI thread (freezing mobile JS for 15–80ms+ as catalog reaches 500–2,000+ products/templates).
   - **Wave 5 (`scheduleCatalogIntelligenceBuild`, `ShopDataContext.tsx:1002–1017`):** Triggered by `products` change; runs `mapProductsToSearchable(products, ...)` over the whole catalog and schedules TF-IDF fingerprint checks even though only `currentStock` changed.
   - **Wave 6 (`syncCooccurrenceWithBackend`, `ShopDataContext.tsx:907–999`):** Triggered by `sales`/`saleItems` change; loops all `saleItems` (`O(M)`) + all `sales` (`O(N)`) + `staffSales`, hashes them, and 80ms later runs HTTP `GET /api/upsell/cooccurrence` + `GET /api/upsell/feedback` (redundant right after `enqueueSaleCooccurrenceUpdate` just incremented that exact sale!), and potentially fires a Firestore `runTransaction` on `upsellCache/cooccurrence_v2` (`upsellCooccurrenceService.ts:1045`).
   - **Wave 7 (`GoogleSheetsSyncContext`, `GoogleSheetsSyncContext.tsx:1291–1333`):** `computeSignaturesIncremental` hashes `products`, `sales`, `saleItems`, `stockMovements` via `setTimeout(0)` and schedules `executeSync` 1800ms later (`buildSheetSyncPayload` across all rows + `POST /api/admin/sheets/sync`).

---

### Investigation 5: Firestore Security Rules (`firestore.rules`) Cost Analysis

**Locations inspected:** `firestore.rules:60–101` (`isOwner`, `isAddedAdminOf`, `shopExists`), `423–470` (`isValidProduct`), `516–586` (`isValidSale`, `isValidSaleItem`), `678–708` (`isValidStockMovement`), `737–774` (`isValidInventoryBatch`, `isValidAuditLog`), `1386–1655`.

**Findings (Security preserved 100% — zero rule relaxation proposed):**
1. **`isOwner(shopId)` Lookup Cost (`firestore.rules:60–90`):**
   - Primary owner (`request.auth.uid == shopId`): evaluates `isNotStaffAccount` (`!exists(staffAuthMap)` = 1 doc) + `isAuthorizedAdminDoc` (`exists/get(admins/uid)` = 1 doc) + `shopExists` (`exists(shops/shopId)` = 1 doc) = **3 unique document lookups** per rule evaluation (Firestore caches `exists`/`get` per document path within a single write/transaction rules evaluation, and primary owner + added admin have strict 10-call limits per doc / 20 per multi-doc batch).
   - Added admin (`isAddedAdminOf(shopId)`): `staffAuthMap` + `adminAuthMap` + `adminMembers` + `shopExists` = **4 unique document lookups**.
2. **Transaction Multi-Document Evaluation (`42` writes on a 10-line bill, `202` writes on a 50-line bill):**
   - Every single written document runs full schema validation:
     - `isValidProduct` (`lines 423–470`) checks 21 `hasAll` keys + 31 `hasOnly` keys + optional fields + `packagingUnits` check + **4 separate `diff(existing()).affectedKeys().hasOnly(...)` checks** (`lines 1403–1420`) on every product update.
     - `isValidSaleItem` (`lines 547–586`) checks 18 `hasAll` + 26 `hasOnly` + regexes (`isValidId`, `isValidDateStr`).
     - `isValidStockMovement` (`lines 678–708`) checks 11 `hasAll` + 15 `hasOnly` + 11-item enum list + regexes.
     - `isValidInventoryBatch` (`lines 737–763` + `1617–1631`) checks 15 `hasAll` + 15 `hasOnly` + immutability checks + `affectedKeys`.
   - **Assessment:** Security rules are **not** the primary cause of slow 1–15 item mobile saves (per-write expression count is well under Firestore's 1,000-expression limit and document `get`/`exists` calls are deduplicated per path on the backend). The main rules-related cost is **amplification from unnecessary writes**: reducing secondary post-sale `staffCatalog` / `storefrontCatalog` batch commits (or skipping unchanged products) and avoiding writing redundant updates eliminates unnecessary rule evaluations automatically **without touching or weakening `firestore.rules`**.

---

### Investigation 6: Blocking Checkout Time vs. Background Tasks

| Task / Service | Trigger Location | Blocks `handleSaveSale` / `createSale`? | Competes for Mobile CPU / Network Immediately After Save? |
|---|---|---|---|
| Seller identity `getDoc` (`adminAuthMap`/`settings`) | `shopService.ts:2850–2897` | **Yes** (only if `options.recordedBy` missing) | No (pre-tx) |
| `fetchCandidateActiveBatchIds` (`getDocs`) | `shopService.ts:2909–2913` | **Yes — ALWAYS** (`1` RTT + `P×B` docs) | No |
| `runTransaction` (reads + OCC + commit) | `shopService.ts:2922–2969` | **Yes — core atomic commit** | Local IndexedDB cache update runs on commit |
| **Discord Notification** (`notifyDiscordTransaction`) | `shopService.ts:2972` -> `discordNotificationService.ts` | **No** (`void`, queued in `localStorage` + async `fetch`) | **Mild** (`getIdToken()` + 1 HTTP `POST /api/notifications/discord` in background) |
| **Google Sheets Queue Enqueue** (`enqueueSheetsBackgroundTask`) | `shopService.ts:2980` -> `backgroundTaskQueue.ts:113` | **Synchronous `localStorage` write** (<2ms), **No network block** | **High at +1.8s** (`GoogleSheetsSyncContext.tsx:1291–1333` computes full-shop signatures + builds full-tab payload + `POST /api/admin/sheets/sync`) |
| **Recommendation / Co-occurrence** (`enqueueSaleCooccurrenceUpdate` + `ShopDataContext` backfill) | `shopService.ts:2999` + `ShopDataContext.tsx:907–999` | **No** (`setTimeout(..., 0)`) | **Medium** (scans all `sales` + `saleItems` 80ms after commit + fires `POST /update`, `GET /cooccurrence`, `GET /feedback`, + possible Firestore `upsellCache` transaction) |
| **`staffCatalog` & `storefrontCatalog` Sync** | `ShopDataContext.tsx:730–837` | **No** (triggered by `products` snapshot) | **High** (immediately fires 2 extra Firestore `writeBatch().commit()` round-trips + `JSON.stringify` signatures + 2–4 extra `onSnapshot` echoes!) |
| **Owner Catalog `localStorage` Cache & Search Intelligence** | `ShopDataContext.tsx:694–714, 1002–1017` | **No** (after commit) | **Medium–High at +350ms** (main-thread `JSON.stringify` of entire product/template catalog + TF-IDF index rebuild across all products) |

---

### Investigation 7: Why Existing Mock Benchmarks (`salesLoadBenchmark.test.ts`) Do Not Represent Real Mobile Latency

Inspected `src/services/salesLoadBenchmark.test.ts:1–890`:

1. **In-Memory `Map` Instead of Real Network + Mobile Radio (`lines 4–46, 77–357`):** Mocks `firebase/firestore` with `sim.docs = new Map()` and fixed `sleep(sim.latency.*)` (`normal: queryMs=12, txReadMs=8, txCommitMs=20`; `slow: queryMs=120, txReadMs=80, txCommitMs=180`). It omits mobile cellular handshake/tail-state wakeups, TLS/HTTP2 or `experimentalAutoDetectLongPolling: true` (`src/lib/firebase.ts:85`) polling overhead, packet loss, and payload deserialization of 40–250 Firestore protobuf/JSON documents.
2. **Zero IndexedDB Persistence Cost (`src/lib/firebase.ts:86–88`):** Production initializes `persistentLocalCache({ tabManager: persistentMultipleTabManager() })`. Mobile browser IndexedDB writes, multi-tab leader election/lease checks, and local cache query re-evaluation on every snapshot/commit are completely absent in Vitest Node.
3. **Unrealistic `B = 1` Active Batch Setup (`line 604`):** The multi-size latency benchmark (`sizes = [1..200]`) seeds `seedShopCatalog(220, 1, 2)` — only **1 active batch per product**. By contrast, even in the 3-batch test (`repeated200`: 200 rows coalesced to 15 SKUs, 3 active batches each), `getDocs` scanned `45` batch docs on top of `15 + 45 = 60` `tx.get` reads. Real retail shops with repeated restocks accumulate `5–20+` active batches per SKU, multiplying `getDocs` + `tx.get` counts and payload bytes by `5–20×`.
4. **No Real Server Transaction Execution or OCC Contention:** Mocked `tx.get` ignores server-side document lock acquisition and security-rule evaluation across `2L + P + M + 2` writes, and runs single-threaded with zero background writes (`syncStaffCatalogDocuments`, `syncStorefrontCatalogDocuments`, `reconcileStaffSaleToOwnerLedger`, or concurrent storefront/staff traffic).
5. **No React / `ShopDataContext` / Mobile DOM Cost:** `salesLoadBenchmark.test.ts` calls `createSale()` in isolation in Node — completely omitting the **6 `onSnapshot` callbacks**, **2 follow-up `writeBatch` commits**, **full-history `SalesPage` memo recomputations**, **double DOM history rendering**, and **slow mobile CPU (`4–8×` slower JS execution than desktop Node)**.

---

## 4. Proposed Temporary Dev-Only Timing & Read/Write Diagnostics (`src/utils/perfMonitor.ts`)

Per instructions (**reuse and extend `src/utils/perfMonitor.ts` / `window.__cmPerf`**, dev-only, zero business logic changes), below is the exact diagnostic instrumentation proposed once approved:

### A. Extend `src/utils/perfMonitor.ts` (`import.meta.env.DEV` Safe)
Add optional structured document-count tracking (`reads`, `writes`, `queries`, `retries`) to `PerfMetricEntry` and `getPerfSummary()`:
```ts
export interface PerfCounts {
  queries?: number;
  docsRead?: number;
  docsWritten?: number;
  txAttempts?: number;
}

export interface PerfMetricEntry {
  id: number;
  category: PerfCategory;
  name: string;
  durationMs: number;
  timestampIso: string;
  counts?: PerfCounts;
  meta?: Record<string, string | number | boolean>;
}
```
Expose `getSalesSaveBreakdown()` on `window.__cmPerf` so tapping **Save Sale** on a real phone (via USB Chrome Remote Debugging or mobile devtools) prints a single clean trace with:
1. `sales_save:client_validate_prep` (ms + `activeBatchHints` count)
2. `firebase_tx:create_sale_seller_lookup` (`sellerResolveMs`, `docsRead`)
3. `firebase_tx:create_sale_pre_batch_query` (`preQueryMs`, `queries`, `docsRead` = actual `batchSnaps` scanned)
4. `firebase_tx:create_sale_tx_reads` (`txReadsMs` per attempt, `docsRead` = `involvedPids + candidateBatchIds`)
5. `firebase_tx:create_sale_tx_commit` (`txCommitMs`, `docsWritten` = `2L + P + M + 2`, `txAttempts`)
6. `firebase_tx:create_sale_total` (`totalSaveMs`, `totalDocsRead`, `totalDocsWritten`)
7. `sales_save:ui_response_raf` (time from `createSale` resolve -> `setRows([])` -> next `requestAnimationFrame` paint)
8. `firebase_tx:post_sale_staff_catalog_sync` / `storefront_catalog_sync` (`docsWritten` in background batches)

*(Implemented in `src/utils/perfMonitor.ts`, `src/services/shopService.ts`, `src/services/staffService.ts`, `src/services/websiteOrderService.ts`, and `src/pages/SalesPage.tsx`.)*

---

## 5. Prioritized Safe Optimization Plan (No Business Logic / Security Changes)

> **All optimizations below preserve 100% identical FIFO order (`purchaseDate ASC`, `createdAt ASC`), COGS, stock math, profit, audit logs, offline fallback, and `firestore.rules` validations.**

| Priority | Target File(s) & Function(s) | Exact Change (Safe) | Expected Mobile Gain & Doc Reduction | Correctness / Safety Guarantee |
|---|---|---|---|---|
| **P1 (Highest)** | `src/services/shopService.ts` (`createSale`), `src/pages/SalesPage.tsx` (`handleSaveSale`) | **Minimal FIFO Prefix + In-Tx Safety Fallback:** Sort live `inventoryBatches` per sold SKU in exact FIFO order and pass only the minimal prefix covering `reqBase` (+ `expectedStockByProduct`). Skip `fetchCandidateActiveBatchIds()` on Attempt 1. Inside `runTransaction`, if `txProd.currentStock !== expectedStock` OR `txPrefixAvail < reqBase` (when product has enough batched stock), fall back to `fetchCandidateActiveBatchIds` and retry cleanly. | **Saves `1` full mobile RTT (`150–600ms+`)** before `runTransaction` AND reduces `inventoryBatches` reads by **`70–90%`** (e.g., 10-item sale with 10 batches/SKU drops from **210 reads -> 20 reads**). | **Mathematically identical FIFO & COGS:** Any concurrent purchase/back-dated restock/sale changes `products.currentStock` or batch `remainingBaseQty`, triggering the full-batch fallback inside `runTransaction`. |
| **P2 (High)** | `src/contexts/ShopDataContext.tsx` (`730–837`), `src/services/staffService.ts`, `src/services/websiteOrderService.ts` | **Stop Full-Scan Signature Overhead & Skip No-Op Catalog Syncs:** Replace `JSON.stringify` signature strings across all `products` on every stock change with reference/ID-level change detection (only diff the changed product docs or track changed IDs), and skip `staffCatalog`/`storefrontCatalog` sync entirely when `staffMembers.length === 0` or `storefrontCatalog` isn't initialized (`storefrontCatalog.length === 0 && !settings?.storefrontEnabled`), and debounce catalog mirror writes by `500–1000ms` so they never compete with the `onSnapshot` ack frame right after `Save Sale`. | Eliminates **2 immediate post-sale `batch.commit()` storms**, **2–4 redundant `onSnapshot` re-renders**, and `O(N)` `JSON.stringify` work during the critical 500ms after checkout. | Does not alter `staffCatalog` or `storefrontCatalog` data shape or permissions; updates still sync cleanly within 1s after checkout. |
| **P3 (High)** | `src/pages/SalesPage.tsx` (`125–240, 1264–1451`) | **Window History Rendering + Single Responsive Tree + Incremental Memos:** (a) Use `useIsDesktopViewport()` (already in `CompactSaleItemsList.tsx`) so **only 1** of the Mobile List / Desktop Table DOM trees mounts at a time; (b) Paginate/slice `filteredSales` to initial `30` rows with a `"Show more"` button; (c) Memoize `salesTotals` / `historyStaffOptions` / `searchableItems` so stock-only edits don't rebuild `searchableItems` (`_searchIdx` + template maps) unless catalog text/prices/active flags change. | Cuts post-sale main-thread React render time on mobile by **60–85%** and halves history DOM nodes (`1,000` rows -> `30` rows in 1 tree). | All filtering, totals, edit, cancel, and CSV export still operate over the full `filteredSales` dataset; only DOM display is windowed. |
| **P4 (Medium)** | `src/contexts/ShopDataContext.tsx` (`576–661, 694–714, 907–1017`) | **Defer Non-Critical Post-Sale CPU/Cache Work Off Commit Frame:** (a) Subscribe to `websiteOrders/{id}/items` **only for active `'Pending Confirmation'` orders** (fetch completed/cancelled order items on-demand if inspected); (b) Increase `saveCachedOwnerCatalog` debounce (`350ms` -> `2000ms` + `requestIdleCallback`) and skip full `mapProductsToSearchable` + `scheduleCatalogIntelligenceBuild` rebuilds when only `currentStock` changed; (c) Skip redundant `syncCooccurrenceWithBackend` `O(sales+saleItems)` scan right after `enqueueSaleCooccurrenceUpdate` already updated state incrementally. | Frees main thread & cellular radio right after save; cuts active idle listeners proportional to historical website orders. | Pending order stock reservation & confirm flow still have live item listeners; completed order views still load items cleanly. |
| **P5 (Medium)** | `src/contexts/ShopDataContext.tsx` (`538–558`) | **Batch Snapshot Setter / Coalesce Initial + Post-Save State Updates:** Keep existing full listeners for reports/exports where required, OR introduce micro-batched state flushing / `startTransition` for non-urgent history updates (`sales`, `saleItems`, `stockMovements`, `auditLogs`) so clearing the cart and starting the next bill never stutters behind 6 sequential React commits. | Smooths UI frame rate (`<16ms` cart reset response) on low-end Android devices during multi-snapshot arrival. | Zero change to Firestore queries, permissions, or completeness of loaded reports. |

---

## 6. Implementation & Verification Summary (Ready for GitHub)

All five priorities (**P1–P5**) and the **dev-only `window.__cmPerf.getSalesSaveBreakdown()` diagnostics** have been implemented and verified across the full test suite, TypeScript typecheck, and Vite production build.

### A. Implemented Changes by Area

#### Diagnostics (`src/utils/perfMonitor.ts`)
- Extended `PerfMetricEntry` and `getPerfSummary()` with structured count tracking (`queries`, `docsRead`, `docsWritten`, `txAttempts` — `totalQueries`, `totalReads`, `avgReads`, `maxReads`, `totalWrites`, `avgWrites`, `maxWrites`, `maxTxAttempts`).
- Added and exposed `getSalesSaveBreakdown()` on `window.__cmPerf` aggregating the latest sale save across:
  - `sales_save:client_validate_prep`
  - `firebase_tx:create_sale_seller_lookup`
  - `firebase_tx:create_sale_pre_batch_query`
  - `firebase_tx:create_sale_tx_reads`
  - `firebase_tx:create_sale_tx_commit`
  - `firebase_tx:create_sale_total`
  - `sales_save:ui_response_raf` (`requestAnimationFrame` paint delay after `createSale` resolves)
  - `firebase_tx:post_sale_staff_catalog_sync` and `firebase_tx:post_sale_storefront_catalog_sync`
  - Plus consolidated `totals` (`blockingDurationMs`, `uiResponseRafMs`, `totalQueries`, `totalDocsRead`, `totalDocsWritten`, `postSaleCatalogWrites`, `txAttempts`, `fastPathUsed`, `fallbackTriggered`).

#### P1 — Minimal FIFO Batch Prefix & In-Transaction Safety Fallback (`src/services/shopService.ts`, `src/pages/SalesPage.tsx`)
- Exported `selectMinimalFifoBatchPrefix(batches, requestedBaseByProduct)` using the exact FIFO comparator (`purchaseDate ASC`, `createdAt` `tsMillis ASC`) and returning `{ prefixBatchIds, allActiveBatchIds, hasMoreActiveBatchesByProduct, expectedBatchedCoverByProduct }`.
- Updated `SalesPage.tsx` to maintain an `activeBatchesByProductId` lookup map (`useMemo`), compute minimal `prefixBatchIds`, and pass `{ activeBatchIds: prefixBatchIds, expectedStockByProduct, hasMoreActiveBatchesByProduct, recordedBy }` to `createSale()`.
- Updated `createSale()` in `src/services/shopService.ts`:
  - **Fast Path:** When `expectedStockByProduct` is provided for every sold SKU, skips the blocking pre-transaction `fetchCandidateActiveBatchIds()` query on Attempt 1 and locks only `involvedPids + prefixBatchIds` inside `runTransaction`.
  - **Backward Compatibility:** Direct callers omitting `expectedStockByProduct` retain the pre-transaction `fetchCandidateActiveBatchIds()` path.
  - **In-Transaction Safety Fallback:** Inside `runTransaction` before staging ledger writes, checks both `roundStockQty(txProd.currentStock) !== roundStockQty(expectedStock)` and `txBatchAvail < reqBase && (clientHadMore || unknownMore)`. On any concurrent mismatch (e.g., concurrent purchase, back-dated restock, or concurrent sale depleting the prefix), throws internal `FifoPrefixFallbackError`, executes `fetchCandidateActiveBatchIdsWithStats(uid, involvedPids, options?.activeBatchIds)` outside `runTransaction`, and re-runs `runTransaction` cleanly with full batch locks.

#### P2 — Zero-Allocation Catalog Mirror Diffing & Debounced Scoped Sync (`src/services/staffService.ts`, `src/services/websiteOrderService.ts`, `src/contexts/ShopDataContext.tsx`)
- Replaced `JSON.stringify` packaging-unit signature strings with field-level comparison helpers (`areStaffPackagingUnitsEqual`, `areStorefrontPackagingUnitsEqual`, `haveSameRawPackaging`, `isProductSameForStaffSync`, `isProductSameForStorefrontSync`, `isStaffCatalogEntryInSync`, `isStorefrontCatalogEntryInSync`).
- Added optional `{ onlyProductIds?: Set<string> }` incremental scoping to `syncStaffCatalogDocuments()` and `syncStorefrontCatalogDocuments()`, plus `perfMonitor` metrics (`post_sale_staff_catalog_sync`, `post_sale_storefront_catalog_sync`).
- Updated `ShopDataContext.tsx` to short-circuit `staffCatalog` sync when `(staffMembers.length === 0 || allowedUids.length === 0) && staffCatalog.length === 0`, skip mirror writes when field diffs show 0 changes, pass `onlyProductIds: changedProductIds` when only existing products updated, and debounce both mirror syncs by `650ms` off the checkout commit frame.

#### P3 — Single-Mount Responsive History, Windowed DOM Pagination & Incremental Memos (`src/components/CompactSaleItemsList.tsx`, `src/pages/SalesPage.tsx`)
- Exported `useIsDesktopViewport(mediaQuery)` in `CompactSaleItemsList.tsx` and used `useIsDesktopViewport('(min-width: 768px)')` in `SalesPage.tsx` so only **one** sales history DOM tree (Mobile compact expandable list **or** Desktop table) mounts at a time.
- Windowed displayed rows via `SALES_HISTORY_PAGE_SIZE = 30` (`visibleHistorySales`, resetting on filter changes) with `"Show X more"` and `"Show all (N)"` controls. Filtering, `salesTotals` (`Daily`, `Monthly`, `Yearly`), edit, cancel, and `handleExportCustomerContactsCsv` continue operating on 100% of `sales` / `filteredSales`.
- Added incremental ref-backed caches for `searchableItems`, `allowedUnitsByProductId`, and `historyProductOptions` so stock-only updates reuse `_searchIdx`, template/category mappings, and packaging arrays (`{ ...cached.item, currentStock: p.currentStock }`).

#### P4 — Deferred Non-Critical Post-Sale Work (`src/contexts/ShopDataContext.tsx`, `src/pages/WebsiteOrdersPage.tsx`, `src/services/upsellCooccurrenceService.ts`)
- **P4a (Targeted Website Order Item Listeners):** `ShopDataContext.tsx` now maintains live `/websiteOrders/{orderId}/items` listeners **only** for orders with `status === 'Pending Confirmation'` (retaining cached items for live views until header removal). `WebsiteOrdersPage.tsx` loads items on-demand via `fetchWebsiteOrderItems(activeShopId, order.id, order.items)` when expanding non-pending historical orders.
- **P4b (Idle Catalog Cache & Stock-Only Intelligence Skip):** `saveCachedOwnerCatalog` debounce in `ShopDataContext.tsx` increased from `350ms` to `2000ms` scheduled inside `requestIdleCallback(..., { timeout: 1500 })`; `scheduleCatalogIntelligenceBuild` + `mapProductsToSearchable` now skip full rebuilds when only `currentStock` changed (`isProductSameForIntelligence`).
- **P4c (Co-occurrence Skip When Handled Incrementally):** Added synchronous `recentlyIncrementalSaleIds` tracking and `isSaleHandledIncrementally(shopId, saleId)` export in `upsellCooccurrenceService.ts` so `ShopDataContext.tsx` skips the `80ms` full-history `syncCooccurrenceWithBackend` / `syncFeedbackWithBackend` cycle immediately after `enqueueSaleCooccurrenceUpdate` handles a new completed sale incrementally (while still running full rebuilds on edits/cancellations).

#### P5 — Non-Blocking Snapshot Transitions (`src/contexts/ShopDataContext.tsx`)
- Added `transitionOnUpdates: true` to `listenList` in `ShopDataContext.tsx` so post-initial-load `onSnapshot` deliveries for `sales`, `saleItems`, `stockMovements`, `inventoryBatches`, and `auditLogs` commit inside `React.startTransition(...)`, while `products` stays synchronous for accurate POS stock/cart validation.

---

### B. Measured Before vs. After Metrics (`getSalesSaveBreakdown()`, `B = 4` Active Batches/SKU)

Measured via `src/services/salesPerformanceOptimization.test.ts` (`[P1_BENCHMARK_BEFORE_VS_AFTER]`):

| Sale Size (`L = P`, `M = P`) | Legacy `queries` / `docsRead` / `docsWritten` | Optimized P1 `queries` / `docsRead` / `docsWritten` | Read Reduction | Cost / Profit & FIFO Allocations |
|---|---|---|---|---|
| **1-item sale** | `1` / `10` / `6` | `0` / `2` / `6` | **-80.0%** (`0` pre-queries) | Cost `285`, Profit `258` (**bit-identical**) |
| **10-item sale** | `1` / `91` / `42` | `0` / `20` / `42` | **-78.0%** (`0` pre-queries) | Cost `2,850`, Profit `2,715` (**bit-identical**) |
| **50-item sale** | `2` / `451` / `202` | `0` / `100` / `202` | **-77.8%** (`0` pre-queries) | Cost `14,250`, Profit `16,575` (**bit-identical**) |

*(Legacy baseline includes `1` seller-lookup read when `recordedBy` is omitted + `P × B` pre-query batch reads + `P + (P × B)` transaction reads; optimized P1 uses `selectMinimalFifoBatchPrefix` + `expectedStockByProduct` + `hasMoreActiveBatchesByProduct` + `recordedBy`.)*

---

### C. Verification & Non-Negotiable Guarantees

- **Build & Typecheck:**
  - `npm run build` / `compile_applet`: passed.
  - `npm run lint` (`tsc --noEmit`): passed with 0 errors.
- **Automated Tests (`npx vitest run`): 20/20 test files passed (94/94 tests):**
  - `src/services/salesPerformanceOptimization.test.ts` (7 tests): verified 1/10/50-item Before/After counts via `getSalesSaveBreakdown()`, **concurrent back-dated restock fallback** (`txAttempts: 2`, consumes back-dated cheaper batch), **concurrent prefix-depleting sale fallback** (`txAttempts: 2`, splits FIFO across remaining batches), unbatched fast path, P2 scoped mirror writes & 0-write no-op sync, and P4c `isSaleHandledIncrementally`.
  - `src/components/salesPagePaginationUi.test.tsx` (2 tests): verified mobile single-tree mount (`<table>` absent) & desktop single-tree mount (`<table>` present), 30-row initial pagination window + `"Show 15 more"` / `"Show all (45)"`, uncut `Daily`/`Monthly`/`Yearly` totals across all 45 sales, and full-dataset WhatsApp CSV export (all 20 matching contacts beyond row 30).
- **Guarantees Confirmed:**
  - FIFO ordering (`purchaseDate ASC, createdAt ASC`), COGS, stock deductions, profit calculations, payment/audit history, and offline queues are unchanged.
  - Concurrent purchases, back-dated restocks, and concurrent prefix-depleting sales safely trigger full-batch transaction fallback.
  - `staffCatalog` and `storefrontCatalog` shapes, permissions, and `'Pending Confirmation'` website order item listeners are preserved.
  - `firestore.rules`, authentication flows, and existing collection schemas were **not** modified.

### D. Changed & Added Files
- **Modified:** `src/utils/perfMonitor.ts`, `src/services/shopService.ts`, `src/services/staffService.ts`, `src/services/websiteOrderService.ts`, `src/services/upsellCooccurrenceService.ts`, `src/components/CompactSaleItemsList.tsx`, `src/pages/SalesPage.tsx`, `src/pages/WebsiteOrdersPage.tsx`, `src/contexts/ShopDataContext.tsx`, `docs/audits/SALES_PERFORMANCE_AUDIT.md`
- **Added:** `src/services/salesPerformanceOptimization.test.ts`, `src/components/salesPagePaginationUi.test.tsx`

