# Catalog Template Category Filtering & Migration Fix

## Root Cause Analysis

While `DEFAULT_PRODUCT_TEMPLATES` (`src/utils/productTemplates.ts`), `DEFAULT_PRODUCT_BRANDS` (`src/utils/brands.ts`), and `DEFAULT_PRODUCT_CATEGORIES` (`src/utils/packaging.ts`) contained **668** templates mapped to the reorganized categories—including the 7 new categories (`cat_tea_coffee`, `cat_dairy_milk`, `cat_cooking_oil_ghee`, `cat_spices_condiments`, `cat_grocery_staples`, `cat_frozen_foods`, `cat_batteries`) and the `Nofea` (`brand_nofea`) hygiene templates—existing Firebase shops saw **0 templates** when selecting any newly added category due to four interacting issues:

1. **Stale Template Seed Guard Bypassed Sync (`src/services/shopService.ts` -> `runDefaultProductTemplatesSync`):**
   - Existing shops with >= 500 templates and `localStorage` flag `cm_templates_v4_seeded_<uid>` short-circuited before checking `DEFAULT_PRODUCT_TEMPLATES`.
   - Even during manual **Audit & Sync** (`forceCheck: true`), `runDefaultProductTemplatesSync` only updated `categoryId`/`categoryName` when `!matched.categoryId` (blank/missing). Pre-existing seeded templates stored in Firebase with `'cat_other'` / `'Other Products'` (or `'cat_water_juices'` for Dayfresh/Prema) were never migrated to their new category IDs.
2. **Stale Brand Seed Guard Bypassed Brand Category Updates (`src/services/shopService.ts` -> `runDefaultBrandsSync`):**
   - Existing shops hit `cm_brands_v5_seeded_<uid>` / `hasExpandedV5Library`, skipping `brand_nofea` creation and leaving ~49 existing brands tagged with `'cat_other'` instead of their new categories (e.g. `cat_tea_coffee`, `cat_dairy_milk`, `cat_cooking_oil_ghee`, `cat_spices_condiments`, `cat_grocery_staples`, `cat_frozen_foods`, `cat_batteries`).
   - Because `ProductsPage` filters brands in the Add Product modal by `brand.categoryIds`, selecting a newly added category also showed an empty brand list.
3. **Stale Closure Chaining During Owner Startup Sync (`src/contexts/ShopDataContext.tsx`):**
   - Startup backfill ran `ensureDefaultCategories(...).then(() => ensureDefaultBrands(shopId, brands, categories)).then(() => ensureDefaultProductTemplates(shopId, productTemplates, categories, brands))` using pre-sync closure arrays (`categories`, `brands`), preventing newly added categories/brands from resolving during the same sync pass.
4. **Optional `isActive` Indexing Mismatch (`src/utils/productTemplateHelpers.ts`):**
   - `createTemplateSearchIndex` checked `if (!entry.tpl.isActive) continue;`, excluding templates where `isActive` was `undefined` (while `CatalogTemplateManagerSection.tsx` treated `t.isActive !== false` as active).

---

## Changes Made

### 1. `src/services/shopService.ts`
- **`ensureDefaultCategories(...)` (`Promise<Category[]>`):** Returns the complete post-sync `Category[]` list directly (without altering existing store `products` stock, prices, or unrelated records when adding new categories).
- **`runDefaultBrandsSync(...)` / `ensureDefaultBrands(...)` (`Promise<Brand[]>`):**
  - Replaced stale `cm_brands_v5_seeded_<uid>` early-exit with `cm_brands_v6_catalog_reorg_<uid>` and fast in-memory evaluation across all `DEFAULT_PRODUCT_BRANDS`.
  - Migrates default brands out of legacy `'cat_other'` (and migrates `brand_dayfresh` / `brand_prema` out of `'cat_water_juices'` to `'cat_dairy_milk'`), adds missing canonical `categoryIds`, and seeds missing brands (including `brand_nofea`) while preserving any user-added custom categories on brands.
  - Returns `syncedBrands` for downstream template resolution.
- **`runDefaultProductTemplatesSync(...)`:**
  - Replaced stale `cm_templates_v4_seeded_<uid>` early-exit with `cm_templates_v5_catalog_reorg_<uid>` and in-memory comparison against all 668 `DEFAULT_PRODUCT_TEMPLATES` (0 Firestore writes when already up to date).
  - Updated `existingByNameVariant` to store `ProductTemplate[]` buckets so distinct brand variants with identical `name`/`variant` do not shadow each other.
  - **Migrates outdated `categoryId` and `categoryName` on seeded default templates (`!isUserManaged`)**—moving legacy `'cat_other'` / `'cat_water_juices'` / outdated canonical templates into their updated categories (`cat_tea_coffee`, `cat_dairy_milk`, `cat_cooking_oil_ghee`, `cat_spices_condiments`, `cat_grocery_staples`, `cat_frozen_foods`, `cat_batteries`, etc.) without overwriting user-tuned prices, packaging, `isActive`, or custom fields.
  - **Preserves custom templates (`isCustom: true`) and user-edited default templates** (editing a template in `CatalogTemplateManagerSection` marks `isCustom: true`): never modifies their `categoryId`, `categoryName`, price, or variant unless `categoryId`/`categoryName` is missing/empty.
  - Seeds missing templates (such as the 5 `Nofea` templates in `cat_hygiene`) while preventing duplicates across `existingById`, `existingByKey`, and `existingByNameVariant`.
- **`runLiveCatalogAuditAndSync(...)`:** Chains post-sync `liveCats` and `liveBrands` into template sync and refreshes `liveTemplates` whenever templates are added or migrated (`templatesAdded > 0 || templatesUpdated > 0`).

### 2. `src/contexts/ShopDataContext.tsx`
- Sequentially chains `syncedCats = await ensureDefaultCategories(...)` -> `syncedBrands = await ensureDefaultBrands(..., syncedCats)` -> `await ensureDefaultProductTemplates(..., syncedCats, syncedBrands)` in the owner startup backfill effect so newly seeded categories and brands are immediately visible to template migration in the same pass.

### 3. `src/utils/productTemplateHelpers.ts`
- Updated `createTemplateSearchIndex` to treat `isActive !== false` as active (`if (entry.tpl.isActive === false) continue;`), ensuring templates with `isActive: undefined` remain searchable in `ProductsPage`.

### 4. Tests Added
- **`src/services/catalogTemplateMigration.test.ts` (New):**
  - Simulates a legacy Firebase shop fixture with old `cm_templates_v4_seeded_*` / `cm_brands_v5_seeded_*` flags, missing the 7 new categories, missing `brand_nofea` + 5 Nofea templates, 663 existing templates with reorganized SKUs stuck in `cat_other` / `cat_water_juices`, a custom template (`isCustom: true`), a user-edited default template (`isCustom: true` with custom category & prices), a non-custom default template with `isActive: false` + custom price, and live `products` / `sales` records.
  - Verifies all 668 default templates migrate cleanly under all 7 new categories + `Nofea` under `cat_hygiene`, zero duplicates (`668 + 1 custom = 669`), custom/user-edited data preserved untouched, `products` and `sales` untouched, idempotency on re-run (`0` commits/updates), and `runLiveCatalogAuditAndSync` end-to-end migration.
- **`src/components/catalogCategoriesUi.test.tsx` (Expanded):**
  - Verifies `ProductsPage` Add Product modal category + brand filters together across all 7 newly added categories (`Tea, Coffee & Whiteners` + `Tapal`, `Dairy & Milk` + `Olper's`, `Cooking Oil & Ghee` + `Dalda`, `Spices, Sauces & Condiments` + `Shangrila`, `Pantry Staples, Rice & Spreads` + `Guard`, `Frozen Foods` + `K&N's`, `Batteries & Electronics` + `Duracell`) and `Hygiene & Sanitary` + `Nofea`.
  - Verifies `CatalogTemplateManagerSection` combined category + brand dropdown filtering.

---

## Guarantees & Data Safety

- **No changes to store `products`, `currentStock`, `purchasePrice`, `salePrice`, `wholesalePrice`, `sales`, `saleItems`, `purchases`, `inventoryBatches`, permissions, or Firestore rules.**
- **Custom & user-edited templates (`isCustom: true`)** retain their exact category, pricing, packaging, and metadata.
- **Zero duplicate creation:** Matching checks normalized ID, composite category/brand/name/variant key, and name/variant/brand fallback buckets before inserting.

---

## Verification Results

- **Full Vitest suite (`NO_COLOR=1 npx vitest run`):** **24 test files passed, 117 tests passed** (including `src/services/catalogTemplateMigration.test.ts`, `src/components/catalogCategoriesUi.test.tsx`, and `src/utils/catalogExpansion.test.ts`).
- **Build (`compile_applet` / `vite build`):** Passed.
- **Typecheck / Lint (`lint_applet` / `tsc --noEmit`):** Passed with zero errors.
- **Git / GitHub Push Status:** `.git` is not present in `/app/applet` (`git status` reports `fatal: not a git repository`), so changes could not be committed or pushed to GitHub directly from this container.
