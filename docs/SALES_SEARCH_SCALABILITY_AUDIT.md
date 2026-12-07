# Care Mart — Sales Search Scalability & Dead-Code Audit (Read-Only)

**Scope:** Read-only audit of the Sales product-search path, Firestore listener/cursor usage, unused helpers, and production bundle vs. repository sizes.  
**Safety Compliance:** Zero application code, Firestore indexes, security rules, or production database records were modified.

---

## 1. End-to-End Sales Product-Search Flow Trace

### Owner Sales Path
1. **Firestore Listener (`src/contexts/ShopDataContext.tsx:750–754, 832–837`):**
   - `ShopDataContext` subscribes via `listenList<Product>('products', setProducts, ...)` using:
     ```ts
     query(collection(db, 'shops', uid, 'products'), where('ownerUid', '==', uid))
     ```
   - `categories` (`823–827`) and `productTemplates` (`835–837`) are also full live `onSnapshot` listeners.
   - `ShopDataContext.tsx:2048–2070` maps the full `products` catalog with `mapProductsToSearchable(...)` on metadata changes and schedules `scheduleCatalogIntelligenceBuild(...)` in `src/services/catalogIntelligenceService.ts`.
2. **Sales Screen Projection (`src/pages/SalesPage.tsx:125–127, 204–229, 310–389`):**
   - Filters `activeProducts` (`p.isActive !== false`), builds `searchableItems` over **all** active products via `mapProductsToSearchable(...)` (reusing unchanged metadata items via `prevSearchableRef`), and passes the full array to both:
     - `useSalesAssistant({ cart: rows, catalog: searchableItems })` (`386–389`)
     - `<SearchableProductSelector items={searchableItems} ... />` in **Quick Add** (`1363–1371`) and **Edit Sale** rows (`1928–1958`)
   - Separately maps all `products` into `historyProductOptions` (`204–229`) for the Sales History `SearchableSelect`.
3. **Picker UI (`src/components/SearchableProductSelector.tsx:171–240, 409–570`):**
   - Debounces input by `50ms`, calls `searchProductsCatalog(items, debouncedQuery)` (`234`), and renders `matchedResults.slice(0, visibleCount)` (`RESULTS_PAGE_SIZE = 20`, expanding on scroll / `Load More Results`).
   - Only invokes `onRefreshCatalog` (`handleRefreshCatalog` -> `queryProductsFromDatabase({ maxDocs: 1000 })`) when `items.length === 0` (`193–196`), which does not run once products are loaded.
4. **Search Engine (`src/services/productSearchService.ts:86–142, 391–514`):**
   - Caches compiled active arrays and up to 6 recent query prefixes in `compiledCatalogCache` (`WeakMap<SearchableProductItem[], CompiledCatalogIndex>`) and ranks matches using `Intl.Collator` tie-breaks.

### Staff POS Path (Comparison)
- `ShopDataContext.tsx:547–554` subscribes to `shops/{shopId}/staffCatalog` (`where('allowedStaffUids', 'array-contains', user.uid), where('isActive', '==', true), orderBy('name', 'asc')`) with **no `limit()` or cursor**.
- `OfflineSyncContext.tsx:274–277` applies pending offline deductions to build `effectiveCatalog`, and `StaffPortalView.tsx:227–237, 1119–1128` maps every item via `mapStaffCatalogToSearchable(activeCatalog)` into `SearchableProductSelector`.

---

## 2. Cursor Pagination vs. Full-Catalog In-Memory Search

- **Sales does NOT use database cursor pagination.** Neither `SalesPage`, `StaffPortalView`, nor `ShopDataContext` calls `queryProductsPageFromDatabase` or `queryOwnerCollectionPageSlice`.
- All product searching during POS checkout is **100% in-memory** over the full catalog loaded by `onSnapshot`.
- The `20`-item `RESULTS_PAGE_SIZE` pagination in `SearchableProductSelector.tsx:66, 237–240` only slices DOM nodes from the already-computed in-memory `matchedResults` array.

---

## 3. Usage Audit of New Pagination & Scalability Helpers (Dead / Unused Code)

| Symbol / File | Location | Production Callers | Test-Only Callers | Classification |
|---|---|---|---|---|
| `queryProductsPageFromDatabase` & `PaginatedProductsPage` | `src/services/productSearchService.ts:274–351` | **0** | `src/services/remainingScalabilityScale.test.ts` (6 calls) | **Unused in production** |
| `queryOwnerCollectionPageSlice` & `PaginatedOwnerCollectionPage` | `src/services/recordSearchService.ts:217–248` | **0** | `src/services/remainingScalabilityScale.test.ts` (2 calls) | **Unused in production** |
| `queryProductsFromDatabase` | `src/services/productSearchService.ts:357–389` | `SalesPage.tsx:393`, `StaffPortalView.tsx:254` *(only triggered if `items.length === 0`)* | `productActiveStatus.test.ts`, `StaffPortalView.test.tsx` (mocked) | Empty-catalog fallback only |
| `queryOwnerCollectionSlice` | `src/services/recordSearchService.ts:255–268` | `PurchasesPage.tsx:192, 198`, `StockAdjustmentsPage.tsx:233` *(only if empty)* | `purchasesEntryPricing.test.tsx` (mocked) | Empty-catalog fallback only |
| `countSheetSyncRecords` | `src/services/googleSheetsMapper.ts:918` | `GoogleSheetsSyncContext.tsx:39, 1029` | `remainingScalabilityScale.test.ts` | **Actively used** |
| `src/services/shopService.ts` | `src/services/shopService.ts:1–102` | **0** | Imported by **9** `.test.ts` files | Test-only re-export barrel *(tree-shaken from `dist/`)* |
| Unused diagnostic/helper exports | `perfMonitor.ts` (`getPerfMetrics`, `clearPerfMetrics`, `getPerfSummary`, `getSalesSaveBreakdown`), `ledgerQueryService.ts` (`clearCompletenessCache`, `getRangeCacheStats`), `catalogProjectionService.ts` (`clearCachedCatalogProjectionContext`, `enqueueCatalogProjectionRetry`, `clearCatalogProjectionRetries`, `flushScheduledCatalogProjectionSync`) | **0** | Various unit tests | Diagnostic/test exports only |

---

## 4. Status of the `products` Firestore Listener

- **Confirmed Unbounded:** `src/contexts/ShopDataContext.tsx:750–754, 832–834` attaches `where('ownerUid', '==', uid)` to `shops/{uid}/products` with **no `isActive` filter, no `orderBy`, and no `limit()`**.
- Similarly unbounded listeners remain on `productTemplates` (`835–837`), `categories` (`823–827`), `brands` (`828–830`), `suppliers` (`831`), and staff `staffCatalog` (`549–554`).
- While Firestore `persistentLocalCache` (`src/lib/firebase.ts:126–128`) serves warm browser reloads from IndexedDB, every cold connect, new device, or cleared browser downloads **100% of all product documents (including inactive ones)** and holds them in React memory.

---

## 5. Search Performance, Caching, Indexing & Growth Behavior

1. **Firestore Query & Index Compatibility:**
   - `ShopDataContext` (`products`, `ownerUid == uid`) and `queryOwnerCollectionPageSlice` rely only on automatic single-field indexes.
   - `queryProductsPageFromDatabase` (`products: [ownerUid ASC, name ASC]`; `staffCatalog: [allowedStaffUids CONTAINS, isActive ASC, name ASC]`) matches existing entries in `firestore.indexes.json:12–17, 182–189`.
   - **Query Semantics Risk:** Firestore cannot perform native case-insensitive mid-word substring search (`includes`), multi-token unordered matching, or cross-field ranking across `name`, `brandName`, `categoryName`, `originType`, `bottleSize`, and `storageLocation` without dedicated token-array indexing (`searchPrefixes` / external search). Replacing in-memory `searchProductsCatalog` with naive Firestore `orderBy('name').startAt()` would break brand, category, mid-word, and multi-word queries.
2. **Cache Invalidation Churn After Sales:**
   - On `SalesPage`, recording a sale updates `currentStock` -> `searchableItems` `useMemo` returns a **new array reference** (`SalesPage.tsx:321–364`).
   - Because `compiledCatalogCache` is keyed by array identity (`WeakMap<SearchableProductItem[], ...>` in `productSearchService.ts:86`), every stock change causes a `WeakMap` miss, clearing the 6-entry prefix cache and re-allocating `activeItems` / `activeIndices` (though existing `_searchIdx` strings are preserved via `{ ...cached.item, currentStock }` on line `341`).
   - On `StaffPortalView.tsx:234`, `mapStaffCatalogToSearchable(activeCatalog)` lacks an incremental item cache and rebuilds all `_searchIdx` strings whenever `effectiveCatalog` or `pendingSales` updates.
3. **Hidden Indexing Detail:** `SearchableProductItem` maps `variant`, `searchKeywords`, and `categoryDescription` (`productSearchService.ts:199–203`), but `buildProductSearchIndex` (`121–142`) builds `combined` without those three fields.
4. **Benchmarks Note:** Earlier unit benchmarks (`remainingScalabilityScale.test.ts`) measure **synthetic in-memory CPU scanning only** and **do not prove real Firebase latency**, cold-start download volume, IndexedDB read amplification, or memory pressure at 10k–50k+ SKUs.

---

## 6. Production Bundle Size vs. Repository & Test-File Size

### Production Build Artifacts (Shipped to Runtime)
| Artifact | File Count | Exact Size | Notes |
|---|---|---|---|
| **Frontend `dist/` Total** | 51 files | `5,977,834` bytes (`5.70 MiB`) | Includes `dist/assets/` (`5,975,737` bytes) + `index.html` (`2,097` bytes) |
| **Backend `dist-server/server.js`** | 1 file | `194,863` bytes (`190.3 KiB`) | Node/Express server bundle |

### Top `dist/assets/` Breakdown & Unnecessary Production Assets Identified
1. **`dist/assets/aistudio/` (`1,824,481` bytes = `1.74 MiB`, ~30.5% of `dist/`):**
   - Contains `original-7169d40663fb75a13bdee2d6bf6ca8f6_a0709e9f.png` (`1,425,346` bytes) and `de5e09af727cfebcec5349fc8760382a_75ebdde0.jpg` (`399,135` bytes), copied from `public/assets/aistudio/`. **Zero references** exist to either file in `src/`, `index.html`, `metadata.json`, or `server.ts`. *(Confirm whether external hosting uses them before removal.)*
2. **Main Entry Chunk `dist/assets/index-*.js` (`~1.3 MiB` disk / `441.36 KiB` gzip):**
   - Eagerly loads Firebase SDK (`auth` + `firestore`), `ShopDataContext`, `GoogleSheetsSyncContext` (which statically imports `src/services/googleSheetsMapper.ts`), `OfflineSyncContext`, and core UI.
3. **On-Demand Lazy Chunks (Not Loaded Until Visited/Exported):**
   - `BarChart` (`412K`), `xlsx` (`411K`), `jspdf.es.min` (`390K`), `productTemplates` (`304K`, dynamically imported for catalog seed/audit/migration), `html2canvas` (`195K`), `index.es` (`148K`), and route pages (`SettingsPage` `107K`, `ProductsPage` `82K`, `DashboardPage` `69K`, `PurchasesPage` `60K`, `SalesPage` `58K`, etc.).
4. **Unused `package.json` Dependency:**
   - `"motion": "^12.23.24"` (`package.json:23`) has **zero imports** in `src/`, `server.ts`, or `server/` (`@google/genai` IS used by `server/upsellAdvisor.ts:2`).

### Repository & Test-File Sizes (Excluded from `dist/` and `dist-server/`)
| Category | File Count | Exact Size |
|---|---|---|
| Production frontend source (`src/` non-test `.ts`/`.tsx`/`.css`) | 86 files | `2,817,988` bytes (`2.69 MiB`) |
| Production server/shared source (`server.ts`, `server/`, `shared/` non-test) | 11 files | `232,692` bytes (`227.2 KiB`) |
| Test suites (`src/` 40 files + `server/` 4 files) | 44 files | `727,362` bytes (`710.3 KiB`) |
| Documentation (`docs/` `.md`) | 21 files | `408,075` bytes (`398.5 KiB`) |

---

## 7. Risks & Git Commit Status

- **Premature Deletion Risk:** Removing `queryProductsPageFromDatabase` or `queryOwnerCollectionPageSlice` without also handling `remainingScalabilityScale.test.ts` breaks tests; keeping them leaves ~2 KB of unused code in `productSearchService.ts`/`recordSearchService.ts`. Removing `public/assets/aistudio/` should only happen after confirming it is not required externally by AI Studio hosting.
- **Scale Ceiling Risk:** While `ProductsPage` and `SearchableProductSelector` paginate DOM nodes, cold-start network reads, browser IndexedDB/RAM footprint, and `ShopDataContext` catalog mapping still scale linearly (`O(N)`) with total `products` count.
- **GitHub Commit Status (Blocked in Sandbox):** Running `git status` fails (`fatal: not a git repository (or any of the parent directories): .git`). Because this sandbox has no initialized `.git` repository or `gh` CLI credentials, `docs/SALES_SEARCH_SCALABILITY_AUDIT.md` is saved locally in the workspace and **must be committed and pushed manually** from your Git checkout.

---

## 8. Safest Recommended Next Implementation Step

Do **not** replace `SalesPage` in-memory `searchProductsCatalog` with naive Firestore `orderBy('name').startAt()` queries (which breaks brand/category/mid-word search, stock breakdown visibility, and offline staff POS search). Instead, take this two-step low-risk path:

1. **First (Zero-Risk Cleanup & Search Stability):**
   - Remove genuinely dead/unused exports (`queryProductsPageFromDatabase`, `queryOwnerCollectionPageSlice`, unused `motion` dependency) *together with* updating any tests that target only those unused exports, and split `ShopDataContext`'s `products` + `staffCatalog` lookup/search cache cleanly so `currentStock` updates on sale completion mutate stock counts without forcing full `SearchableProductItem` / `StaffCatalog` string rebuilds or `WeakMap` cache misses (`StaffPortalView.tsx:234` + `SalesPage.tsx:341`).
2. **Second (True Catalog Scaling Past ~5,000–10,000 SKUs, Only When Needed):**
   - Bound owner `products` startup by scoping live sales/POS catalog loading to **active products** (`where('ownerUid', '==', uid), where('isActive', '==', true)` — index `products: [ownerUid ASC, isActive ASC]` **already exists** in `firestore.indexes.json:3–9`) while loading inactive SKUs on demand in `ProductsPage`, **or** add tokenized `searchKeywordsPrefixes` (`array-contains`) + server/cursor pagination once SKU count exceeds comfortable browser RAM/cold-boot limits.
