import {
  AlertTriangle,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Image as ImageIcon,
  Loader2,
  Package,
  Plus,
  Search,
  Snowflake,
  Sparkles,
  Trash2,
  Upload,
  X,
} from 'lucide-react';
import { type ChangeEvent, type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { useToast } from '../contexts/ToastContext';
import { auth } from '../lib/firebase';
import { createBrand, createCategory } from '../services/categoryBrandService';
import { createProductTemplate } from '../services/catalogTemplateService';
import { createProduct, updateProduct } from '../services/productService';
import { createSupplier } from '../services/supplierService';
import type {
  Brand,
  Category,
  OriginType,
  Product,
  ProductPackagingUnit,
  ProductTemplate,
  Supplier,
} from '../types/shop';
import {
  findExactBrandMatch,
  findSimilarBrands,
  isBrandActive,
} from '../utils/brands';
import {
  calcProfitMarginPct,
  formatNumber,
  formatPKR,
  roundMoney,
  roundMoneyUp,
} from '../utils/formatters';
import {
  getEffectiveBaseUnit,
  hydrateHierarchicalPackaging,
  isFractionalUnit,
  isImportedCategoryName,
  MAX_PACKAGING_LEVELS,
  normalizeCategoryKey,
  pluralizeUnit,
  resolveCanonicalCategoryName,
  resolveCumulativeConversion,
  roundStockQty,
  sanitizePositiveRuleQty,
  STANDARD_UNITS,
  validateWholesaleMoqAndMultiple,
} from '../utils/packaging';
import {
  createTemplateSearchIndex,
  normalizeTemplateKey,
  queryTemplateIndex,
  suggestCategoryAndBrandFromName,
} from '../utils/productTemplateHelpers';
import { SearchableSelect, type SearchableSelectOption } from './SearchableSelect';

export interface IndexedBrandsCatalog {
  activeAll: Brand[];
  activeByCategory: Map<string, Brand[]>;
  byId: Map<string, Brand>;
  baseOptionById: Map<string, SearchableSelectOption>;
  allOptions: SearchableSelectOption[];
}

interface PackagingFormRow {
  key: string;
  unitName: string;
  customUnitMode: boolean;
  containsQty: string;
  parentUnitName: string;
  allowPurchase: boolean;
  allowSale: boolean;
  purchasePrice: string;
  salePrice: string;
  wholesalePrice: string;
  wholesaleMinQty: string;
  wholesaleMultipleQty: string;
  isDefaultPurchase: boolean;
  isDefaultSale: boolean;
}

interface ManualBaseOverrides {
  purchase: boolean;
  sale: boolean;
  wholesale: boolean;
}

interface ProductFormState {
  name: string;
  categoryId: string;
  brandId: string;
  purchasePrice: string;
  salePrice: string;
  wholesalePrice: string;
  wholesaleMinQty: string;
  wholesaleMultipleQty: string;
  currentStock: string;
  openingStockUnit: string;
  minStockLevel: string;
  maxStockLevel: string;
  baseUnit: string;
  supplierId: string;
  expiryDate: string;
  packagingUnits: PackagingFormRow[];
  originType: OriginType;
  bottleSize: string;
  storageLocation: string;
  isReturnable: boolean;
  returnableUnitName: string;
  depositPerReturnable: string;
  emptyContainersOnHand: string;
  image: string;
  isActive: boolean;
}

const emptyForm: ProductFormState = {
  name: '',
  categoryId: '',
  brandId: '',
  purchasePrice: '',
  salePrice: '',
  wholesalePrice: '0',
  wholesaleMinQty: '',
  wholesaleMultipleQty: '',
  currentStock: '0',
  openingStockUnit: 'Piece',
  minStockLevel: '5',
  maxStockLevel: '100',
  baseUnit: 'Piece',
  supplierId: '',
  expiryDate: '',
  packagingUnits: [],
  originType: '',
  bottleSize: '',
  storageLocation: '',
  isReturnable: false,
  returnableUnitName: '',
  depositPerReturnable: '0',
  emptyContainersOnHand: '0',
  image: '',
  isActive: true,
};

const STANDARD_UNIT_SET = new Set(STANDARD_UNITS.map((u) => u.toLowerCase()));

function toFormPackagingRows(
  units: ProductPackagingUnit[] | undefined,
  baseUnit: string
): PackagingFormRow[] {
  const hydrated = hydrateHierarchicalPackaging(units, baseUnit);
  return hydrated.map((u, idx) => ({
    key: `pkg-${idx}-${u.unitName}`,
    unitName: u.unitName,
    customUnitMode: !STANDARD_UNIT_SET.has((u.unitName || '').trim().toLowerCase()),
    containsQty: String(u.containsQty ?? u.conversionQty),
    parentUnitName: (u.parentUnitName || baseUnit).trim() || baseUnit,
    allowPurchase: u.allowPurchase !== false,
    allowSale: u.allowSale !== false,
    purchasePrice: u.purchasePrice ? String(u.purchasePrice) : '',
    salePrice: u.salePrice ? String(u.salePrice) : '',
    wholesalePrice: u.wholesalePrice ? String(u.wholesalePrice) : '',
    wholesaleMinQty: u.wholesaleMinQty ? String(u.wholesaleMinQty) : '',
    wholesaleMultipleQty: u.wholesaleMultipleQty ? String(u.wholesaleMultipleQty) : '',
    isDefaultPurchase: Boolean(u.isDefaultPurchase),
    isDefaultSale: Boolean(u.isDefaultSale),
  }));
}

function computeDerivedBasePrices(
  rows: PackagingFormRow[],
  baseUnit: string
): {
  purchase: number | null;
  sale: number | null;
  wholesale: number | null;
  sourceUnit: { purchase?: string; sale?: string; wholesale?: string };
  conversionsByKey: Map<string, number>;
} {
  const resolved = resolveCumulativeConversion(
    rows.map((r) => ({
      unitName: r.unitName.trim(),
      containsQty: Number(r.containsQty) || 0,
      parentUnitName: r.parentUnitName || baseUnit,
    })),
    baseUnit
  );

  const conversionsByKey = new Map<string, number>();
  const resolvedRows = rows.map((r) => {
    const conv = resolved.get(r.unitName.trim().toLowerCase())?.conversionQty || 0;
    conversionsByKey.set(r.key, conv);
    return { row: r, conv };
  });

  // Sort ascending by cumulative conversion so smallest configured package derives per-unit cost cleanly
  const sorted = [...resolvedRows]
    .filter((item) => item.conv > 0)
    .sort((a, b) => a.conv - b.conv);

  let purchase: number | null = null;
  let sale: number | null = null;
  let wholesale: number | null = null;
  const sourceUnit: { purchase?: string; sale?: string; wholesale?: string } = {};

  for (const { row, conv } of sorted) {
    const pVal = Number(row.purchasePrice);
    if (purchase === null && Number.isFinite(pVal) && pVal > 0) {
      purchase = roundMoney(pVal / conv);
      sourceUnit.purchase = row.unitName;
    }
    const sVal = Number(row.salePrice);
    if (sale === null && Number.isFinite(sVal) && sVal > 0) {
      sale = roundMoneyUp(sVal / conv);
      sourceUnit.sale = row.unitName;
    }
    const wVal = Number(row.wholesalePrice);
    if (wholesale === null && Number.isFinite(wVal) && wVal > 0) {
      wholesale = roundMoneyUp(wVal / conv);
      sourceUnit.wholesale = row.unitName;
    }
  }

  return { purchase, sale, wholesale, sourceUnit, conversionsByKey };
}

interface BelowCostWarning {
  key: string;
  unitLabel: string;
  priceType: 'Retail' | 'Wholesale';
  price: number;
  cost: number;
  message: string;
}

function getBelowCostWarnings(
  baseUnit: string,
  basePurchaseRaw: string,
  baseSaleRaw: string,
  baseWholesaleRaw: string,
  packagingUnits: PackagingFormRow[],
  conversionsByKey: Map<string, number>
): BelowCostWarning[] {
  const warnings: BelowCostWarning[] = [];
  const effectiveBase = baseUnit.trim() || 'Piece';
  const baseCost = Math.max(0, roundMoney(Number(basePurchaseRaw) || 0));
  const baseSaleTrimmed = baseSaleRaw.trim();
  const baseSaleNum = Number(baseSaleTrimmed);
  const baseSale =
    baseSaleTrimmed !== '' && Number.isFinite(baseSaleNum)
      ? Math.max(0, roundMoneyUp(baseSaleNum))
      : null;
  const baseWholesaleNum = Number(baseWholesaleRaw);
  const baseWholesale =
    Number.isFinite(baseWholesaleNum) && baseWholesaleNum > 0
      ? Math.max(0, roundMoneyUp(baseWholesaleNum))
      : 0;

  if (baseCost > 0) {
    if (baseSale !== null && baseSale < baseCost) {
      warnings.push({
        key: 'base-retail',
        unitLabel: effectiveBase,
        priceType: 'Retail',
        price: baseSale,
        cost: baseCost,
        message: `${effectiveBase}: Retail price (${formatPKR(baseSale, baseSale % 1 !== 0)}) is lower than purchase cost (${formatPKR(baseCost, baseCost % 1 !== 0)}).`,
      });
    }
    if (baseWholesale > 0 && baseWholesale < baseCost) {
      warnings.push({
        key: 'base-wholesale',
        unitLabel: effectiveBase,
        priceType: 'Wholesale',
        price: baseWholesale,
        cost: baseCost,
        message: `${effectiveBase}: Wholesale price (${formatPKR(baseWholesale, baseWholesale % 1 !== 0)}) is lower than purchase cost (${formatPKR(baseCost, baseCost % 1 !== 0)}).`,
      });
    }
  }

  packagingUnits.forEach((pkg, idx) => {
    const unitLabel = pkg.unitName.trim() || `Level ${idx + 1}`;
    const pkgBuyNum = Number(pkg.purchasePrice);
    const explicitPkgCost =
      Number.isFinite(pkgBuyNum) && pkgBuyNum > 0 ? Math.max(0, roundMoneyUp(pkgBuyNum)) : 0;
    const conv = conversionsByKey.get(pkg.key) || 0;
    const derivedPkgCost =
      explicitPkgCost === 0 && baseCost > 0 && conv > 0 ? roundMoney(baseCost * conv) : 0;
    const pkgCost = explicitPkgCost > 0 ? explicitPkgCost : derivedPkgCost;
    if (pkgCost <= 0) return;

    const pkgSaleTrimmed = pkg.salePrice.trim();
    const pkgSaleNum = Number(pkgSaleTrimmed);
    const pkgSale =
      pkgSaleTrimmed !== '' && Number.isFinite(pkgSaleNum)
        ? Math.max(0, roundMoneyUp(pkgSaleNum))
        : null;
    const pkgWholeNum = Number(pkg.wholesalePrice);
    const pkgWhole =
      Number.isFinite(pkgWholeNum) && pkgWholeNum > 0
        ? Math.max(0, roundMoneyUp(pkgWholeNum))
        : 0;

    if (pkgSale !== null && pkgSale < pkgCost) {
      warnings.push({
        key: `${pkg.key}-retail`,
        unitLabel,
        priceType: 'Retail',
        price: pkgSale,
        cost: pkgCost,
        message: `${unitLabel}: Retail price (${formatPKR(pkgSale, pkgSale % 1 !== 0)}) is lower than purchase cost (${formatPKR(pkgCost, pkgCost % 1 !== 0)}).`,
      });
    }
    if (pkgWhole > 0 && pkgWhole < pkgCost) {
      warnings.push({
        key: `${pkg.key}-wholesale`,
        unitLabel,
        priceType: 'Wholesale',
        price: pkgWhole,
        cost: pkgCost,
        message: `${unitLabel}: Wholesale price (${formatPKR(pkgWhole, pkgWhole % 1 !== 0)}) is lower than purchase cost (${formatPKR(pkgCost, pkgCost % 1 !== 0)}).`,
      });
    }
  });

  return warnings;
}

function normalizeProductIdentityPart(value?: string | null): string {
  return (value || '').trim().replace(/\s+/g, ' ').toLowerCase();
}

function getProductVariantOrSize(product: Product): string {
  return normalizeProductIdentityPart(
    (product as Product & { variant?: string }).variant || product.bottleSize
  );
}

const MAX_WEBSITE_IMAGE_DIM = 1024;
const WEBSITE_IMAGE_QUALITY = 0.85;

function canvasToBlobAsync(
  canvas: HTMLCanvasElement,
  mimeType: string,
  quality: number
): Promise<Blob | null> {
  return new Promise((resolve) => {
    canvas.toBlob((blob) => resolve(blob), mimeType, quality);
  });
}

async function compressImageForWebsite(file: File): Promise<{
  blob: Blob;
  contentType: string;
  extension: 'webp' | 'jpg';
}> {
  if (!file.type.startsWith('image/')) {
    throw new Error('Please select a valid image file.');
  }

  const objectUrl = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Could not decode the selected image.'));
      el.src = objectUrl;
    });

    const naturalW = img.naturalWidth || img.width;
    const naturalH = img.naturalHeight || img.height;
    if (!naturalW || !naturalH) {
      throw new Error('Selected image has invalid dimensions.');
    }

    let targetW = naturalW;
    let targetH = naturalH;
    if (naturalW > MAX_WEBSITE_IMAGE_DIM || naturalH > MAX_WEBSITE_IMAGE_DIM) {
      const scale = Math.min(MAX_WEBSITE_IMAGE_DIM / naturalW, MAX_WEBSITE_IMAGE_DIM / naturalH);
      targetW = Math.max(1, Math.round(naturalW * scale));
      targetH = Math.max(1, Math.round(naturalH * scale));
    }

    const canvas = document.createElement('canvas');
    canvas.width = targetW;
    canvas.height = targetH;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Image compression is not supported in this browser.');
    }
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, targetW, targetH);

    const webpBlob = await canvasToBlobAsync(canvas, 'image/webp', WEBSITE_IMAGE_QUALITY);
    if (webpBlob && webpBlob.type === 'image/webp') {
      return { blob: webpBlob, contentType: 'image/webp', extension: 'webp' };
    }

    const jpegBlob = await canvasToBlobAsync(canvas, 'image/jpeg', WEBSITE_IMAGE_QUALITY);
    if (jpegBlob && jpegBlob.size > 0) {
      return { blob: jpegBlob, contentType: 'image/jpeg', extension: 'jpg' };
    }

    throw new Error('Could not compress the selected image.');
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function buildInitialModalState(
  editing: Product | null,
  categories: Category[],
  suppliers: Supplier[]
): {
  form: ProductFormState;
  customBaseUnitMode: boolean;
  manualBaseOverrides: ManualBaseOverrides;
  showColdDrinkSection: boolean;
} {
  if (!editing) {
    return {
      form: {
        ...emptyForm,
        categoryId: categories[0]?.id || '',
        brandId: '',
        supplierId: suppliers[0]?.id || '',
      },
      customBaseUnitMode: false,
      manualBaseOverrides: { purchase: false, sale: false, wholesale: false },
      showColdDrinkSection: false,
    };
  }

  const hasBeverageOrReturnable = Boolean(
    editing.bottleSize || editing.storageLocation || editing.isReturnable
  );
  const effectiveBase = getEffectiveBaseUnit(editing);
  const pkgRows = toFormPackagingRows(editing.packagingUnits, effectiveBase);
  const derived = computeDerivedBasePrices(pkgRows, effectiveBase);

  return {
    form: {
      name: editing.name,
      categoryId: editing.categoryId,
      brandId: editing.brandId,
      purchasePrice: String(editing.purchasePrice),
      salePrice: String(editing.salePrice),
      wholesalePrice: String(editing.wholesalePrice ?? 0),
      wholesaleMinQty: editing.wholesaleMinQty ? String(editing.wholesaleMinQty) : '',
      wholesaleMultipleQty: editing.wholesaleMultipleQty ? String(editing.wholesaleMultipleQty) : '',
      currentStock: String(editing.currentStock),
      openingStockUnit: effectiveBase,
      minStockLevel: String(editing.minStockLevel),
      maxStockLevel: String(editing.maxStockLevel),
      baseUnit: effectiveBase,
      supplierId: editing.supplierId,
      expiryDate: editing.expiryDate || '',
      packagingUnits: pkgRows,
      originType: editing.originType || '',
      bottleSize: editing.bottleSize || '',
      storageLocation: editing.storageLocation || '',
      isReturnable: Boolean(editing.isReturnable),
      returnableUnitName: editing.returnableUnitName || '',
      depositPerReturnable: String(editing.depositPerReturnable ?? 0),
      emptyContainersOnHand: String(editing.emptyContainersOnHand ?? 0),
      image: editing.image || '',
      isActive: editing.isActive !== false,
    },
    customBaseUnitMode: !STANDARD_UNIT_SET.has(effectiveBase.toLowerCase()),
    manualBaseOverrides: {
      purchase:
        derived.purchase !== null &&
        Math.abs((Number(editing.purchasePrice) || 0) - derived.purchase) > 0.02,
      sale:
        derived.sale !== null &&
        Math.abs((Number(editing.salePrice) || 0) - derived.sale) > 0.02,
      wholesale:
        derived.wholesale !== null &&
        Math.abs((Number(editing.wholesalePrice) || 0) - derived.wholesale) > 0.02,
    },
    showColdDrinkSection: hasBeverageOrReturnable,
  };
}

export interface ProductFormModalProps {
  activeShopId: string;
  editing: Product | null;
  products: Product[];
  categories: Category[];
  brands: Brand[];
  suppliers: Supplier[];
  productTemplates: ProductTemplate[];
  categoryNameMap: Map<string, string>;
  categoryOptions: SearchableSelectOption[];
  supplierOptions: SearchableSelectOption[];
  indexedBrands: IndexedBrandsCatalog;
  frequentCategoryIds: string[];
  frequentBrandIds: string[];
  frequentSupplierIds: string[];
  frequentUnits: string[];
  unitOptions: SearchableSelectOption[];
  onClose: () => void;
  onOpenCatalogSettings?: () => void;
  onSwitchToEditProduct?: (product: Product) => void;
}

export function ProductFormModal({
  activeShopId,
  editing,
  products,
  categories,
  brands,
  suppliers,
  productTemplates,
  categoryNameMap,
  categoryOptions,
  supplierOptions,
  indexedBrands,
  frequentCategoryIds,
  frequentBrandIds,
  frequentSupplierIds,
  frequentUnits,
  unitOptions,
  onClose,
  onOpenCatalogSettings,
  onSwitchToEditProduct,
}: ProductFormModalProps) {
  const { showToast } = useToast();

  const [localEditing, setLocalEditing] = useState<Product | null>(null);
  const activeEditing = editing ?? localEditing;

  const [initialState] = useState(() =>
    buildInitialModalState(editing, categories, suppliers)
  );
  const [form, setForm] = useState<ProductFormState>(initialState.form);
  const [customBaseUnitMode, setCustomBaseUnitMode] = useState(
    initialState.customBaseUnitMode
  );
  const [manualBaseOverrides, setManualBaseOverrides] = useState<ManualBaseOverrides>(
    initialState.manualBaseOverrides
  );
  const [showColdDrinkSection, setShowColdDrinkSection] = useState(
    initialState.showColdDrinkSection
  );
  const [saving, setSaving] = useState(false);
  const savingLockRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmedDuplicateKey, setConfirmedDuplicateKey] = useState<string | null>(null);
  const photoInputRef = useRef<HTMLInputElement | null>(null);
  const [uploadingPhoto, setUploadingPhoto] = useState(false);
  const [photoError, setPhotoError] = useState<string | null>(null);
  const [photoSizeKb, setPhotoSizeKb] = useState<number | null>(null);

  // Quick inline add for Category / Brand / Supplier
  const [quickType, setQuickType] = useState<'category' | 'brand' | 'supplier' | null>(null);
  const [quickName, setQuickName] = useState('');
  const [quickPhone, setQuickPhone] = useState('');
  const [quickBrandCategoryIds, setQuickBrandCategoryIds] = useState<string[]>([]);
  const [quickSaving, setQuickSaving] = useState(false);
  const quickSavingLockRef = useRef(false);
  const [filterBrandsByCategory, setFilterBrandsByCategory] = useState(true);

  // Catalog suggestion picker & unknown product template creation
  const [templateSearch, setTemplateSearch] = useState('');
  const [debouncedTemplateSearch, setDebouncedTemplateSearch] = useState('');
  const [debouncedCustomName, setDebouncedCustomName] = useState('');
  const [appliedTemplate, setAppliedTemplate] = useState<ProductTemplate | null>(null);
  const [saveAsTemplate, setSaveAsTemplate] = useState(false);
  const [templateVariant, setTemplateVariant] = useState('');

  useEffect(() => {
    if (!templateSearch) return;
    const timer = window.setTimeout(() => {
      setDebouncedTemplateSearch(templateSearch);
    }, 135);
    return () => {
      window.clearTimeout(timer);
    };
  }, [templateSearch]);

  const templateSearchIndex = useMemo(
    () => (activeEditing ? null : createTemplateSearchIndex(productTemplates)),
    [activeEditing, productTemplates]
  );

  const modalBrandOptions = useMemo<SearchableSelectOption[]>(() => {
    const selectedCatId = form.categoryId;
    const basePool =
      filterBrandsByCategory && selectedCatId
        ? indexedBrands.activeByCategory.get(selectedCatId) || []
        : indexedBrands.activeAll;

    const resultList = [...basePool];
    if (form.brandId && !resultList.some((b) => b.id === form.brandId)) {
      const currentBrand = indexedBrands.byId.get(form.brandId);
      if (currentBrand) resultList.push(currentBrand);
    }

    if (!filterBrandsByCategory && selectedCatId) {
      const catSet = new Set(
        (indexedBrands.activeByCategory.get(selectedCatId) || []).map((b) => b.id)
      );
      resultList.sort((a, b) => {
        const aMatches = catSet.has(a.id);
        const bMatches = catSet.has(b.id);
        if (aMatches !== bMatches) return aMatches ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
    }

    return resultList.map((b) => {
      const baseOpt = indexedBrands.baseOptionById.get(b.id)!;
      const active = isBrandActive(b);
      const matchesCat = Boolean(
        selectedCatId && (b.categoryIds || []).includes(selectedCatId)
      );
      return {
        ...baseOpt,
        badge: !active ? 'Inactive' : matchesCat ? 'In Category' : undefined,
        badgeTone: !active ? 'warning' : matchesCat ? 'success' : undefined,
      };
    });
  }, [indexedBrands, form.categoryId, form.brandId, filterBrandsByCategory]);

  const modalBrandSuggestedIds = useMemo(() => {
    if (!form.categoryId) return frequentBrandIds;
    const categoryMatched = (
      indexedBrands.activeByCategory.get(form.categoryId) || []
    ).map((b) => b.id);
    const merged: string[] = [];
    for (const id of [...frequentBrandIds, ...categoryMatched]) {
      if (id && !merged.includes(id)) merged.push(id);
      if (merged.length >= 6) break;
    }
    return merged;
  }, [indexedBrands, form.categoryId, frequentBrandIds]);

  const quickBrandExactMatch = useMemo(() => {
    if (quickType !== 'brand' || !quickName.trim()) return null;
    return findExactBrandMatch(quickName, brands);
  }, [quickType, quickName, brands]);

  const quickBrandSimilarMatches = useMemo(() => {
    if (quickType !== 'brand' || !quickName.trim()) return [];
    return findSimilarBrands(quickName, brands, undefined, 4);
  }, [quickType, quickName, brands]);

  const effectiveTemplateSearch = templateSearch ? debouncedTemplateSearch : '';

  const suggestedTemplates = useMemo(() => {
    if (activeEditing || !templateSearchIndex) return [];
    return queryTemplateIndex(templateSearchIndex, {
      categoryId: form.categoryId || undefined,
      brandId: form.brandId || undefined,
      query: effectiveTemplateSearch,
    });
  }, [activeEditing, templateSearchIndex, form.categoryId, form.brandId, effectiveTemplateSearch]);

  const visibleSuggestedTemplates = useMemo(
    () => suggestedTemplates.slice(0, 40),
    [suggestedTemplates]
  );

  const existingProductKeys = useMemo(() => {
    const keys = new Set<string>();
    for (const p of products) {
      if (activeEditing && p.id === activeEditing.id) continue;
      const n = p.name.trim().toLowerCase();
      keys.add(`${n}::${p.brandId || ''}`);
      keys.add(n);
    }
    return keys;
  }, [products, activeEditing]);

  useEffect(() => {
    if (activeEditing || appliedTemplate) return;
    const trimmed = form.name.trim();
    if (trimmed.length < 3) return;
    const timer = window.setTimeout(() => {
      setDebouncedCustomName(trimmed);
    }, 150);
    return () => {
      window.clearTimeout(timer);
    };
  }, [activeEditing, appliedTemplate, form.name]);

  const customNameHints = useMemo(() => {
    if (activeEditing || appliedTemplate) return {};
    if (form.name.trim().length < 3 || debouncedCustomName.length < 3) return {};
    return suggestCategoryAndBrandFromName(debouncedCustomName, categories, brands);
  }, [activeEditing, appliedTemplate, form.name, debouncedCustomName, categories, brands]);

  const productsByNormalizedName = useMemo(() => {
    const map = new Map<string, Product[]>();
    for (const p of products) {
      const key = normalizeProductIdentityPart(p.name);
      if (!key) continue;
      const list = map.get(key);
      if (list) list.push(p);
      else map.set(key, [p]);
    }
    return map;
  }, [products]);

  const formVariantOrSize = normalizeProductIdentityPart(
    form.bottleSize || (saveAsTemplate ? templateVariant : '')
  );

  const duplicateProductMatch = useMemo(() => {
    const q = normalizeProductIdentityPart(form.name);
    if (!q) return null;
    const candidates = productsByNormalizedName.get(q);
    if (!candidates) return null;
    const targetBrandId = (form.brandId || '').trim();
    const targetCategoryId = (form.categoryId || '').trim();
    return (
      candidates.find(
        (p) =>
          (!activeEditing || p.id !== activeEditing.id) &&
          (p.brandId || '').trim() === targetBrandId &&
          (p.categoryId || '').trim() === targetCategoryId &&
          getProductVariantOrSize(p) === formVariantOrSize
      ) || null
    );
  }, [
    productsByNormalizedName,
    form.name,
    form.brandId,
    form.categoryId,
    formVariantOrSize,
    activeEditing,
  ]);

  const duplicateIdentityKey = useMemo(() => {
    if (activeEditing || !duplicateProductMatch) return '';
    return `${duplicateProductMatch.id}::${normalizeProductIdentityPart(form.name)}::${(form.brandId || '').trim()}::${(form.categoryId || '').trim()}::${formVariantOrSize}`;
  }, [
    activeEditing,
    duplicateProductMatch,
    form.name,
    form.brandId,
    form.categoryId,
    formVariantOrSize,
  ]);

  const isDuplicateConfirmed = Boolean(
    duplicateIdentityKey && confirmedDuplicateKey === duplicateIdentityKey
  );

  const handleSwitchToExistingProduct = () => {
    if (!duplicateProductMatch || savingLockRef.current) return;
    if (onSwitchToEditProduct) {
      onSwitchToEditProduct(duplicateProductMatch);
      return;
    }
    const nextState = buildInitialModalState(duplicateProductMatch, categories, suppliers);
    setLocalEditing(duplicateProductMatch);
    setForm(nextState.form);
    setCustomBaseUnitMode(nextState.customBaseUnitMode);
    setManualBaseOverrides(nextState.manualBaseOverrides);
    setShowColdDrinkSection(nextState.showColdDrinkSection);
    setAppliedTemplate(null);
    setSaveAsTemplate(false);
    setTemplateVariant('');
    setConfirmedDuplicateKey(null);
    setPhotoError(null);
    setPhotoSizeKb(null);
    setError(null);
  };

  const baseUnitOptions = useMemo<SearchableSelectOption[]>(() => {
    const baseLower = form.baseUnit.trim().toLowerCase();
    const list = [...unitOptions];
    if (form.baseUnit.trim() && !STANDARD_UNIT_SET.has(baseLower)) {
      list.unshift({
        value: form.baseUnit.trim(),
        label: form.baseUnit.trim(),
        subtitle: 'Custom stock unit',
      });
    }
    return list;
  }, [unitOptions, form.baseUnit]);

  const packagingCalc = useMemo(
    () => computeDerivedBasePrices(form.packagingUnits, form.baseUnit || 'Piece'),
    [form.packagingUnits, form.baseUnit]
  );

  const openingStockConversion = useMemo(() => {
    const selected = (form.openingStockUnit || form.baseUnit).trim().toLowerCase();
    if (!selected || selected === (form.baseUnit || 'Piece').trim().toLowerCase()) return 1;
    const match = form.packagingUnits.find(
      (r) => r.unitName.trim().toLowerCase() === selected
    );
    if (!match) return 1;
    return packagingCalc.conversionsByKey.get(match.key) || 1;
  }, [form.openingStockUnit, form.baseUnit, form.packagingUnits, packagingCalc]);

  const liveMarginPct = useMemo(
    () => calcProfitMarginPct(Number(form.purchasePrice) || 0, Number(form.salePrice) || 0),
    [form.purchasePrice, form.salePrice]
  );

  const belowCostWarnings = useMemo(
    () =>
      getBelowCostWarnings(
        form.baseUnit,
        form.purchasePrice,
        form.salePrice,
        form.wholesalePrice,
        form.packagingUnits,
        packagingCalc.conversionsByKey
      ),
    [
      form.baseUnit,
      form.purchasePrice,
      form.salePrice,
      form.wholesalePrice,
      form.packagingUnits,
      packagingCalc.conversionsByKey,
    ]
  );

  const belowCostWarningByKey = useMemo(() => {
    const map = new Map<string, BelowCostWarning>();
    for (const w of belowCostWarnings) {
      map.set(w.key, w);
    }
    return map;
  }, [belowCostWarnings]);

  const applyAutoPricesToForm = (
    nextForm: ProductFormState,
    overrides: ManualBaseOverrides
  ): ProductFormState => {
    const derived = computeDerivedBasePrices(
      nextForm.packagingUnits,
      nextForm.baseUnit || 'Piece'
    );
    return {
      ...nextForm,
      purchasePrice:
        !overrides.purchase && derived.purchase !== null
          ? String(derived.purchase)
          : nextForm.purchasePrice,
      salePrice:
        !overrides.sale && derived.sale !== null
          ? String(derived.sale)
          : nextForm.salePrice,
      wholesalePrice:
        !overrides.wholesale && derived.wholesale !== null
          ? String(derived.wholesale)
          : nextForm.wholesalePrice,
    };
  };

  const applyProductTemplate = (tpl: ProductTemplate) => {
    const resolvedCatId =
      categories.find((c) => c.id === tpl.categoryId)?.id ||
      categories.find((c) => c.name.toLowerCase() === tpl.categoryName.toLowerCase())?.id ||
      form.categoryId;

    const resolvedBrandId =
      brands.find((b) => b.id === tpl.brandId)?.id ||
      brands.find((b) => b.name.toLowerCase() === tpl.brandName.toLowerCase())?.id ||
      '';

    const effectiveBase = (tpl.baseUnit || 'Piece').trim() || 'Piece';
    const pkgRows: PackagingFormRow[] = (tpl.packagingUnits || []).map((u, idx) => ({
      key: `tpl-${tpl.id}-${idx}`,
      unitName: u.unitName,
      customUnitMode: !STANDARD_UNIT_SET.has((u.unitName || '').trim().toLowerCase()),
      containsQty: String(u.containsQty ?? u.conversionQty ?? 1),
      parentUnitName: (u.parentUnitName || effectiveBase).trim() || effectiveBase,
      allowPurchase: u.allowPurchase !== false,
      allowSale: u.allowSale !== false,
      purchasePrice: '',
      salePrice: '',
      wholesalePrice: '',
      wholesaleMinQty: '',
      wholesaleMultipleQty: '',
      isDefaultPurchase: Boolean(u.isDefaultPurchase),
      isDefaultSale: Boolean(u.isDefaultSale),
    }));

    setForm((prev) => ({
      ...prev,
      name: tpl.name,
      categoryId: resolvedCatId,
      brandId: resolvedBrandId,
      originType: tpl.originType || '',
      baseUnit: effectiveBase,
      openingStockUnit: effectiveBase,
      packagingUnits: pkgRows,
      purchasePrice:
        tpl.suggestedPurchasePrice !== undefined && tpl.suggestedPurchasePrice > 0
          ? String(tpl.suggestedPurchasePrice)
          : '',
      salePrice:
        tpl.suggestedSalePrice !== undefined && tpl.suggestedSalePrice > 0
          ? String(roundMoneyUp(tpl.suggestedSalePrice))
          : '',
      wholesalePrice:
        tpl.suggestedWholesalePrice !== undefined && tpl.suggestedWholesalePrice > 0
          ? String(roundMoneyUp(tpl.suggestedWholesalePrice))
          : '0',
      wholesaleMinQty: '',
      wholesaleMultipleQty: '',
      bottleSize: tpl.bottleSize || '',
      storageLocation: tpl.storageLocation || '',
      isReturnable: Boolean(tpl.isReturnable),
      returnableUnitName: tpl.returnableUnitName || '',
    }));
    setCustomBaseUnitMode(!STANDARD_UNIT_SET.has(effectiveBase.toLowerCase()));
    setManualBaseOverrides({ purchase: false, sale: false, wholesale: false });
    setShowColdDrinkSection(Boolean(tpl.isReturnable));
    setAppliedTemplate(tpl);
    setSaveAsTemplate(false);
    setTemplateVariant('');
    setError(null);
  };

  const handleBaseUnitChange = (newBaseRaw: string) => {
    const newBase = newBaseRaw.trim() || 'Piece';
    setForm((prev) => {
      const oldBase = prev.baseUnit.trim() || 'Piece';
      const oldBaseLower = oldBase.toLowerCase();
      const nextRows = prev.packagingUnits.map((r) =>
        r.parentUnitName.trim().toLowerCase() === oldBaseLower
          ? { ...r, parentUnitName: newBase }
          : r
      );
      const nextOpeningUnit =
        prev.openingStockUnit.trim().toLowerCase() === oldBaseLower
          ? newBase
          : prev.openingStockUnit;
      const updatedForm: ProductFormState = {
        ...prev,
        baseUnit: newBase,
        openingStockUnit: nextOpeningUnit,
        packagingUnits: nextRows,
      };
      return applyAutoPricesToForm(updatedForm, manualBaseOverrides);
    });
  };

  const handleAddPackagingRow = () => {
    if (form.packagingUnits.length >= MAX_PACKAGING_LEVELS) {
      setError(`Maximum of ${MAX_PACKAGING_LEVELS} packaging levels supported per product.`);
      return;
    }

    const usedUnits = new Set([
      form.baseUnit.toLowerCase(),
      ...form.packagingUnits.map((r) => r.unitName.toLowerCase()),
    ]);
    const preferredOrder = ['Packet', 'Pack', 'Box', 'Carton', 'Crate', 'Dozen', 'Bundle', 'Set'];
    const defaultPick =
      preferredOrder.find((u) => !usedUnits.has(u.toLowerCase())) ||
      STANDARD_UNITS.find((u) => !usedUnits.has(u.toLowerCase())) ||
      `Level ${form.packagingUnits.length + 1}`;

    setForm((prev) => {
      const previousLevel = prev.packagingUnits[prev.packagingUnits.length - 1];
      const defaultParent = previousLevel?.unitName.trim() || prev.baseUnit.trim() || 'Piece';
      return {
        ...prev,
        packagingUnits: [
          ...prev.packagingUnits,
          {
            key: `pkg-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            unitName: defaultPick,
            customUnitMode: !STANDARD_UNIT_SET.has(defaultPick.toLowerCase()),
            containsQty: '',
            parentUnitName: defaultParent,
            allowPurchase: true,
            allowSale: true,
            purchasePrice: '',
            salePrice: '',
            wholesalePrice: '',
            wholesaleMinQty: '',
            wholesaleMultipleQty: '',
            isDefaultPurchase: prev.packagingUnits.length === 0,
            isDefaultSale: false,
          },
        ],
      };
    });
  };

  const updatePackagingRow = (key: string, patch: Partial<PackagingFormRow>) => {
    setForm((prev) => {
      const targetBefore = prev.packagingUnits.find((r) => r.key === key);
      const oldNameLower = targetBefore?.unitName.trim().toLowerCase() || '';
      const newName =
        patch.unitName !== undefined ? patch.unitName : targetBefore?.unitName || '';

      const nextRows = prev.packagingUnits.map((row) => {
        if (row.key === key) {
          return { ...row, ...patch };
        }
        let nextRow = row;
        // Keep default flags exclusive across packaging rows
        if (patch.isDefaultPurchase) {
          nextRow = { ...nextRow, isDefaultPurchase: false };
        }
        if (patch.isDefaultSale) {
          nextRow = { ...nextRow, isDefaultSale: false };
        }
        // Cascade rename if another level references this package as its parentUnitName
        if (
          patch.unitName !== undefined &&
          oldNameLower &&
          nextRow.parentUnitName.trim().toLowerCase() === oldNameLower
        ) {
          nextRow = { ...nextRow, parentUnitName: newName.trim() || prev.baseUnit };
        }
        return nextRow;
      });

      const nextOpeningUnit =
        patch.unitName !== undefined &&
        oldNameLower &&
        prev.openingStockUnit.trim().toLowerCase() === oldNameLower
          ? newName.trim() || prev.baseUnit
          : prev.openingStockUnit;

      return applyAutoPricesToForm(
        {
          ...prev,
          openingStockUnit: nextOpeningUnit,
          packagingUnits: nextRows,
        },
        manualBaseOverrides
      );
    });
  };

  const removePackagingRow = (key: string) => {
    setForm((prev) => {
      const removed = prev.packagingUnits.find((r) => r.key === key);
      const removedNameLower = removed?.unitName.trim().toLowerCase() || '';
      const fallbackParent = removed?.parentUnitName || prev.baseUnit;
      const fallbackContains = Number(removed?.containsQty) || 1;

      const nextRows = prev.packagingUnits
        .filter((r) => r.key !== key)
        .map((row) => {
          if (removedNameLower && row.parentUnitName.trim().toLowerCase() === removedNameLower) {
            const curContains = Number(row.containsQty) || 0;
            return {
              ...row,
              parentUnitName: fallbackParent,
              containsQty:
                curContains > 0 && fallbackContains > 0
                  ? String(roundStockQty(curContains * fallbackContains))
                  : row.containsQty,
            };
          }
          return row;
        });

      const nextOpeningUnit =
        removedNameLower && prev.openingStockUnit.trim().toLowerCase() === removedNameLower
          ? prev.baseUnit
          : prev.openingStockUnit;

      return applyAutoPricesToForm(
        {
          ...prev,
          openingStockUnit: nextOpeningUnit,
          packagingUnits: nextRows,
        },
        manualBaseOverrides
      );
    });
  };

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    if (!activeShopId || savingLockRef.current) return;
    setError(null);

    if (!form.name.trim()) {
      setError('Product name is required.');
      return;
    }

    if (!activeEditing && duplicateProductMatch && !isDuplicateConfirmed) {
      setError(
        `Product "${duplicateProductMatch.name}" already exists for this brand, category, and variant/size. Click "Edit Existing Product" or confirm creating a separate product.`
      );
      return;
    }

    const baseUnit = form.baseUnit.trim() || 'Piece';
    const seenUnits = new Set<string>([baseUnit.toLowerCase()]);

    for (const pkg of form.packagingUnits) {
      const unitName = pkg.unitName.trim();
      const contains = Number(pkg.containsQty);
      if (!unitName) {
        setError('Each packaging level must specify a Package Name.');
        return;
      }
      if (seenUnits.has(unitName.toLowerCase())) {
        setError(`Duplicate unit "${unitName}" in packaging configuration.`);
        return;
      }
      if (!Number.isFinite(contains) || contains <= 0) {
        setError(`Enter how many ${pkg.parentUnitName || baseUnit}s are inside 1 ${unitName} (> 0).`);
        return;
      }
      seenUnits.add(unitName.toLowerCase());
    }

    const hierarchyMap = resolveCumulativeConversion(
      form.packagingUnits.map((r) => ({
        unitName: r.unitName.trim(),
        containsQty: Number(r.containsQty) || 0,
        parentUnitName: r.parentUnitName.trim() || baseUnit,
      })),
      baseUnit
    );

    const packagingUnits: ProductPackagingUnit[] = [];
    for (const pkg of form.packagingUnits) {
      const unitName = pkg.unitName.trim();
      const resolved = hierarchyMap.get(unitName.toLowerCase());
      if (!resolved || resolved.conversionQty <= 0) {
        setError(`Could not resolve conversion for ${unitName}. Check parent packaging chain.`);
        return;
      }
      if (pkg.wholesaleMinQty.trim() !== '') {
        const minQ = Number(pkg.wholesaleMinQty);
        if (!Number.isFinite(minQ) || minQ <= 0) {
          setError(`Wholesale Min Qty for ${unitName} must be greater than zero.`);
          return;
        }
      }
      if (pkg.wholesaleMultipleQty.trim() !== '') {
        const multQ = Number(pkg.wholesaleMultipleQty);
        if (!Number.isFinite(multQ) || multQ <= 0) {
          setError(`Wholesale Multiple Qty for ${unitName} must be greater than zero.`);
          return;
        }
      }
      const pkgMinQty = sanitizePositiveRuleQty(pkg.wholesaleMinQty);
      const pkgMultQty = sanitizePositiveRuleQty(pkg.wholesaleMultipleQty);
      const pkgMoqErr = validateWholesaleMoqAndMultiple(unitName, pkgMinQty, pkgMultQty);
      if (pkgMoqErr) {
        setError(pkgMoqErr);
        return;
      }
      packagingUnits.push({
        unitName,
        conversionQty: resolved.conversionQty,
        containsQty: resolved.containsQty,
        parentUnitName: resolved.parentUnitName,
        allowPurchase: pkg.allowPurchase,
        allowSale: pkg.allowSale,
        purchasePrice: Math.max(0, roundMoneyUp(Number(pkg.purchasePrice) || 0)),
        salePrice: Math.max(0, roundMoneyUp(Number(pkg.salePrice) || 0)),
        wholesalePrice: Math.max(0, roundMoneyUp(Number(pkg.wholesalePrice) || 0)),
        ...(pkgMinQty !== undefined ? { wholesaleMinQty: pkgMinQty } : {}),
        ...(pkgMultQty !== undefined ? { wholesaleMultipleQty: pkgMultQty } : {}),
        isDefaultPurchase: pkg.isDefaultPurchase,
        isDefaultSale: pkg.isDefaultSale,
      });
    }

    if (form.wholesaleMinQty.trim() !== '') {
      const baseMinQ = Number(form.wholesaleMinQty);
      if (!Number.isFinite(baseMinQ) || baseMinQ <= 0) {
        setError(`Wholesale Min Qty for ${baseUnit} must be greater than zero.`);
        return;
      }
    }
    if (form.wholesaleMultipleQty.trim() !== '') {
      const baseMultQ = Number(form.wholesaleMultipleQty);
      if (!Number.isFinite(baseMultQ) || baseMultQ <= 0) {
        setError(`Wholesale Multiple Qty for ${baseUnit} must be greater than zero.`);
        return;
      }
    }
    const baseWholesaleMinQty = sanitizePositiveRuleQty(form.wholesaleMinQty);
    const baseWholesaleMultipleQty = sanitizePositiveRuleQty(form.wholesaleMultipleQty);
    const baseMoqErr = validateWholesaleMoqAndMultiple(
      baseUnit,
      baseWholesaleMinQty,
      baseWholesaleMultipleQty
    );
    if (baseMoqErr) {
      setError(baseMoqErr);
      return;
    }

    if (belowCostWarnings.length > 0) {
      const details = belowCostWarnings.map((w) => `• ${w.message}`).join('\n');
      const confirmed = window.confirm(
        `Warning: One or more selling prices are below purchase cost:\n\n${details}\n\nDo you want to save anyway (e.g., for an intentional clearance sale)?`
      );
      if (!confirmed) {
        return;
      }
    }

    const fallbackOtherCat = categories.find(
      (c) => c.id === 'cat_other' || normalizeCategoryKey(c.name) === 'other products'
    );
    const cat = categories.find((c) => c.id === form.categoryId) || fallbackOtherCat;
    const brand = brands.find((b) => b.id === form.brandId);
    const sup = suppliers.find((s) => s.id === form.supplierId);

    savingLockRef.current = true;
    setSaving(true);
    try {
      const payload = {
        name: form.name.trim(),
        categoryId: cat?.id || '',
        categoryName: cat?.name || 'Other Products',
        brandId: brand?.id || '',
        brandName: brand?.name || 'Generic',
        purchasePrice: Math.max(0, roundMoney(Number(form.purchasePrice) || 0)),
        salePrice: Math.max(0, roundMoneyUp(Number(form.salePrice) || 0)),
        wholesalePrice: Math.max(0, roundMoneyUp(Number(form.wholesalePrice) || 0)),
        wholesaleMinQty: baseWholesaleMinQty,
        wholesaleMultipleQty: baseWholesaleMultipleQty,
        minStockLevel: Number(form.minStockLevel) || 0,
        maxStockLevel: Number(form.maxStockLevel) || 0,
        unit: baseUnit,
        baseUnit,
        packagingUnits,
        originType: form.originType,
        bottleSize: form.bottleSize.trim(),
        storageLocation: form.storageLocation.trim(),
        isReturnable: form.isReturnable,
        returnableUnitName: form.isReturnable ? form.returnableUnitName.trim() : '',
        depositPerReturnable: form.isReturnable
          ? Math.max(0, roundMoneyUp(Number(form.depositPerReturnable) || 0))
          : 0,
        emptyContainersOnHand: form.isReturnable
          ? Math.max(0, Number(form.emptyContainersOnHand) || 0)
          : 0,
        supplierId: sup?.id || '',
        supplierName: sup?.name || 'Walk-in / Direct',
        expiryDate: form.expiryDate || '',
        ...(form.image.trim() || activeEditing?.image ? { image: form.image.trim() } : {}),
        isActive: form.isActive,
      };

      if (activeEditing) {
        await updateProduct(activeShopId, activeEditing.id, payload);
        showToast({ title: 'Product updated', message: payload.name, tone: 'success' });
      } else {
        const openingBaseQty = roundStockQty(
          Math.max(0, Number(form.currentStock) || 0) * (openingStockConversion || 1)
        );
        await createProduct(activeShopId, {
          ...payload,
          currentStock: openingBaseQty,
        });

        let savedToCatalog = false;
        if (saveAsTemplate) {
          const candKey = normalizeTemplateKey(
            payload.categoryId,
            payload.brandId,
            payload.name,
            templateVariant
          );
          const alreadyExists = productTemplates.some(
            (t) =>
              normalizeTemplateKey(t.categoryId, t.brandId, t.name, t.variant) === candKey
          );
          if (!alreadyExists) {
            try {
              await createProductTemplate(activeShopId, {
                name: payload.name,
                categoryId: payload.categoryId,
                categoryName: payload.categoryName,
                brandId: payload.brandId,
                brandName: payload.brandName,
                variant: templateVariant.trim(),
                originType: payload.originType,
                baseUnit: payload.baseUnit,
                defaultPurchaseUnit:
                  payload.packagingUnits.find((u) => u.isDefaultPurchase)?.unitName ||
                  payload.baseUnit,
                defaultSaleUnit:
                  payload.packagingUnits.find((u) => u.isDefaultSale)?.unitName ||
                  payload.baseUnit,
                packagingUnits: payload.packagingUnits.map((u) => ({
                  unitName: u.unitName,
                  containsQty: u.containsQty || u.conversionQty,
                  parentUnitName: u.parentUnitName || payload.baseUnit,
                  conversionQty: u.conversionQty,
                  allowPurchase: u.allowPurchase,
                  allowSale: u.allowSale,
                  isDefaultPurchase: u.isDefaultPurchase,
                  isDefaultSale: u.isDefaultSale,
                  needsConfirmation: false,
                })),
                hasUnconfirmedPackaging: false,
                suggestedPurchasePrice:
                  payload.purchasePrice > 0 ? payload.purchasePrice : undefined,
                suggestedSalePrice: payload.salePrice > 0 ? payload.salePrice : undefined,
                priceSource:
                  payload.salePrice > 0 || payload.purchasePrice > 0
                    ? 'Saved from Shop Product'
                    : undefined,
                bottleSize: payload.bottleSize,
                storageLocation: payload.storageLocation,
                isReturnable: payload.isReturnable,
                returnableUnitName: payload.returnableUnitName,
                trackExpiry: Boolean(payload.expiryDate),
                isActive: true,
                isCustom: true,
              });
              savedToCatalog = true;
            } catch (tplErr) {
              console.warn('Catalog template creation skipped:', tplErr);
            }
          }
        }

        showToast({
          title: 'Product added',
          message: savedToCatalog
            ? `${payload.name} (also saved to Catalog Suggestions)`
            : payload.name,
          tone: 'success',
        });
      }
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to save product.');
    } finally {
      savingLockRef.current = false;
      setSaving(false);
    }
  };

  const handleQuickCreate = async () => {
    if (!activeShopId || !quickName.trim() || quickSavingLockRef.current) return;
    quickSavingLockRef.current = true;
    setQuickSaving(true);
    try {
      if (quickType === 'category') {
        const trimmed = quickName.trim();
        if (isImportedCategoryName(trimmed)) {
          showToast({
            title: 'Use Product Origin instead',
            message:
              'Select "Imported" in Origin Classification rather than creating an Imported category.',
            tone: 'info',
          });
          setQuickName('');
          setQuickType(null);
          return;
        }
        const canonicalName = resolveCanonicalCategoryName(trimmed);
        const canonicalKey = normalizeCategoryKey(canonicalName);
        const existingCat = categories.find(
          (c) => normalizeCategoryKey(resolveCanonicalCategoryName(c.name)) === canonicalKey
        );
        if (existingCat) {
          setForm((f) => ({ ...f, categoryId: existingCat.id }));
          showToast({
            title: 'Existing category selected',
            message: `Using "${existingCat.name}".`,
            tone: 'info',
            durationMs: 3000,
          });
        } else {
          const id = await createCategory(activeShopId, canonicalName, '');
          setForm((f) => ({ ...f, categoryId: id }));
        }
      } else if (quickType === 'brand') {
        const trimmedBrand = quickName.trim().replace(/\s+/g, ' ');
        if (quickBrandExactMatch) {
          setForm((f) => ({ ...f, brandId: quickBrandExactMatch.id }));
          showToast({
            title: 'Existing brand selected',
            message: `Using "${quickBrandExactMatch.name}" to prevent duplicate brands.`,
            tone: 'info',
            durationMs: 3500,
          });
          setQuickName('');
          setQuickBrandCategoryIds([]);
          setQuickType(null);
          return;
        }
        const id = await createBrand(activeShopId, {
          name: trimmedBrand,
          categoryIds: quickBrandCategoryIds,
          isActive: true,
        });
        setForm((f) => ({ ...f, brandId: id }));
        showToast({
          title: 'Brand added to library',
          message: `"${trimmedBrand}" is now available across products.`,
          tone: 'success',
          durationMs: 3000,
        });
      } else if (quickType === 'supplier') {
        const id = await createSupplier(activeShopId, {
          name: quickName,
          phone: quickPhone,
          address: '',
          notes: '',
        });
        setForm((f) => ({ ...f, supplierId: id }));
      }
      setQuickName('');
      setQuickPhone('');
      setQuickBrandCategoryIds([]);
      setQuickType(null);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to create item.';
      setError(msg);
      showToast({ title: 'Could not add item', message: msg, tone: 'error' });
    } finally {
      quickSavingLockRef.current = false;
      setQuickSaving(false);
    }
  };

  const handlePhotoFileChange = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;

    if (!activeShopId || !auth.currentUser) {
      setPhotoError('Please sign in as the shop owner to upload product photos.');
      return;
    }

    setPhotoError(null);
    setPhotoSizeKb(null);
    setUploadingPhoto(true);
    try {
      const { blob, contentType, extension } = await compressImageForWebsite(file);
      const [{ getApp }, { getStorage, ref, uploadBytes, getDownloadURL }] = await Promise.all([
        import('firebase/app'),
        import('firebase/storage'),
      ]);
      const storage = getStorage(getApp());
      const slug = (form.name || activeEditing?.name || '')
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 80)
        .replace(/-+$/g, '') || 'product';
      const storagePath = `products/${activeShopId}/${slug}.${extension}`;
      const storageRef = ref(storage, storagePath);
      const uploadResult = await uploadBytes(storageRef, blob, {
        contentType,
        cacheControl: 'public, max-age=31536000, immutable',
      });
      const downloadUrl = await getDownloadURL(uploadResult.ref);

      setForm((prev) => ({ ...prev, image: downloadUrl }));
      setPhotoSizeKb(Math.max(1, Math.round(blob.size / 1024)));
      showToast({
        title: 'Photo uploaded',
        message: 'Save the product to publish this photo on the website.',
        tone: 'success',
        durationMs: 3500,
      });
    } catch (err) {
      const code =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      const msg =
        code === 'storage/unauthorized'
          ? 'Storage permission denied. Check Firebase Storage rules for products/.'
          : err instanceof Error
            ? err.message
            : 'Failed to upload product photo.';
      setPhotoError(msg);
      showToast({ title: 'Photo upload failed', message: msg, tone: 'error' });
    } finally {
      setUploadingPhoto(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-end sm:items-center justify-center p-0 sm:p-4">
      <div className="cm-surface border rounded-t-2xl sm:rounded-xl w-full max-w-3xl max-h-[94vh] flex flex-col shadow-xl">
        <div className="px-4 py-3 sm:px-5 border-b border-[var(--cm-border)] flex items-center justify-between shrink-0">
          <h3 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
            {activeEditing ? 'Edit Product & Packaging' : 'Add New Product & Packaging'}
          </h3>
          <button
            type="button"
            onClick={onClose}
            className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] rounded-lg cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="flex flex-col min-h-0 flex-1">
          <div className="p-4 sm:p-5 space-y-4 overflow-y-auto flex-1">
            {error && (
              <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
                {error}
              </div>
            )}

            {/* Step 1: Category & Brand + Catalog Product Suggestions */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-[var(--cm-text-secondary)]">
                    1. Category
                  </label>
                  <button
                    type="button"
                    onClick={() => setQuickType('category')}
                    className="text-xs text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    + New
                  </button>
                </div>
                <SearchableSelect
                  ariaLabel="Select category"
                  suggestionScope="category"
                  suggestedValues={frequentCategoryIds}
                  options={categoryOptions}
                  value={form.categoryId}
                  onChange={(val) => {
                    setForm((prev) => {
                      let nextBrandId = prev.brandId;
                      if (val && nextBrandId && filterBrandsByCategory) {
                        const br = brands.find((b) => b.id === nextBrandId);
                        if (br && !(br.categoryIds || []).includes(val)) {
                          nextBrandId = '';
                        }
                      }
                      return { ...prev, categoryId: val, brandId: nextBrandId };
                    });
                  }}
                  emptyOptionLabel="All Categories / Other"
                  placeholder="Search category..."
                  searchPlaceholder="Type category name..."
                />
              </div>

              <div>
                <div className="flex items-center justify-between gap-2 mb-1">
                  <label className="text-xs font-medium text-[var(--cm-text-secondary)]">
                    2. Brand
                  </label>
                  <div className="flex items-center gap-2">
                    {form.categoryId && (
                      <button
                        type="button"
                        onClick={() => setFilterBrandsByCategory((prev) => !prev)}
                        className={`text-[11px] font-medium px-1.5 py-0.5 rounded border cursor-pointer transition-colors ${
                          filterBrandsByCategory
                            ? 'bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)] border-[var(--cm-accent-border)]'
                            : 'text-[var(--cm-text-muted)] border-[var(--cm-border)] hover:text-[var(--cm-text-primary)]'
                        }`}
                        title="Show only brands associated with the selected category"
                      >
                        {filterBrandsByCategory ? 'Category Only' : 'All Brands'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setQuickType('brand');
                        setQuickName('');
                        setQuickBrandCategoryIds(form.categoryId ? [form.categoryId] : []);
                      }}
                      className="text-xs text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                    >
                      + New
                    </button>
                  </div>
                </div>
                <SearchableSelect
                  ariaLabel="Select brand"
                  suggestionScope="brand"
                  suggestedValues={modalBrandSuggestedIds}
                  options={modalBrandOptions}
                  value={form.brandId}
                  onChange={(val) => setForm((prev) => ({ ...prev, brandId: val }))}
                  emptyOptionLabel="Generic / Unbranded"
                  placeholder="Search brand..."
                  searchPlaceholder="Type brand name (or choose Generic)..."
                  createFromQueryLabel="Add brand"
                  onCreateFromQuery={(typed) => {
                    setQuickType('brand');
                    setQuickName(typed);
                    setQuickBrandCategoryIds(form.categoryId ? [form.categoryId] : []);
                  }}
                />
              </div>
            </div>

            {/* One-Tap Catalog Suggestions (Add Mode) */}
            {!activeEditing && (
              <div className="p-3 cm-subtle border rounded-xl space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <Sparkles className="w-3.5 h-3.5 text-[var(--cm-accent-text)] shrink-0" />
                    <span className="text-xs font-semibold text-[var(--cm-text-primary)]">
                      Suggested Catalog Products ({suggestedTemplates.length})
                    </span>
                  </div>
                  <div className="flex items-center gap-2.5">
                    <span className="text-[11px] text-[var(--cm-text-muted)]">
                      Tap a product to auto-fill
                    </span>
                    {onOpenCatalogSettings && (
                      <button
                        type="button"
                        onClick={() => {
                          onClose();
                          onOpenCatalogSettings();
                        }}
                        className="text-[11px] font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                      >
                        Manage Catalog
                      </button>
                    )}
                  </div>
                </div>

                <div className="relative">
                  <Search className="w-3.5 h-3.5 text-[var(--cm-text-muted)] absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                  <input
                    type="text"
                    placeholder="Search suggestions by product, size, variant (e.g. Molfix 50, Pepsi 1.5L, Lifebuoy)..."
                    value={templateSearch}
                    onChange={(e) => {
                      const next = e.target.value;
                      setTemplateSearch(next);
                      if (!next) setDebouncedTemplateSearch('');
                    }}
                    className="cm-input w-full pl-8 pr-7 py-1.5 text-xs sm:text-sm border rounded-lg"
                  />
                  {templateSearch && (
                    <button
                      type="button"
                      onClick={() => {
                        setTemplateSearch('');
                        setDebouncedTemplateSearch('');
                      }}
                      aria-label="Clear suggestion search"
                      className="absolute right-2 top-1/2 -translate-y-1/2 p-0.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
                    >
                      <X className="w-3.5 h-3.5" />
                    </button>
                  )}
                </div>

                {appliedTemplate && (
                  <div className="p-2.5 cm-surface border border-[var(--cm-accent-border)] rounded-lg space-y-1 text-xs">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 font-semibold text-[var(--cm-accent-text)]">
                        <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />
                        Auto-filled: {appliedTemplate.name}
                      </span>
                      <button
                        type="button"
                        onClick={() => setAppliedTemplate(null)}
                        className="text-[11px] text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
                      >
                        Dismiss
                      </button>
                    </div>
                    {appliedTemplate.hasUnconfirmedPackaging && (
                      <div className="flex items-start gap-1.5 text-[11px] text-[var(--cm-warning)]">
                        <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                        <span>
                          Pack count is estimated — please verify the packaging quantity below before saving.
                        </span>
                      </div>
                    )}
                    {appliedTemplate.suggestedSalePrice !== undefined &&
                      appliedTemplate.suggestedSalePrice > 0 && (
                        <div className="text-[11px] text-[var(--cm-text-muted)]">
                          Price pre-filled as editable estimate ({appliedTemplate.priceSource || 'Market Est.'}). Verify supplier cost &amp; retail price.
                        </div>
                      )}
                  </div>
                )}

                <div className="max-h-44 overflow-y-auto divide-y divide-[var(--cm-border)] cm-surface border border-[var(--cm-border)] rounded-lg">
                  {suggestedTemplates.length === 0 ? (
                    <div className="p-3 text-center space-y-2">
                      <p className="text-xs text-[var(--cm-text-muted)]">
                        No catalog match{form.categoryId || form.brandId ? ' in this Category/Brand filter' : ''}. Type the product name below or use your search query directly.
                      </p>
                      <div className="flex flex-wrap items-center justify-center gap-2">
                        {templateSearch.trim() && (
                          <button
                            type="button"
                            onClick={() => {
                              const typed = templateSearch.trim();
                              const hints = suggestCategoryAndBrandFromName(
                                typed,
                                categories,
                                brands
                              );
                              setForm((prev) => ({
                                ...prev,
                                name: typed,
                                categoryId: prev.categoryId || hints.categoryId || '',
                                brandId: prev.brandId || hints.brandId || '',
                              }));
                              setAppliedTemplate(null);
                              setSaveAsTemplate(true);
                            }}
                            className="px-2.5 py-1 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-md cursor-pointer"
                          >
                            Use &ldquo;{templateSearch.trim()}&rdquo; as New Product
                          </button>
                        )}
                        {(form.categoryId || form.brandId) && (
                          <button
                            type="button"
                            onClick={() =>
                              setForm((prev) => ({ ...prev, categoryId: '', brandId: '' }))
                            }
                            className="px-2.5 py-1 text-xs font-medium cm-subtle border rounded-md text-[var(--cm-text-secondary)] cursor-pointer"
                          >
                            Search Across All Categories &amp; Brands
                          </button>
                        )}
                      </div>
                    </div>
                  ) : (
                    visibleSuggestedTemplates.map((tpl) => {
                      const packHint = (tpl.packagingUnits || [])
                        .slice(0, 1)
                        .map(
                          (u) =>
                            `1 ${u.unitName} = ${formatNumber(u.containsQty)} ${pluralizeUnit(
                              u.parentUnitName || tpl.baseUnit,
                              u.containsQty
                            )}`
                        )
                        .join('');
                      const alreadyAdded =
                        existingProductKeys.has(
                          `${tpl.name.trim().toLowerCase()}::${tpl.brandId || ''}`
                        ) || existingProductKeys.has(tpl.name.trim().toLowerCase());
                      const isSelected = appliedTemplate?.id === tpl.id;

                      return (
                        <button
                          key={tpl.id}
                          type="button"
                          onClick={() => applyProductTemplate(tpl)}
                          className={`w-full text-left px-3 py-2 flex items-center justify-between gap-2 hover:bg-[var(--cm-bg-hover)] transition-colors cursor-pointer ${
                            isSelected ? 'bg-[var(--cm-accent-soft)]' : ''
                          }`}
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-xs font-semibold text-[var(--cm-text-primary)]">
                                {tpl.name}
                              </span>
                              {tpl.variant && (
                                <span className="text-[10px] px-1.5 py-0.2 rounded cm-subtle border border-[var(--cm-border)] text-[var(--cm-text-secondary)]">
                                  {tpl.variant}
                                </span>
                              )}
                              {tpl.originType && (
                                <span className="text-[10px] px-1.5 py-0.2 rounded bg-[var(--cm-info-soft)] text-[var(--cm-info)] capitalize">
                                  {tpl.originType}
                                </span>
                              )}
                              {alreadyAdded && (
                                <span className="text-[10px] px-1.5 py-0.2 rounded bg-[var(--cm-success-soft)] text-[var(--cm-success)]">
                                  In Shop
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-[var(--cm-text-muted)] flex flex-wrap items-center gap-x-2">
                              <span>
                                {tpl.brandName} · Base: {tpl.baseUnit}
                              </span>
                              {packHint && (
                                <span className="font-mono-num">{packHint}</span>
                              )}
                              {tpl.hasUnconfirmedPackaging && (
                                <span className="text-[var(--cm-warning)] font-medium">
                                  · Confirm pack qty
                                </span>
                              )}
                            </div>
                          </div>

                          <div className="text-right shrink-0">
                            {tpl.suggestedSalePrice !== undefined &&
                            tpl.suggestedSalePrice > 0 ? (
                              <div className="text-[11px] font-mono-num font-semibold text-[var(--cm-accent-text)]">
                                ~{formatPKR(roundMoneyUp(tpl.suggestedSalePrice))}/{tpl.baseUnit}
                                <span className="block text-[9px] font-normal text-[var(--cm-text-muted)]">
                                  Est. Retail
                                </span>
                              </div>
                            ) : (
                              <span className="text-[11px] font-medium text-[var(--cm-accent-text)]">
                                Select →
                              </span>
                            )}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            )}

            {/* Product Name & Core Meta */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              <div className="sm:col-span-2 space-y-1.5">
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)]">
                  3. Product Name *
                </label>
                <input
                  type="text"
                  required
                  maxLength={180}
                  placeholder="Auto-filled from suggestion above, or type a custom product name..."
                  value={form.name}
                  onChange={(e) => {
                    const nextName = e.target.value;
                    setForm({ ...form, name: nextName });
                    if (appliedTemplate && nextName !== appliedTemplate.name) {
                      setAppliedTemplate(null);
                    }
                    if (nextName.trim().length < 3) {
                      setDebouncedCustomName('');
                    }
                  }}
                  className="cm-input w-full px-3 py-2 text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                />

                {!activeEditing && duplicateProductMatch && (
                  <div
                    role="alert"
                    className="p-2.5 rounded-lg bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] text-xs text-[var(--cm-warning)] space-y-2"
                  >
                    <div className="flex items-start gap-2">
                      <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div className="min-w-0 flex-1 space-y-0.5">
                        <p className="font-medium text-[var(--cm-text-primary)]">
                          Existing product found: &ldquo;{duplicateProductMatch.name}&rdquo;
                          {getProductVariantOrSize(duplicateProductMatch)
                            ? ` (${(duplicateProductMatch as Product & { variant?: string }).variant || duplicateProductMatch.bottleSize})`
                            : ''}
                          .
                        </p>
                        <p className="text-[11px] text-[var(--cm-text-secondary)]">
                          Duplicate creation is blocked to protect stock and catalog history. Edit the existing product instead, or confirm if this is a separate item.
                        </p>
                      </div>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pl-6">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={handleSwitchToExistingProduct}
                        className="px-2.5 py-1 text-[11px] font-semibold rounded-md bg-[var(--cm-accent)] text-white hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 cursor-pointer"
                      >
                        Edit Existing Product
                      </button>
                      <label className="inline-flex items-center gap-1.5 text-[11px] text-[var(--cm-text-primary)] cursor-pointer select-none">
                        <input
                          type="checkbox"
                          checked={isDuplicateConfirmed}
                          onChange={(e) =>
                            setConfirmedDuplicateKey(
                              e.target.checked ? duplicateIdentityKey : null
                            )
                          }
                          className="accent-[var(--cm-accent)]"
                        />
                        <span>Confirm create as separate product</span>
                      </label>
                    </div>
                  </div>
                )}

                {activeEditing && duplicateProductMatch && (
                  <div className="text-[11px] text-[var(--cm-warning)] flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                    <span>
                      A product named &ldquo;{duplicateProductMatch.name}&rdquo; already exists in your inventory.
                    </span>
                  </div>
                )}

                {!activeEditing &&
                  !appliedTemplate &&
                  (customNameHints.categoryId || customNameHints.brandId) &&
                  (customNameHints.categoryId !== form.categoryId ||
                    (customNameHints.brandId && customNameHints.brandId !== form.brandId)) && (
                    <div className="flex flex-wrap items-center gap-2 text-[11px] text-[var(--cm-text-secondary)]">
                      <span>Smart match:</span>
                      <button
                        type="button"
                        onClick={() =>
                          setForm((prev) => ({
                            ...prev,
                            categoryId: customNameHints.categoryId || prev.categoryId,
                            brandId: customNameHints.brandId || prev.brandId,
                          }))
                        }
                        className="px-2 py-0.5 rounded bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)] border border-[var(--cm-accent-border)] font-medium cursor-pointer"
                      >
                        Apply{' '}
                        {[
                          customNameHints.categoryId
                            ? categoryNameMap.get(customNameHints.categoryId)
                            : '',
                          customNameHints.brandId
                            ? brands.find((b) => b.id === customNameHints.brandId)?.name
                            : '',
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </button>
                    </div>
                  )}

                {!activeEditing && !appliedTemplate && form.name.trim().length > 0 && (
                  <div className="p-2 cm-subtle border rounded-lg flex flex-wrap items-center justify-between gap-2">
                    <label className="inline-flex items-center gap-2 text-[11px] text-[var(--cm-text-secondary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={saveAsTemplate}
                        onChange={(e) => setSaveAsTemplate(e.target.checked)}
                        className="accent-[var(--cm-accent)]"
                      />
                      <span>
                        Save &ldquo;{form.name.trim()}&rdquo; to permanent Catalog Suggestions for future reuse
                      </span>
                    </label>
                    {saveAsTemplate && (
                      <input
                        type="text"
                        maxLength={120}
                        placeholder="Optional variant/size (e.g. 500ml)"
                        value={templateVariant}
                        onChange={(e) => setTemplateVariant(e.target.value)}
                        className="cm-input px-2.5 py-1 text-xs border rounded-md min-w-[180px]"
                      />
                    )}
                  </div>
                )}
              </div>

              <div>
                <div className="flex items-center justify-between mb-1">
                  <label className="text-xs font-medium text-[var(--cm-text-secondary)]">
                    4. Supplier
                  </label>
                  <button
                    type="button"
                    onClick={() => setQuickType('supplier')}
                    className="text-xs text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    + New
                  </button>
                </div>
                <SearchableSelect
                  ariaLabel="Select supplier"
                  suggestionScope="supplier"
                  suggestedValues={frequentSupplierIds}
                  options={supplierOptions}
                  value={form.supplierId}
                  onChange={(val) => setForm({ ...form, supplierId: val })}
                  emptyOptionLabel="Walk-in / Direct"
                  placeholder="Search supplier..."
                  searchPlaceholder="Type supplier name or phone..."
                />
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                    5. Expiry (Opt.)
                  </label>
                  <input
                    type="date"
                    value={form.expiryDate}
                    onChange={(e) => setForm({ ...form, expiryDate: e.target.value })}
                    className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num"
                  />
                </div>

                <div>
                  <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                    6. Origin (Opt.)
                  </label>
                  <select
                    aria-label="Product origin"
                    value={form.originType}
                    onChange={(e) =>
                      setForm({ ...form, originType: e.target.value as OriginType })
                    }
                    className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
                  >
                    <option value="">Standard / Unspecified</option>
                    <option value="local">Local</option>
                    <option value="imported">Imported</option>
                  </select>
                </div>
              </div>

              {/* Product Active / Inactive Status Toggle */}
              <div className="sm:col-span-2 p-2.5 cm-subtle border rounded-lg flex flex-wrap items-center justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="text-xs font-medium text-[var(--cm-text-primary)]">
                    Product Status
                  </div>
                  <p className="text-[11px] text-[var(--cm-text-muted)]">
                    {form.isActive
                      ? 'Active: visible in Sales search, quick-add, voice search, and suggestions.'
                      : 'Inactive: hidden from Sales and cannot be sold. Existing stock, history, and reports stay intact.'}
                  </p>
                </div>
                <div
                  role="group"
                  aria-label="Product status"
                  className="inline-flex rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-surface)] p-0.5 shrink-0"
                >
                  <button
                    type="button"
                    aria-pressed={form.isActive}
                    onClick={() => setForm((prev) => ({ ...prev, isActive: true }))}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      form.isActive
                        ? 'bg-[var(--cm-success-soft)] text-[var(--cm-success)] border border-[var(--cm-success-border)]'
                        : 'text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)]'
                    }`}
                  >
                    Active
                  </button>
                  <button
                    type="button"
                    aria-pressed={!form.isActive}
                    onClick={() => setForm((prev) => ({ ...prev, isActive: false }))}
                    className={`px-3 py-1.5 text-xs font-semibold rounded-md transition-colors cursor-pointer ${
                      !form.isActive
                        ? 'bg-[var(--cm-warning-soft)] text-[var(--cm-warning)] border border-[var(--cm-warning-border)]'
                        : 'text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)]'
                    }`}
                  >
                    Inactive
                  </button>
                </div>
              </div>

              {/* Website-Only Product Photo Upload (Lazy Firebase Storage) */}
              <div className="sm:col-span-2 p-2.5 cm-subtle border rounded-lg space-y-2">
                <input
                  ref={photoInputRef}
                  type="file"
                  accept="image/*"
                  onChange={(e) => void handlePhotoFileChange(e)}
                  className="hidden"
                />
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="flex items-center gap-2.5 min-w-0 flex-1">
                    {form.image ? (
                      <img
                        src={form.image}
                        alt={form.name.trim() || 'Product photo preview'}
                        className="w-11 h-11 rounded-lg object-cover border border-[var(--cm-border)] bg-[var(--cm-bg-surface)] shrink-0"
                      />
                    ) : (
                      <div className="w-11 h-11 rounded-lg border border-dashed border-[var(--cm-border-strong)] bg-[var(--cm-bg-surface)] flex items-center justify-center text-[var(--cm-text-muted)] shrink-0">
                        <ImageIcon className="w-4 h-4" />
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="text-xs font-medium text-[var(--cm-text-primary)]">
                        Website Product Photo (Optional)
                      </div>
                      <p className="text-[11px] text-[var(--cm-text-muted)]">
                        {uploadingPhoto
                          ? 'Compressing & uploading photo...'
                          : form.image
                            ? photoSizeKb !== null
                              ? `Uploaded (${photoSizeKb} KB) · Save product to sync with website.`
                              : 'Shown only on Care Mart website (hidden in POS & lists).'
                            : 'Auto-resized to max 1024px WebP · Shown only on website.'}
                      </p>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      type="button"
                      disabled={uploadingPhoto || saving}
                      onClick={() => photoInputRef.current?.click()}
                      className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-[var(--cm-accent-text)] bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] hover:opacity-90 disabled:opacity-50 rounded-lg cursor-pointer"
                    >
                      {uploadingPhoto ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Upload className="w-3.5 h-3.5" />
                      )}
                      {uploadingPhoto
                        ? 'Uploading...'
                        : form.image
                          ? 'Change Photo'
                          : 'Upload Photo (Website Only)'}
                    </button>
                    {form.image && !uploadingPhoto && (
                      <button
                        type="button"
                        disabled={saving}
                        aria-label="Remove product photo"
                        onClick={() => {
                          setForm((prev) => ({ ...prev, image: '' }));
                          setPhotoError(null);
                          setPhotoSizeKb(null);
                        }}
                        className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] cm-surface border border-[var(--cm-border)] rounded-lg disabled:opacity-50 cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                </div>
                {photoError && (
                  <div
                    role="alert"
                    className="flex items-start gap-1.5 p-2 rounded-md bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] text-[11px] text-[var(--cm-danger)]"
                  >
                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                    <span>{photoError}</span>
                  </div>
                )}
              </div>
            </div>

            {quickType && (
              <div className="p-3 cm-subtle border rounded-lg space-y-2.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--cm-text-primary)] capitalize">
                    Quick Add {quickType}
                  </span>
                  {quickType === 'brand' && (
                    <span className="text-[11px] text-[var(--cm-text-muted)]">
                      Adds to permanent brand library
                    </span>
                  )}
                </div>
                <div className="flex flex-wrap gap-2">
                  <input
                    type="text"
                    placeholder={`Enter ${quickType} name`}
                    value={quickName}
                    onChange={(e) => setQuickName(e.target.value)}
                    className="cm-input flex-1 min-w-[160px] px-3 py-1.5 text-sm border rounded-lg"
                  />
                  {quickType === 'supplier' && (
                    <input
                      type="text"
                      placeholder="Phone (optional)"
                      value={quickPhone}
                      onChange={(e) => setQuickPhone(e.target.value)}
                      className="cm-input px-3 py-1.5 text-sm border rounded-lg"
                    />
                  )}
                  <button
                    type="button"
                    disabled={
                      quickSaving ||
                      !quickName.trim() ||
                      Boolean(quickType === 'brand' && quickBrandExactMatch)
                    }
                    onClick={() => void handleQuickCreate()}
                    className="px-3 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 disabled:cursor-not-allowed rounded-lg cursor-pointer"
                  >
                    {quickSaving ? 'Saving...' : quickType === 'brand' ? 'Save Brand' : 'Save'}
                  </button>
                  <button
                    type="button"
                    disabled={quickSaving}
                    onClick={() => {
                      setQuickType(null);
                      setQuickName('');
                      setQuickPhone('');
                      setQuickBrandCategoryIds([]);
                    }}
                    className="px-3 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border rounded-lg disabled:opacity-50 cursor-pointer"
                  >
                    Cancel
                  </button>
                </div>

                {quickType === 'brand' && quickBrandSimilarMatches.length > 0 && (
                  <div className="p-2.5 bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] rounded-lg space-y-1.5">
                    <div className="text-[11px] font-semibold text-[var(--cm-warning)]">
                      {quickBrandExactMatch
                        ? `Brand "${quickBrandExactMatch.name}" already exists in your library:`
                        : 'Possible existing brand matches found (avoid duplicates):'}
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {quickBrandSimilarMatches.map((m) => (
                        <button
                          key={m.brand.id}
                          type="button"
                          onClick={() => {
                            setForm((f) => ({ ...f, brandId: m.brand.id }));
                            setQuickType(null);
                            setQuickName('');
                            setQuickBrandCategoryIds([]);
                            showToast({
                              title: 'Existing brand selected',
                              message: `Selected "${m.brand.name}".`,
                              tone: 'info',
                              durationMs: 2500,
                            });
                          }}
                          className="px-2 py-1 text-xs font-medium cm-surface border border-[var(--cm-warning-border)] hover:border-[var(--cm-accent)] rounded-md text-[var(--cm-text-primary)] cursor-pointer"
                        >
                          Use <span className="font-semibold">{m.brand.name}</span>
                          <span className="ml-1 text-[10px] text-[var(--cm-text-muted)]">
                            ({m.reason})
                          </span>
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                {quickType === 'brand' && (
                  <div className="space-y-1.5">
                    <div className="text-[11px] font-medium text-[var(--cm-text-secondary)]">
                      Relevant Categories (optional — multi-select)
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {categories.map((cat) => {
                        const checked = quickBrandCategoryIds.includes(cat.id);
                        return (
                          <button
                            key={cat.id}
                            type="button"
                            onClick={() =>
                              setQuickBrandCategoryIds((prev) =>
                                prev.includes(cat.id)
                                  ? prev.filter((id) => id !== cat.id)
                                  : prev.length < 25
                                    ? [...prev, cat.id]
                                    : prev
                              )
                            }
                            className={`px-2 py-1 text-[11px] font-medium rounded-md border cursor-pointer transition-colors ${
                              checked
                                ? 'bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)] border-[var(--cm-accent-border)]'
                                : 'cm-surface text-[var(--cm-text-secondary)] border-[var(--cm-border)] hover:border-[var(--cm-border-strong)]'
                            }`}
                          >
                            {cat.name}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Packaging & Pricing Setup (Smallest Stock Unit -> Sequential Packaging Hierarchy -> Auto Per-Unit Pricing) */}
            <div className="p-3 sm:p-4 cm-subtle border rounded-xl space-y-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Package className="w-4 h-4 text-[var(--cm-accent-text)] shrink-0" />
                  <div>
                    <h4 className="text-xs sm:text-sm font-semibold text-[var(--cm-text-primary)]">
                      Packaging &amp; Pricing Setup
                    </h4>
                    <p className="text-[11px] text-[var(--cm-text-muted)]">
                      Choose the smallest sellable stock unit, add larger packages, and prices per unit calculate automatically.
                    </p>
                  </div>
                </div>
                <div
                  className={`text-xs font-mono-num font-semibold ${
                    liveMarginPct < 0 ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-success)]'
                  }`}
                >
                  Margin: {liveMarginPct}%
                </div>
              </div>

              {/* Step 1: Smallest Stock Unit */}
              <div className="p-2.5 cm-surface border rounded-lg space-y-2">
                <div className="flex items-center justify-between gap-2">
                  <label className="text-[11px] font-semibold text-[var(--cm-text-primary)]">
                    Smallest Stock Unit *
                  </label>
                  <button
                    type="button"
                    onClick={() => setCustomBaseUnitMode((v) => !v)}
                    className="text-[11px] font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    {customBaseUnitMode ? 'Pick Standard Unit' : '+ Custom Unit'}
                  </button>
                </div>
                {customBaseUnitMode ? (
                  <input
                    type="text"
                    required
                    maxLength={40}
                    placeholder="e.g., Piece, Bottle, Can, Packet, Roll, Tube"
                    value={form.baseUnit}
                    onChange={(e) => handleBaseUnitChange(e.target.value)}
                    className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg"
                  />
                ) : (
                  <SearchableSelect
                    size="sm"
                    ariaLabel="Select smallest stock unit"
                    suggestionScope="unit"
                    suggestedValues={frequentUnits}
                    options={baseUnitOptions}
                    value={form.baseUnit}
                    onChange={(val) => handleBaseUnitChange(val || 'Piece')}
                    placeholder="e.g., Piece, Bottle, Can, Packet..."
                    searchPlaceholder="Search unit..."
                  />
                )}
                <p className="text-[11px] text-[var(--cm-text-muted)]">
                  All stock counts and FIFO batches track inventory in{' '}
                  <strong className="text-[var(--cm-text-secondary)]">
                    {pluralizeUnit(form.baseUnit, 2)}
                  </strong>
                  .
                </p>
              </div>

              {/* Step 2: Packaging Levels Hierarchy */}
              <div className="cm-surface border rounded-lg p-2.5 sm:p-3 space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-semibold text-[var(--cm-text-primary)]">
                      Larger Packaging Levels ({form.packagingUnits.length})
                    </div>
                    <p className="text-[11px] text-[var(--cm-text-muted)]">
                      Define sequentially: e.g., 1 Packet = 45 Pieces, then 1 Carton = 24 Packets.
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={handleAddPackagingRow}
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg cursor-pointer shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Packaging Level
                  </button>
                </div>

                {form.packagingUnits.length === 0 ? (
                  <div className="text-[11px] text-[var(--cm-text-muted)] p-2.5 rounded-lg cm-subtle border border-dashed text-center">
                    Sold &amp; purchased in {form.baseUnit} only. Click &ldquo;Add Packaging Level&rdquo; to add Packet, Box, Carton, or Crate levels.
                  </div>
                ) : (
                  <div className="space-y-2.5">
                    {form.packagingUnits.map((pkg, idx) => {
                      const totalInBase = packagingCalc.conversionsByKey.get(pkg.key) || 0;
                      const pkgBuyNum = Number(pkg.purchasePrice) || 0;
                      const pkgSaleNum = Number(pkg.salePrice) || 0;
                      const pkgWholeNum = Number(pkg.wholesalePrice) || 0;
                      const perBaseBuy =
                        totalInBase > 0 && pkgBuyNum > 0
                          ? roundMoney(pkgBuyNum / totalInBase)
                          : 0;
                      const perBaseSale =
                        totalInBase > 0 && pkgSaleNum > 0
                          ? roundMoneyUp(pkgSaleNum / totalInBase)
                          : 0;
                      const perBaseWhole =
                        totalInBase > 0 && pkgWholeNum > 0
                          ? roundMoneyUp(pkgWholeNum / totalInBase)
                          : 0;

                      // Available parent units: Smallest Stock Unit + earlier defined levels (cycle-free DAG)
                      const parentCandidates: string[] = [form.baseUnit.trim() || 'Piece'];
                      const parentSeen = new Set([parentCandidates[0].toLowerCase()]);
                      for (let i = 0; i < idx; i += 1) {
                        const prevName = form.packagingUnits[i].unitName.trim();
                        if (prevName && !parentSeen.has(prevName.toLowerCase())) {
                          parentSeen.add(prevName.toLowerCase());
                          parentCandidates.push(prevName);
                        }
                      }

                      const activeParent = parentCandidates.some(
                        (p) => p.toLowerCase() === pkg.parentUnitName.trim().toLowerCase()
                      )
                        ? pkg.parentUnitName
                        : parentCandidates[0];

                      const containsNum = Number(pkg.containsQty) || 0;
                      const parentLabel =
                        containsNum > 0
                          ? pluralizeUnit(activeParent, containsNum)
                          : pluralizeUnit(activeParent, 2);

                      return (
                        <div
                          key={pkg.key}
                          className="p-2.5 cm-subtle border rounded-lg space-y-2.5"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="text-[11px] font-semibold text-[var(--cm-text-primary)] font-mono-num">
                              <span>
                                Level {idx + 1}: 1 {pkg.unitName || 'Package'} ={' '}
                                {containsNum > 0 ? formatNumber(containsNum) : '?'}{' '}
                                {parentLabel}
                              </span>
                              {totalInBase > 0 &&
                                activeParent.toLowerCase() !==
                                  (form.baseUnit || 'Piece').trim().toLowerCase() && (
                                  <span className="ml-1.5 text-[var(--cm-accent-text)]">
                                    (= {formatNumber(totalInBase)}{' '}
                                    {pluralizeUnit(form.baseUnit, totalInBase)})
                                  </span>
                                )}
                            </div>
                            <button
                              type="button"
                              onClick={() => removePackagingRow(pkg.key)}
                              className="p-1 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] cursor-pointer"
                              aria-label="Remove packaging level"
                            >
                              <Trash2 className="w-3.5 h-3.5" />
                            </button>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
                            {/* Package Name */}
                            <div className="sm:col-span-3">
                              <div className="flex items-center justify-between mb-0.5">
                                <label className="text-[10px] font-medium text-[var(--cm-text-muted)]">
                                  Package Name *
                                </label>
                                <button
                                  type="button"
                                  onClick={() =>
                                    updatePackagingRow(pkg.key, {
                                      customUnitMode: !pkg.customUnitMode,
                                    })
                                  }
                                  className="text-[10px] text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                                >
                                  {pkg.customUnitMode ? 'List' : 'Custom'}
                                </button>
                              </div>
                              {pkg.customUnitMode ? (
                                <input
                                  type="text"
                                  required
                                  maxLength={40}
                                  placeholder="e.g., Jumbo Pack"
                                  value={pkg.unitName}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, { unitName: e.target.value })
                                  }
                                  className="cm-input w-full px-2 py-1.5 text-xs border rounded-md"
                                />
                              ) : (
                                <select
                                  value={pkg.unitName}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, { unitName: e.target.value })
                                  }
                                  className="cm-input w-full px-2 py-1.5 text-xs border rounded-md"
                                >
                                  {STANDARD_UNITS.filter(
                                    (u) => u.toLowerCase() !== form.baseUnit.trim().toLowerCase()
                                  ).map((u) => (
                                    <option key={u} value={u}>
                                      {u}
                                    </option>
                                  ))}
                                </select>
                              )}
                            </div>

                            {/* Contains Qty + Immediately Smaller Unit */}
                            <div className="sm:col-span-4">
                              <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                Contains *
                              </label>
                              <div className="flex items-center gap-1.5">
                                <input
                                  type="number"
                                  min="0.001"
                                  step="any"
                                  required
                                  placeholder="e.g., 45 or 24"
                                  value={pkg.containsQty}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      containsQty: e.target.value,
                                    })
                                  }
                                  className="cm-input w-24 shrink-0 px-2 py-1.5 text-xs border rounded-md font-mono-num"
                                />
                                <select
                                  aria-label={`Unit contained inside ${pkg.unitName || 'package'}`}
                                  value={activeParent}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      parentUnitName: e.target.value,
                                    })
                                  }
                                  className="cm-input flex-1 min-w-0 px-2 py-1.5 text-xs border rounded-md"
                                >
                                  {parentCandidates.map((cand) => (
                                    <option key={cand} value={cand}>
                                      {pluralizeUnit(cand, 2)}
                                    </option>
                                  ))}
                                </select>
                              </div>
                            </div>

                            {/* Package Prices */}
                            <div className="sm:col-span-5 grid grid-cols-3 gap-1.5">
                              <div>
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Purchase Price
                                </label>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  placeholder="PKR"
                                  value={pkg.purchasePrice}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      purchasePrice: e.target.value,
                                    })
                                  }
                                  onBlur={() => {
                                    if (pkg.purchasePrice.trim() !== '') {
                                      updatePackagingRow(pkg.key, {
                                        purchasePrice: String(
                                          Math.max(
                                            0,
                                            roundMoneyUp(Number(pkg.purchasePrice) || 0)
                                          )
                                        ),
                                      });
                                    }
                                  }}
                                  className="cm-input w-full px-2 py-1.5 text-xs border rounded-md font-mono-num"
                                />
                                {perBaseBuy > 0 && (
                                  <div className="text-[10px] text-[var(--cm-text-muted)] font-mono-num mt-0.5 whitespace-normal break-words leading-snug">
                                    {formatPKR(perBaseBuy, perBaseBuy % 1 !== 0)}/{form.baseUnit}
                                  </div>
                                )}
                              </div>

                              <div>
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Selling Price
                                </label>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  placeholder="PKR"
                                  value={pkg.salePrice}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, { salePrice: e.target.value })
                                  }
                                  onBlur={() => {
                                    if (pkg.salePrice.trim() !== '') {
                                      updatePackagingRow(pkg.key, {
                                        salePrice: String(
                                          Math.max(
                                            0,
                                            roundMoneyUp(Number(pkg.salePrice) || 0)
                                          )
                                        ),
                                      });
                                    }
                                  }}
                                  className={`cm-input w-full px-2 py-1.5 text-xs border rounded-md font-mono-num ${
                                    belowCostWarningByKey.has(`${pkg.key}-retail`)
                                      ? 'border-[var(--cm-danger)]'
                                      : ''
                                  }`}
                                />
                                {perBaseSale > 0 && (
                                  <div className="text-[10px] text-[var(--cm-accent-text)] font-mono-num mt-0.5 whitespace-normal break-words leading-snug">
                                    {formatPKR(perBaseSale)}/{form.baseUnit}
                                  </div>
                                )}
                              </div>

                              <div>
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Wholesale (Opt.)
                                </label>
                                <input
                                  type="number"
                                  min={0}
                                  step="0.01"
                                  placeholder="PKR"
                                  value={pkg.wholesalePrice}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      wholesalePrice: e.target.value,
                                    })
                                  }
                                  onBlur={() => {
                                    if (pkg.wholesalePrice.trim() !== '') {
                                      updatePackagingRow(pkg.key, {
                                        wholesalePrice: String(
                                          Math.max(
                                            0,
                                            roundMoneyUp(Number(pkg.wholesalePrice) || 0)
                                          )
                                        ),
                                      });
                                    }
                                  }}
                                  className={`cm-input w-full px-2 py-1.5 text-xs border rounded-md font-mono-num ${
                                    belowCostWarningByKey.has(`${pkg.key}-wholesale`)
                                      ? 'border-[var(--cm-danger)]'
                                      : ''
                                  }`}
                                />
                                {perBaseWhole > 0 && (
                                  <div className="text-[10px] text-[var(--cm-text-muted)] font-mono-num mt-0.5 whitespace-normal break-words leading-snug">
                                    {formatPKR(perBaseWhole)}/{form.baseUnit}
                                  </div>
                                )}
                              </div>
                            </div>
                          </div>

                          {(belowCostWarningByKey.has(`${pkg.key}-retail`) ||
                            belowCostWarningByKey.has(`${pkg.key}-wholesale`)) && (
                            <div
                              role="alert"
                              className="p-2 rounded-lg bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] text-[11px] text-[var(--cm-danger)] space-y-0.5"
                            >
                              {[
                                belowCostWarningByKey.get(`${pkg.key}-retail`),
                                belowCostWarningByKey.get(`${pkg.key}-wholesale`),
                              ]
                                .filter((w): w is BelowCostWarning => Boolean(w))
                                .map((w) => (
                                  <div key={w.key} className="flex items-start gap-1.5">
                                    <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                                    <span>{w.message}</span>
                                  </div>
                                ))}
                            </div>
                          )}

                          {pkg.allowSale && (
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 pt-1 border-t border-[var(--cm-border)]">
                              <div>
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Wholesale Min Qty ({pkg.unitName || 'Package'}, Opt.)
                                </label>
                                <input
                                  type="number"
                                  min={isFractionalUnit(pkg.unitName) ? '0.001' : '1'}
                                  step={isFractionalUnit(pkg.unitName) ? '0.001' : '1'}
                                  placeholder="No minimum"
                                  value={pkg.wholesaleMinQty}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      wholesaleMinQty: e.target.value,
                                    })
                                  }
                                  className="cm-input w-full px-2 py-1 text-xs border rounded-md font-mono-num"
                                />
                              </div>
                              <div>
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Wholesale Multiple ({pkg.unitName || 'Package'}, Opt.)
                                </label>
                                <input
                                  type="number"
                                  min={isFractionalUnit(pkg.unitName) ? '0.001' : '1'}
                                  step={isFractionalUnit(pkg.unitName) ? '0.001' : '1'}
                                  placeholder="Any quantity"
                                  value={pkg.wholesaleMultipleQty}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      wholesaleMultipleQty: e.target.value,
                                    })
                                  }
                                  className="cm-input w-full px-2 py-1 text-xs border rounded-md font-mono-num"
                                />
                              </div>
                            </div>
                          )}

                          <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11px] text-[var(--cm-text-secondary)]">
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={pkg.allowPurchase}
                                onChange={(e) =>
                                  updatePackagingRow(pkg.key, {
                                    allowPurchase: e.target.checked,
                                    isDefaultPurchase: e.target.checked
                                      ? pkg.isDefaultPurchase
                                      : false,
                                  })
                                }
                                className="accent-[var(--cm-accent)]"
                              />
                              <span>Allow Purchase</span>
                            </label>
                            <label className="inline-flex items-center gap-1.5 cursor-pointer">
                              <input
                                type="checkbox"
                                checked={pkg.allowSale}
                                onChange={(e) =>
                                  updatePackagingRow(pkg.key, {
                                    allowSale: e.target.checked,
                                    isDefaultSale: e.target.checked ? pkg.isDefaultSale : false,
                                  })
                                }
                                className="accent-[var(--cm-accent)]"
                              />
                              <span>Allow Sale</span>
                            </label>
                            {pkg.allowPurchase && (
                              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={pkg.isDefaultPurchase}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      isDefaultPurchase: e.target.checked,
                                    })
                                  }
                                  className="accent-[var(--cm-accent)]"
                                />
                                <span>Default Purchase Unit</span>
                              </label>
                            )}
                            {pkg.allowSale && (
                              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                                <input
                                  type="checkbox"
                                  checked={pkg.isDefaultSale}
                                  onChange={(e) =>
                                    updatePackagingRow(pkg.key, {
                                      isDefaultSale: e.target.checked,
                                    })
                                  }
                                  className="accent-[var(--cm-accent)]"
                                />
                                <span>Default Sale Unit</span>
                              </label>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Step 3: Per Smallest Stock Unit Pricing & Stock Thresholds */}
              <div className="p-2.5 sm:p-3 cm-surface border rounded-lg space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="text-xs font-semibold text-[var(--cm-text-primary)]">
                    Pricing &amp; Stock per {form.baseUnit}
                  </div>
                  {(packagingCalc.purchase !== null || packagingCalc.sale !== null) && (
                    <span className="text-[11px] text-[var(--cm-text-muted)]">
                      Auto-calculated from package price (editable to override)
                    </span>
                  )}
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-3 gap-2.5">
                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <label className="text-[11px] font-medium text-[var(--cm-text-secondary)]">
                        Cost / {form.baseUnit} (PKR)
                      </label>
                      {manualBaseOverrides.purchase && packagingCalc.purchase !== null && (
                        <button
                          type="button"
                          onClick={() => {
                            setManualBaseOverrides((o) => ({ ...o, purchase: false }));
                            setForm((f) => ({
                              ...f,
                              purchasePrice: String(packagingCalc.purchase),
                            }));
                          }}
                          className="text-[10px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                        >
                          Auto-calc
                        </button>
                      )}
                    </div>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="Optional (0)"
                      value={form.purchasePrice}
                      onChange={(e) => {
                        setManualBaseOverrides((o) => ({ ...o, purchase: true }));
                        setForm({ ...form, purchasePrice: e.target.value });
                      }}
                      className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num"
                    />
                    {packagingCalc.sourceUnit.purchase && !manualBaseOverrides.purchase && (
                      <div className="text-[10px] text-[var(--cm-success)] mt-0.5">
                        Auto from {packagingCalc.sourceUnit.purchase}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <label className="text-[11px] font-medium text-[var(--cm-text-secondary)]">
                        Selling / {form.baseUnit} (PKR)
                      </label>
                      {manualBaseOverrides.sale && packagingCalc.sale !== null && (
                        <button
                          type="button"
                          onClick={() => {
                            setManualBaseOverrides((o) => ({ ...o, sale: false }));
                            setForm((f) => ({ ...f, salePrice: String(packagingCalc.sale) }));
                          }}
                          className="text-[10px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                        >
                          Auto-calc
                        </button>
                      )}
                    </div>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      placeholder="Optional (0)"
                      value={form.salePrice}
                      onChange={(e) => {
                        setManualBaseOverrides((o) => ({ ...o, sale: true }));
                        setForm({ ...form, salePrice: e.target.value });
                      }}
                      onBlur={() => {
                        if (form.salePrice.trim() !== '') {
                          setForm((f) => ({
                            ...f,
                            salePrice: String(
                              Math.max(0, roundMoneyUp(Number(f.salePrice) || 0))
                            ),
                          }));
                        }
                      }}
                      className={`cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num ${
                        belowCostWarningByKey.has('base-retail')
                          ? 'border-[var(--cm-danger)]'
                          : ''
                      }`}
                    />
                    {packagingCalc.sourceUnit.sale && !manualBaseOverrides.sale && (
                      <div className="text-[10px] text-[var(--cm-success)] mt-0.5">
                        Auto from {packagingCalc.sourceUnit.sale}
                      </div>
                    )}
                  </div>

                  <div>
                    <div className="flex items-center justify-between gap-1 mb-1">
                      <label className="text-[11px] font-medium text-[var(--cm-text-secondary)]">
                        Wholesale / {form.baseUnit}
                      </label>
                      {manualBaseOverrides.wholesale && packagingCalc.wholesale !== null && (
                        <button
                          type="button"
                          onClick={() => {
                            setManualBaseOverrides((o) => ({ ...o, wholesale: false }));
                            setForm((f) => ({
                              ...f,
                              wholesalePrice: String(packagingCalc.wholesale),
                            }));
                          }}
                          className="text-[10px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                        >
                          Auto-calc
                        </button>
                      )}
                    </div>
                    <input
                      type="number"
                      min={0}
                      step="0.01"
                      value={form.wholesalePrice}
                      onChange={(e) => {
                        setManualBaseOverrides((o) => ({ ...o, wholesale: true }));
                        setForm({ ...form, wholesalePrice: e.target.value });
                      }}
                      onBlur={() => {
                        if (form.wholesalePrice.trim() !== '') {
                          setForm((f) => ({
                            ...f,
                            wholesalePrice: String(
                              Math.max(0, roundMoneyUp(Number(f.wholesalePrice) || 0))
                            ),
                          }));
                        }
                      }}
                      className={`cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num ${
                        belowCostWarningByKey.has('base-wholesale')
                          ? 'border-[var(--cm-danger)]'
                          : ''
                      }`}
                    />
                  </div>

                  {(belowCostWarningByKey.has('base-retail') ||
                    belowCostWarningByKey.has('base-wholesale')) && (
                    <div
                      role="alert"
                      className="col-span-2 sm:col-span-3 p-2.5 rounded-lg bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] text-xs text-[var(--cm-danger)] space-y-1"
                    >
                      {[
                        belowCostWarningByKey.get('base-retail'),
                        belowCostWarningByKey.get('base-wholesale'),
                      ]
                        .filter((w): w is BelowCostWarning => Boolean(w))
                        .map((w) => (
                          <div key={w.key} className="flex items-start gap-1.5">
                            <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                            <span>{w.message}</span>
                          </div>
                        ))}
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                      Wholesale Min ({form.baseUnit}, Opt.)
                    </label>
                    <input
                      type="number"
                      min={isFractionalUnit(form.baseUnit) ? '0.001' : '1'}
                      step={isFractionalUnit(form.baseUnit) ? '0.001' : '1'}
                      placeholder="No minimum"
                      value={form.wholesaleMinQty}
                      onChange={(e) => setForm({ ...form, wholesaleMinQty: e.target.value })}
                      className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                      Wholesale Multiple ({form.baseUnit}, Opt.)
                    </label>
                    <input
                      type="number"
                      min={isFractionalUnit(form.baseUnit) ? '0.001' : '1'}
                      step={isFractionalUnit(form.baseUnit) ? '0.001' : '1'}
                      placeholder="Any quantity"
                      value={form.wholesaleMultipleQty}
                      onChange={(e) => setForm({ ...form, wholesaleMultipleQty: e.target.value })}
                      className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num"
                    />
                  </div>

                  {!activeEditing && (
                    <div>
                      <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                        Opening Stock
                      </label>
                      <div className="flex items-center gap-1.5">
                        <input
                          type="number"
                          min={0}
                          step={
                            isFractionalUnit(form.openingStockUnit || form.baseUnit)
                              ? '0.001'
                              : '1'
                          }
                          value={form.currentStock}
                          onChange={(e) => setForm({ ...form, currentStock: e.target.value })}
                          className="cm-input w-20 flex-1 min-w-0 px-2 py-2 text-sm border rounded-lg font-mono-num"
                        />
                        {form.packagingUnits.some(
                          (r) =>
                            r.unitName.trim() &&
                            (packagingCalc.conversionsByKey.get(r.key) || 0) > 0
                        ) && (
                          <select
                            aria-label="Opening stock unit"
                            value={form.openingStockUnit || form.baseUnit}
                            onChange={(e) =>
                              setForm({ ...form, openingStockUnit: e.target.value })
                            }
                            className="cm-input px-1.5 py-2 text-xs border rounded-lg max-w-[140px]"
                          >
                            <option value={form.baseUnit}>{form.baseUnit}</option>
                            {form.packagingUnits
                              .filter(
                                (r) =>
                                  r.unitName.trim() &&
                                  (packagingCalc.conversionsByKey.get(r.key) || 0) > 0
                              )
                              .map((r) => (
                                <option key={r.key} value={r.unitName}>
                                  {r.unitName}
                                </option>
                              ))}
                          </select>
                        )}
                      </div>
                      {openingStockConversion > 1 && Number(form.currentStock) > 0 && (
                        <div className="text-[10px] text-[var(--cm-accent-text)] font-mono-num mt-0.5">
                          ={' '}
                          {formatNumber(
                            roundStockQty((Number(form.currentStock) || 0) * openingStockConversion)
                          )}{' '}
                          {pluralizeUnit(
                            form.baseUnit,
                            (Number(form.currentStock) || 0) * openingStockConversion
                          )}
                        </div>
                      )}
                    </div>
                  )}

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                      Min Alert ({form.baseUnit})
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={isFractionalUnit(form.baseUnit) ? '0.001' : '1'}
                      value={form.minStockLevel}
                      onChange={(e) => setForm({ ...form, minStockLevel: e.target.value })}
                      className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num"
                    />
                  </div>

                  <div>
                    <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                      Max Target ({form.baseUnit})
                    </label>
                    <input
                      type="number"
                      min={0}
                      step={isFractionalUnit(form.baseUnit) ? '0.001' : '1'}
                      value={form.maxStockLevel}
                      onChange={(e) => setForm({ ...form, maxStockLevel: e.target.value })}
                      className="cm-input w-full px-2.5 py-2 text-sm border rounded-lg font-mono-num"
                    />
                  </div>
                </div>
              </div>
            </div>

            {/* Collapsible Cold Drinks, Storage & Returnable Packaging */}
            <div className="cm-surface border rounded-xl overflow-hidden">
              <button
                type="button"
                onClick={() => setShowColdDrinkSection((v) => !v)}
                className="w-full px-3.5 py-2.5 flex items-center justify-between gap-2 text-left hover:bg-[var(--cm-bg-hover)] cursor-pointer"
              >
                <span className="inline-flex items-center gap-2 text-xs sm:text-sm font-semibold text-[var(--cm-text-primary)] flex-wrap">
                  <Snowflake className="w-4 h-4 text-[var(--cm-info)] shrink-0" />
                  <span>Beverage, Chiller &amp; Returnable Packaging (Optional)</span>
                  {(form.bottleSize || form.storageLocation) && (
                    <span className="text-[11px] font-normal text-[var(--cm-text-muted)]">
                      · {[form.bottleSize, form.storageLocation].filter(Boolean).join(' · ')}
                    </span>
                  )}
                </span>
                {showColdDrinkSection ? (
                  <ChevronDown className="w-4 h-4 text-[var(--cm-text-muted)] shrink-0" />
                ) : (
                  <ChevronRight className="w-4 h-4 text-[var(--cm-text-muted)] shrink-0" />
                )}
              </button>

              {showColdDrinkSection && (
                <div className="p-3.5 border-t border-[var(--cm-border)] space-y-3">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                    <div>
                      <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                        Bottle / Can Size
                      </label>
                      <input
                        type="text"
                        maxLength={40}
                        placeholder="e.g., 250ml, 500ml, 1.5L, 330ml Can"
                        value={form.bottleSize}
                        onChange={(e) => setForm({ ...form, bottleSize: e.target.value })}
                        className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg"
                      />
                    </div>

                    <div>
                      <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                        Fridge / Storage Location
                      </label>
                      <input
                        type="text"
                        maxLength={80}
                        placeholder="e.g., Chiller 1, Aisle B"
                        value={form.storageLocation}
                        onChange={(e) => setForm({ ...form, storageLocation: e.target.value })}
                        className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg"
                      />
                    </div>
                  </div>

                  <div className="pt-2 border-t border-[var(--cm-border)] space-y-2.5">
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-[var(--cm-text-primary)] cursor-pointer">
                      <input
                        type="checkbox"
                        checked={form.isReturnable}
                        onChange={(e) => setForm({ ...form, isReturnable: e.target.checked })}
                        className="accent-[var(--cm-accent)]"
                      />
                      <span>Tracks Returnable Bottles / Empty Crates &amp; Refundable Deposit</span>
                    </label>

                    {form.isReturnable && (
                      <div className="grid grid-cols-1 sm:grid-cols-3 gap-2.5">
                        <div>
                          <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                            Returnable Container Unit
                          </label>
                          <input
                            type="text"
                            maxLength={40}
                            placeholder="e.g., Crate or Glass Bottle"
                            value={form.returnableUnitName}
                            onChange={(e) =>
                              setForm({ ...form, returnableUnitName: e.target.value })
                            }
                            className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                            Refundable Deposit (PKR)
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="0.01"
                            value={form.depositPerReturnable}
                            onChange={(e) =>
                              setForm({ ...form, depositPerReturnable: e.target.value })
                            }
                            onBlur={() => {
                              if (form.depositPerReturnable.trim() !== '') {
                                setForm((f) => ({
                                  ...f,
                                  depositPerReturnable: String(
                                    Math.max(
                                      0,
                                      roundMoneyUp(Number(f.depositPerReturnable) || 0)
                                    )
                                  ),
                                }));
                              }
                            }}
                            className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg font-mono-num"
                          />
                        </div>

                        <div>
                          <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                            Empty Crates/Bottles On Hand
                          </label>
                          <input
                            type="number"
                            min={0}
                            step="1"
                            value={form.emptyContainersOnHand}
                            onChange={(e) =>
                              setForm({ ...form, emptyContainersOnHand: e.target.value })
                            }
                            className="cm-input w-full px-2.5 py-2 text-xs sm:text-sm border rounded-lg font-mono-num"
                          />
                        </div>
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </div>

          <div className="px-4 py-3 sm:px-5 border-t border-[var(--cm-border)] cm-surface shrink-0 rounded-b-xl space-y-2.5">
            {belowCostWarnings.length > 0 && (
              <div
                role="alert"
                className="p-2.5 rounded-lg bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] text-xs text-[var(--cm-danger)] space-y-1"
              >
                <div className="flex items-start gap-1.5 font-semibold">
                  <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>
                    Below-cost pricing detected — you will be asked to confirm before saving.
                  </span>
                </div>
                <ul className="pl-5 list-disc space-y-0.5 text-[11px]">
                  {belowCostWarnings.map((w) => (
                    <li key={w.key}>{w.message}</li>
                  ))}
                </ul>
              </div>
            )}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={onClose}
                className="min-h-[42px] px-4 py-2 text-sm font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={saving || uploadingPhoto}
                className="min-h-[42px] px-5 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
              >
                {saving
                  ? 'Saving...'
                  : uploadingPhoto
                    ? 'Uploading Photo...'
                    : activeEditing
                      ? 'Save Changes'
                      : 'Add Product'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
