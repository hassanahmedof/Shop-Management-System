# Care Mart Catalog Expansion Report

## 1. Overview & Summary Metrics

- **Catalog Brands (`DEFAULT_PRODUCT_BRANDS`)**: **282 → 287** (+5 verified brands added)
- **Catalog Templates (`DEFAULT_PRODUCT_TEMPLATES`)**: **668 → 897** (+229 verified retail SKU templates added; 0 duplicates; 0 fabricated prices)
- **Existing Templates Updated**: **5** existing default entries enriched/reclassified (3 incomplete Bona Papa placeholders confirmed, 1 Pakola Flavoured Milk reclassified, 1 DO Silk alias keyword addition)
- **Validation Status**: TypeScript compile, ESLint, and full Vitest suite (**27 test files, 132 tests**) passed cleanly.

---

## 2. Parent Companies, Disambiguation & Special Brand Handling

- **Reckitt Benckiser ("Recket")**: Treated as a parent company only — **no "Reckitt" brand was created**. Expanded actual consumer retail brands already in the catalog: **Dettol**, **Harpic**, **Mortein**, **Air Wick**, and **Veet** (alongside existing Durex, Vanish, and Robin).
- **Greenstar**: Treated as an organization only — **no "Greenstar" brand was created**. Expanded verified consumer brands sold in Pakistan: **Sathi / Saathi**, **Touch**, **DO**, and newly added **Bliss** sanitary pads.
- **Josh**: Listed twice in the request; consolidated strictly as **ONE brand (`brand_josh`)** with no duplicate Josh brand or duplicate SKUs.
- **Comfery → Comfrey (`brand_comfrey`)**: Added the real Pakistani adult-care & maternity brand **Comfrey** (commonly misspelled/searched as *Comfery* or *Comfray*) with brand/search aliases mapping `comfery` and `comfray` to `brand_comfrey`, while keeping the unrelated existing baby/hygiene brand **Comfy (`brand_comfy`)** separate and intact.
- **EU → EU Naturals (`brand_eunaturals`)**: Added **EU Naturals** (`eunaturals.com.pk`) with exact alias `'eu'` -> `'eu naturals'`, and updated `suggestCategoryAndBrandFromName` in `src/utils/productTemplateHelpers.ts` to require word boundaries for short (`<= 3` char) brand/alias tokens so `'eu'` does not false-match inside longer words like `'Neutrogena'`.
- **Royal → Royal Ozone (`brand_royalozone`)**: Audited and retained strictly under **Royal Ozone** (no other "Royal" brands created or mixed).

---

## 3. Brands Already Present vs. Newly Added

### Brands Already Present (Retained & Audited)
- `brand_nexton` (**Nexton**): 4 → **24** templates
- `brand_johnsons` (**Johnson's**): 11 → **31** templates
- `brand_mothercare` (**Mothercare**): 24 → **34** templates
- `brand_shield` (**Shield**): 2 → **22** templates
- `brand_bonapapa` (**Bona Papa**): 4 → **15** templates (3 incomplete placeholders confirmed)
- `brand_royalozone` (**Royal Ozone**): 9 → **9** templates (existing 6 diaper sizes & Teddy 96s verified)
- `brand_leo` (**Leo**): 16 → **21** templates
- `brand_pepsi` (**Pepsi**) + PepsiCo sister brands (`brand_7up`, `brand_mountaindew`, `brand_mirinda`, `brand_sting`, `brand_aquafina`, `brand_slice`): 12 → **35** templates
- Reckitt consumer brands (`brand_dettol`, `brand_harpic`, `brand_mortein`, `brand_airwick`, `brand_veet`, `brand_vanish`, `brand_robin`, `brand_durex`): 28 → **62** templates (notably **Air Wick** expanded from 0 → **6** SKUs)
- Nestlé (`brand_nestle`) + sub-brands (`brand_cerelac`, `brand_lactogen`, `brand_nan`, `brand_nido`, `brand_everyday`, `brand_nescafe`, `brand_fruitavitals`, `brand_nesfruta`, `brand_milkpak`, `brand_milo`, `brand_maggi`, `brand_kitkat`): 36 → **51** templates
- `brand_treet` (**Treet**): 1 → **9** templates
- `brand_rosepetal` (**Rose Petal**): 8 → **14** templates
- `brand_butterfly` (**Butterfly**): 2 → **8** templates
- `brand_josh` (**Josh**): 9 → **12** templates
- Greenstar existing consumer brands (`brand_sathi`, `brand_touch`, `brand_do`): 10 → **17** templates
- `brand_pakola` (**Pakola**): 5 → **16** templates

### New Brands Added (5)
1. `brand_comfrey` (**Comfrey**) — `cat_hygiene`, `cat_wipes` (**10** templates; aliases: `comfery`, `comfray`)
2. `brand_eunaturals` (**EU Naturals**) — `cat_personal_care` (**9** templates; aliases: `eu`, `eu natural`)
3. `brand_bigpaki` (**Big Paki**) — `cat_personal_care` (**2** templates; aliases: `bigpaki`, `choice big paki`)
4. `brand_trust` (**Trust**) — `cat_hygiene` (**6** templates; alias: `trust napkins`)
5. `brand_bliss` (**Bliss** — Greenstar feminine hygiene) — `cat_hygiene` (**2** templates)

---

## 4. Existing Templates Retained, Updated & Synced

- **All 668 existing templates were retained** (zero existing templates deleted).
- **Incomplete Existing Templates Updated In-Place**:
  - `tpl_bonapapa_small`: Updated from unconfirmed 45-count placeholder to verified **50 Pcs** (`Small · 3-6 kg · 50 Pcs`, `hasUnconfirmedPackaging` cleared).
  - `tpl_bonapapa_medium`: Updated from unconfirmed 42-count placeholder to verified **44 Pcs** (`Medium · 5-10 kg · 44 Pcs`, `hasUnconfirmedPackaging` cleared).
  - `tpl_bonapapa_large`: Updated from unconfirmed 38-count placeholder to verified **40 Pcs** (`Large · 9-13 kg · 40 Pcs`, `hasUnconfirmedPackaging` cleared).
  - `tpl_sw_do_ultrathin_3`: Enriched `searchKeywords` with `'do silk'` and `'silk'` rather than adding a duplicate Ultra Thin / Silk SKU.
- **Category Correction**:
  - `tpl_pakola_milk_235ml` (*Pakola Flavoured Milk*) moved from `cat_water_juices` → `cat_dairy_milk` (`Dairy & Milk`), and `brand_pakola` updated to include `cat_dairy_milk` (aligning with `brand_milo` / `brand_dayfresh` / `cat_dairy_milk`).
  - `brand_nestle` updated to include `cat_grocery_staples` to cover *Nestlé Koko Krunch* cereals cleanly.
- **Firestore Migration Safety (`src/services/shopService.ts`)**:
  - Enhanced `runDefaultProductTemplatesSync` so non-custom (`isCustom !== true`) legacy templates in Firestore that previously had `hasUnconfirmedPackaging: true` or `(Confirm ...)` placeholders automatically upgrade in-place when verified pack details are available, while keeping user-customized (`isCustom: true`) templates untouched and maintaining **0-write idempotency** on subsequent runs.

---

## 5. Duplicate Prevention & Integrity Checks

- Audited all 897 templates via `normalizeTemplateKey(categoryId, brandId, name, variant)` and per-brand name normalization: **0 duplicate IDs**, **0 duplicate template keys**, and **0 duplicate brand names/keys**.
- Preserved all existing SKUs (e.g., Nexton `72 Pcs Wipes / 200ml Lotion / 200g Powder / 200ml Shampoo`, Mothercare `110ml/300ml Oil / 200ml Lotions / 85g Soap`, Johnson's `56 Pcs Wipes / 300ml & 500ml Shampoos`, Josh's 9 existing SKUs, Pakola `1.5L / 345ml / 250ml Can`) while adding only genuinely distinct pack sizes, sub-lines, or flavors.

---

## 6. Research Gaps & Unconfirmed Quantities (`hasUnconfirmedPackaging: true`)

Where manufacturer catalogs or Pakistani retail listings did not verify one unambiguous pack/sheet/weight count across batches, quantities were **never guessed** and templates were explicitly flagged `hasUnconfirmedPackaging: true`:
- **Comfrey**: *Mother Care Maternity Pads*, *Ultra Night Sanitary Pads*, and *Gentle Care Baby Wet Wipes* (adult tape & pull-up 10-pc counts were verified; pad/wipe pack counts vary by pack line).
- **Mothercare**: *Wide-Neck Silicone Nipples / Teats* (multi-stage blister pack count varies).
- **Shield**: *Orthodontic Baby Soother / Pacifier* (single vs twin card count varies); legacy `tpl_shield_diapers` retained for backward compatibility alongside new verified Mega/Jumbo SKU templates.
- **Royal Ozone**: *Alcohol-Free* and *Anti-Bacterial* wipes remain `hasUnconfirmedPackaging: true` because distinct sheet counts separate from *Teddy Thick Soft (96 Pcs)* could not be reliably confirmed.
- **Leo**: *Leo Plus Super Fit Baby Pants Medium* and *XX-Large* flagged `hasUnconfirmedPackaging: true` (Large 52s and XL 48s are verified; M and XXL pant counts were not consistently verified).
- **Harpic**: *Active Fresh Toilet Rim Block* weight/card count unconfirmed (`hasUnconfirmedPackaging: true`).
- **Mortein**: *Mosquito Coils Pack* count varies (`10s`/`12s` across pack editions; flagged `hasUnconfirmedPackaging: true`).
- **Air Wick**: *Room Air Freshener Spray* exact aerosol ml varies across regional imports (`hasUnconfirmedPackaging: true`).
- **Treet**: *Treet Femina Women's Shaving Razor* pack count varies (`1s`/`2s`/`3s`; flagged `hasUnconfirmedPackaging: true`).
- **Rose Petal**: *Car Pack Facial Tissue Box* pull count varies by batch (`hasUnconfirmedPackaging: true`).

---

## 7. Files Modified & Test/Build Verification

- `src/utils/brands.ts` — Added 5 missing brands (`brand_comfrey`, `brand_eunaturals`, `brand_bigpaki`, `brand_trust`, `brand_bliss`), brand category additions (`brand_pakola`, `brand_nestle`), and search/spelling aliases (`comfery`, `eu`, `bigpaki`, `sathi`/`saathi`, `airwick`).
- `src/utils/productTemplateHelpers.ts` — Expanded `CATEGORY_KEYWORD_HINTS` and added word-boundary matching for `<= 3`-character brand/alias tokens in `suggestCategoryAndBrandFromName`.
- `src/utils/productTemplates.ts` — Updated Bona Papa, Pakola Milk, and DO Silk entries and appended 229 verified retail SKU templates.
- `src/services/shopService.ts` — Upgraded `runDefaultProductTemplatesSync` to patch legacy unconfirmed non-custom seeded templates cleanly and idempotently.
- `src/utils/catalogExpansion.test.ts` & `src/services/catalogTemplateMigration.test.ts` — Added coverage for all 21 brand groups, alias searches, single-brand Josh enforcement, no parent-company brands, Bona Papa confirmation upgrade, Pakola category migration, and Firestore idempotency.
- **Checks Passed**: `npx vitest run` (27 files, 132 tests passed), `compile_applet`, and `lint_applet`.
