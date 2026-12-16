import {
  ChevronDown,
  ChevronRight,
  Edit3,
  Filter,
  Plus,
  Search,
  Trash2,
} from 'lucide-react';
import { Fragment, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { CompactExpandableRow } from '../components/CompactSection';
import { type IndexedBrandsCatalog, ProductFormModal } from '../components/ProductFormModal';
import { ProductRelatedSuggestions } from '../components/ProductRelatedSuggestions';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { useAuth } from '../contexts/AuthContext';
import { useShopData } from '../contexts/ShopDataContext';
import { useToast } from '../contexts/ToastContext';
import {
  reconcileSearchableProducts,
  type SearchableProductsReconcileState,
} from '../services/productSearchService';
import { computeTopActivityValues } from '../services/recordSearchService';
import { deleteProduct } from '../services/productService';
import type { Product } from '../types/shop';
import {
  formatDateDDMMYYYY,
  formatNumber,
  formatPKR,
  getKarachiDateIso,
  getProductStockStatus,
  roundMoneyUp,
} from '../utils/formatters';
import {
  formatStockBreakdown,
  getEffectiveBaseUnit,
  isFractionalUnit,
  pluralizeUnit,
  STANDARD_UNITS,
} from '../utils/packaging';
import {
  formatBrandCategoryNames,
  getBrandSearchAliases,
  isBrandActive,
} from '../utils/brands';

interface ProductsPageProps {
  onOpenCatalogSettings?: () => void;
}

export function ProductsPage({ onOpenCatalogSettings }: ProductsPageProps = {}) {
  const { user, shopId } = useAuth();
  const activeShopId = shopId || user?.uid || '';
  const { products, categories, brands, productTemplates, suppliers, settings, saleItems, purchaseItems } =
    useShopData();
  const { showToast } = useToast();

  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [filterCat, setFilterCat] = useState('');
  const [filterBrand, setFilterBrand] = useState('');
  const [filterSupplier, setFilterSupplier] = useState('');
  const [filterOrigin, setFilterOrigin] = useState<'' | 'local' | 'imported'>('');
  const [filterStatus, setFilterStatus] = useState<'' | 'active' | 'inactive'>('');
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [expandedProductId, setExpandedProductId] = useState<string | null>(null);
  const [catalogRenderLimit, setCatalogRenderLimit] = useState(50);

  useEffect(() => {
    setCatalogRenderLimit(50);
  }, [deferredSearch, filterCat, filterBrand, filterSupplier, filterOrigin, filterStatus]);

  const prevSearchableCatalogRef = useRef<SearchableProductsReconcileState | null>(null);
  const searchableCatalogState = useMemo(
    () =>
      reconcileSearchableProducts(
        products,
        { categories, productTemplates },
        prevSearchableCatalogRef.current,
        { includeInactive: true }
      ),
    [products, categories, productTemplates]
  );
  useEffect(() => {
    prevSearchableCatalogRef.current = searchableCatalogState;
  }, [searchableCatalogState]);
  const searchableCatalog = searchableCatalogState.items;

  const categoryOptions = useMemo<SearchableSelectOption[]>(
    () =>
      categories.map((c) => ({
        value: c.id,
        label: c.name,
        subtitle: c.description || 'Product category',
      })),
    [categories]
  );

  const categoryNameMap = useMemo(
    () => new Map(categories.map((c) => [c.id, c.name])),
    [categories]
  );

  const indexedBrands = useMemo<IndexedBrandsCatalog>(() => {
    const activeByCategory = new Map<string, typeof brands>();
    const activeAll: typeof brands = [];
    const byId = new Map<string, (typeof brands)[number]>();
    const baseOptionById = new Map<string, SearchableSelectOption>();

    const sorted = [...brands].sort((a, b) => a.name.localeCompare(b.name));
    for (let i = 0; i < sorted.length; i += 1) {
      const b = sorted[i];
      byId.set(b.id, b);
      const active = isBrandActive(b);
      const catNames = (b.categoryIds || [])
        .map((cid) => categoryNameMap.get(cid) || '')
        .filter(Boolean);
      const opt: SearchableSelectOption = {
        value: b.id,
        label: b.name,
        subtitle: formatBrandCategoryNames(b, categoryNameMap, 2),
        badge: active ? undefined : 'Inactive',
        badgeTone: active ? undefined : 'neutral',
        keywords: [b.name, ...getBrandSearchAliases(b.name), ...catNames],
      };
      baseOptionById.set(b.id, opt);

      if (active) {
        activeAll.push(b);
        const catIds = b.categoryIds || [];
        for (let c = 0; c < catIds.length; c += 1) {
          const cid = catIds[c];
          const list = activeByCategory.get(cid);
          if (list) list.push(b);
          else activeByCategory.set(cid, [b]);
        }
      }
    }

    return {
      activeAll,
      activeByCategory,
      byId,
      baseOptionById,
      allOptions: sorted.map((b) => baseOptionById.get(b.id)!),
    };
  }, [brands, categoryNameMap]);

  const brandOptions = indexedBrands.allOptions;

  const supplierOptions = useMemo<SearchableSelectOption[]>(
    () =>
      suppliers.map((s) => ({
        value: s.id,
        label: s.name,
        subtitle: s.phone ? `Phone: ${s.phone}` : s.address || 'Supplier',
        keywords: [s.name, s.phone, s.address].filter(Boolean),
      })),
    [suppliers]
  );

  const unitOptions = useMemo<SearchableSelectOption[]>(
    () =>
      STANDARD_UNITS.map((u) => ({
        value: u,
        label: u,
        subtitle: isFractionalUnit(u) ? 'Weight / volume unit (supports decimals)' : 'Countable retail / packaging unit',
      })),
    []
  );

  const frequentCategoryIds = useMemo(
    () => computeTopActivityValues(products, (p) => p.categoryId, 5),
    [products]
  );

  const frequentBrandIds = useMemo(
    () => computeTopActivityValues(products, (p) => p.brandId, 5),
    [products]
  );

  const frequentSupplierIds = useMemo(
    () => computeTopActivityValues(products, (p) => p.supplierId, 5),
    [products]
  );

  const frequentUnits = useMemo(
    () => computeTopActivityValues(products, (p) => getEffectiveBaseUnit(p), 5),
    [products]
  );

  const [modalState, setModalState] = useState<{
    open: boolean;
    editing: Product | null;
    sessionId: number;
  }>({
    open: false,
    editing: null,
    sessionId: 0,
  });
  const [deletingProductId, setDeletingProductId] = useState<string | null>(null);
  const deletingProductIdRef = useRef<string | null>(null);

  const todayIso = getKarachiDateIso();
  const alertDays = settings?.expiryAlertDays ?? 30;

  const openAddModal = useCallback(() => {
    setModalState((prev) => ({
      open: true,
      editing: null,
      sessionId: prev.sessionId + 1,
    }));
  }, []);

  const openEditModal = useCallback((p: Product) => {
    setModalState((prev) => ({
      open: true,
      editing: p,
      sessionId: prev.sessionId + 1,
    }));
  }, []);

  const closeModal = useCallback(() => {
    setModalState((prev) => ({
      ...prev,
      open: false,
      editing: null,
    }));
  }, []);

  const handleDeleteProduct = async (p: Product) => {
    if (!activeShopId || deletingProductIdRef.current) return;
    const hasHistoricalTransactions =
      saleItems.some((item) => item.productId === p.id) ||
      purchaseItems.some((item) => item.productId === p.id);
    deletingProductIdRef.current = p.id;
    setDeletingProductId(p.id);
    try {
      await deleteProduct(
        activeShopId,
        p,
        hasHistoricalTransactions ? { hasHistoricalTransactions: true } : undefined
      );
      showToast({ title: 'Product deleted', message: p.name, tone: 'info' });
    } catch (err) {
      showToast({
        title: 'Cannot delete product',
        message:
          err instanceof Error
            ? err.message
            : 'Archive the product instead to preserve history.',
        tone: 'warning',
        durationMs: 5000,
      });
    } finally {
      deletingProductIdRef.current = null;
      setDeletingProductId(null);
    }
  };

  const productSearchHaystackMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of products) {
      map.set(
        p.id,
        `${p.name} ${p.categoryName} ${p.brandName} ${p.supplierName} ${p.originType || ''} ${p.bottleSize || ''} ${p.storageLocation || ''}`.toLowerCase()
      );
    }
    return map;
  }, [products]);

  const filteredProducts = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return products.filter((p) => {
      if (filterCat && p.categoryId !== filterCat) return false;
      if (filterBrand && p.brandId !== filterBrand) return false;
      if (filterSupplier && p.supplierId !== filterSupplier) return false;
      if (filterOrigin && (p.originType || '') !== filterOrigin) return false;
      if (filterStatus === 'active' && p.isActive === false) return false;
      if (filterStatus === 'inactive' && p.isActive !== false) return false;
      if (q && !(productSearchHaystackMap.get(p.id) || '').includes(q)) return false;
      return true;
    });
  }, [products, productSearchHaystackMap, deferredSearch, filterCat, filterBrand, filterSupplier, filterOrigin, filterStatus]);

  const visibleProducts = useMemo(
    () => filteredProducts.slice(0, catalogRenderLimit),
    [filteredProducts, catalogRenderLimit]
  );

  return (
    <div className="space-y-4">
      {/* Header & Controls */}
      <div className="cm-surface border rounded-xl p-3 sm:p-4 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="relative flex-1 min-w-[180px]">
            <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
            <input
              type="text"
              placeholder="Search products, brand, supplier, size..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="cm-input w-full min-h-[40px] pl-9 pr-3 py-1.5 text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
            />
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => setShowMobileFilters((v) => !v)}
              className="lg:hidden min-h-[40px] inline-flex items-center gap-1 px-3 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] border border-[var(--cm-border)] rounded-lg cursor-pointer"
            >
              <Filter className="w-3.5 h-3.5" />
              <span>{showMobileFilters ? 'Hide' : 'Filters'}</span>
            </button>
            <button
              type="button"
              onClick={openAddModal}
              className="min-h-[40px] inline-flex items-center gap-1.5 px-3.5 py-2 text-xs sm:text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg transition-colors whitespace-nowrap cursor-pointer"
            >
              <Plus className="w-4 h-4" />
              <span>Add Product</span>
            </button>
          </div>
        </div>

        <div
          className={`${
            showMobileFilters ? 'grid' : 'hidden lg:grid'
          } grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2`}
        >
          <SearchableSelect
            size="sm"
            ariaLabel="Filter by category"
            suggestionScope="category"
            suggestedValues={frequentCategoryIds}
            options={categoryOptions}
            value={filterCat}
            onChange={setFilterCat}
            emptyOptionLabel="All Categories"
            placeholder="All Categories"
            searchPlaceholder="Search category..."
          />
          <SearchableSelect
            size="sm"
            ariaLabel="Filter by brand"
            suggestionScope="brand"
            suggestedValues={frequentBrandIds}
            options={brandOptions}
            value={filterBrand}
            onChange={setFilterBrand}
            emptyOptionLabel="All Brands"
            placeholder="All Brands"
            searchPlaceholder="Search brand..."
          />
          <SearchableSelect
            size="sm"
            ariaLabel="Filter by supplier"
            suggestionScope="supplier"
            suggestedValues={frequentSupplierIds}
            options={supplierOptions}
            value={filterSupplier}
            onChange={setFilterSupplier}
            emptyOptionLabel="All Suppliers"
            placeholder="All Suppliers"
            searchPlaceholder="Search supplier..."
          />
          <select
            aria-label="Filter by origin"
            value={filterOrigin}
            onChange={(e) => setFilterOrigin(e.target.value as '' | 'local' | 'imported')}
            className="cm-input w-full min-h-[36px] px-2.5 py-1.5 text-xs sm:text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
          >
            <option value="">All Origins (Local / Imported)</option>
            <option value="local">Local Products</option>
            <option value="imported">Imported Products</option>
          </select>
          <select
            aria-label="Filter by product status"
            value={filterStatus}
            onChange={(e) => setFilterStatus(e.target.value as '' | 'active' | 'inactive')}
            className="cm-input w-full min-h-[36px] px-2.5 py-1.5 text-xs sm:text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
          >
            <option value="">All Statuses</option>
            <option value="active">Active Only</option>
            <option value="inactive">Inactive Only</option>
          </select>
        </div>
      </div>

      {/* Product List */}
      <section className="cm-surface border rounded-xl overflow-hidden">
        <div className="px-3.5 py-2.5 border-b border-[var(--cm-border)] flex items-center justify-between text-xs text-[var(--cm-text-muted)]">
          <span className="font-semibold text-[var(--cm-text-primary)]">Product Catalog</span>
          <div className="flex items-center gap-3">
            {onOpenCatalogSettings && (
              <button
                type="button"
                onClick={onOpenCatalogSettings}
                className="text-[11px] font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
              >
                Manage Catalog Templates
              </button>
            )}
            <span className="font-mono-num">{filteredProducts.length} products</span>
          </div>
        </div>

        {filteredProducts.length === 0 ? (
          <div className="p-8 text-center space-y-3">
            <p className="text-sm text-[var(--cm-text-muted)]">
              {products.length === 0
                ? 'No products added yet. Add diapers, baby wipes, cold drinks, snacks, or toiletries to begin.'
                : 'No products match your search filters.'}
            </p>
            {products.length === 0 && (
              <button
                type="button"
                onClick={openAddModal}
                className="inline-flex items-center gap-1.5 px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg cursor-pointer"
              >
                <Plus className="w-4 h-4" />
                Add First Product
              </button>
            )}
          </div>
        ) : (
          <>
            {/* Mobile Compact Expandable List */}
            <div className="md:hidden divide-y divide-[var(--cm-border)]">
              {visibleProducts.map((p) => {
                const st = getProductStockStatus(p, todayIso, alertDays);
                const bd = formatStockBreakdown(p.currentStock, p);
                const stockClass = st.isOutOfStock
                  ? 'text-[var(--cm-danger)] font-semibold'
                  : st.isLowStock
                    ? 'text-[var(--cm-warning)] font-semibold'
                    : 'text-[var(--cm-success)]';

                return (
                  <CompactExpandableRow
                    key={p.id}
                    title={
                      <span className="inline-flex items-center gap-1.5 flex-wrap">
                        <span className={p.isActive === false ? 'text-[var(--cm-text-muted)]' : ''}>
                          {p.name}
                        </span>
                        {p.isActive === false && (
                          <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-[var(--cm-warning-soft)] text-[var(--cm-warning)] border border-[var(--cm-warning-border)]">
                            Inactive
                          </span>
                        )}
                        {p.bottleSize && (
                          <span className="px-1.5 py-0.5 text-[10px] rounded bg-[var(--cm-info-soft)] text-[var(--cm-info)] font-mono-num">
                            {p.bottleSize}
                          </span>
                        )}
                      </span>
                    }
                    subtitle={[
                      p.categoryName,
                      p.brandName,
                      p.originType === 'imported'
                        ? 'Imported'
                        : p.originType === 'local'
                          ? 'Local'
                          : '',
                    ]
                      .filter(Boolean)
                      .join(' · ')}
                    rightPrimary={`${formatPKR(roundMoneyUp(p.salePrice))}/${bd.baseUnit}`}
                    rightSecondary={<span className={stockClass}>{bd.summaryText}</span>}
                    isExpanded={expandedProductId === p.id}
                    onToggle={() =>
                      setExpandedProductId((cur) => (cur === p.id ? null : p.id))
                    }
                    expandedContent={
                      <div className="space-y-2">
                        <div className="grid grid-cols-2 gap-2 text-xs">
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Base Cost:</span>{' '}
                            <span className="font-mono-num font-medium text-[var(--cm-text-primary)]">
                              {formatPKR(p.purchasePrice)}/{bd.baseUnit}
                            </span>
                          </div>
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Margin:</span>{' '}
                            <span className="font-mono-num font-semibold text-[var(--cm-success)]">
                              {p.profitMarginPct}%
                            </span>
                          </div>
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Supplier:</span>{' '}
                            <span className="text-[var(--cm-text-primary)]">{p.supplierName || '—'}</span>
                          </div>
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Expiry:</span>{' '}
                            <span className="font-mono-num text-[var(--cm-text-primary)]">
                              {p.expiryDate ? formatDateDDMMYYYY(p.expiryDate) : '—'}
                            </span>
                          </div>
                          {p.storageLocation && (
                            <div>
                              <span className="text-[var(--cm-text-muted)]">Location:</span>{' '}
                              <span className="text-[var(--cm-text-primary)]">{p.storageLocation}</span>
                            </div>
                          )}
                          {p.isReturnable && (
                            <div>
                              <span className="text-[var(--cm-text-muted)]">Empty Empties:</span>{' '}
                              <span className="font-mono-num text-[var(--cm-text-primary)]">
                                {formatNumber(p.emptyContainersOnHand || 0)} {p.returnableUnitName || 'Crate'}
                              </span>
                            </div>
                          )}
                          <div>
                            <span className="text-[var(--cm-text-muted)]">Wholesale ({bd.baseUnit}):</span>{' '}
                            <span className="font-mono-num font-medium text-[var(--cm-text-primary)]">
                              {roundMoneyUp(p.wholesalePrice || 0) > 0
                                ? `${formatPKR(roundMoneyUp(p.wholesalePrice || 0))}/${bd.baseUnit}`
                                : 'Not set'}
                            </span>
                            {(p.wholesaleMinQty || p.wholesaleMultipleQty) && (
                              <span className="ml-1 text-[10px] text-[var(--cm-accent-text)] font-mono-num">
                                ({[
                                  p.wholesaleMinQty ? `Min ${formatNumber(p.wholesaleMinQty)}` : '',
                                  p.wholesaleMultipleQty
                                    ? `×${formatNumber(p.wholesaleMultipleQty)}`
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ')})
                              </span>
                            )}
                          </div>
                        </div>

                        {Array.isArray(p.packagingUnits) && p.packagingUnits.length > 0 && (
                          <div className="pt-1.5 border-t border-[var(--cm-border)] space-y-1">
                            <div className="text-[11px] font-semibold text-[var(--cm-text-secondary)]">
                              Packaging Levels
                            </div>
                            <div className="grid grid-cols-1 gap-1">
                              {p.packagingUnits.map((pkg) => {
                                const hasParentChain =
                                  pkg.containsQty &&
                                  pkg.parentUnitName &&
                                  pkg.parentUnitName.toLowerCase() !== bd.baseUnit.toLowerCase();
                                const pkgRuleText = [
                                  pkg.wholesaleMinQty ? `Min ${formatNumber(pkg.wholesaleMinQty)}` : '',
                                  pkg.wholesaleMultipleQty
                                    ? `×${formatNumber(pkg.wholesaleMultipleQty)}`
                                    : '',
                                ]
                                  .filter(Boolean)
                                  .join(' · ');
                                return (
                                  <div
                                    key={pkg.unitName}
                                    className="px-2 py-1 rounded cm-surface border text-[11px] flex flex-wrap items-center justify-between gap-2"
                                  >
                                    <span className="font-medium text-[var(--cm-text-primary)]">
                                      {hasParentChain
                                        ? `1 ${pkg.unitName} = ${formatNumber(pkg.containsQty!)} ${pluralizeUnit(pkg.parentUnitName!, pkg.containsQty!)} (${formatNumber(pkg.conversionQty)} ${pluralizeUnit(bd.baseUnit, pkg.conversionQty)})`
                                        : `1 ${pkg.unitName} = ${formatNumber(pkg.conversionQty)} ${pluralizeUnit(bd.baseUnit, pkg.conversionQty)}`}
                                    </span>
                                    <span className="font-mono-num text-[var(--cm-text-secondary)]">
                                      Buy {formatPKR(roundMoneyUp(pkg.purchasePrice))} · Retail{' '}
                                      {formatPKR(roundMoneyUp(pkg.salePrice))}
                                      {roundMoneyUp(pkg.wholesalePrice || 0) > 0
                                        ? ` · Wholesale ${formatPKR(roundMoneyUp(pkg.wholesalePrice || 0))}`
                                        : ''}
                                      {pkgRuleText ? ` (${pkgRuleText})` : ''}
                                    </span>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        <ProductRelatedSuggestions
                          shopId={activeShopId}
                          productId={p.id}
                          catalog={searchableCatalog}
                          onSelectProduct={(id) => setExpandedProductId(id)}
                        />

                        <div className="flex items-center justify-end gap-2 pt-1">
                          <button
                            type="button"
                            onClick={() => openEditModal(p)}
                            className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-[var(--cm-text-primary)] cm-surface border rounded-lg inline-flex items-center gap-1.5 cursor-pointer"
                          >
                            <Edit3 className="w-3.5 h-3.5" />
                            <span>Edit</span>
                          </button>
                          <button
                            type="button"
                            disabled={deletingProductId === p.id}
                            onClick={() => void handleDeleteProduct(p)}
                            className="min-h-[36px] px-3 py-1.5 text-xs font-medium text-[var(--cm-danger)] bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg inline-flex items-center gap-1.5 disabled:opacity-50 cursor-pointer"
                          >
                            <Trash2 className="w-3.5 h-3.5" />
                            <span>{deletingProductId === p.id ? 'Deleting...' : 'Delete'}</span>
                          </button>
                        </div>
                      </div>
                    }
                  />
                );
              })}
            </div>

            {/* Desktop Dense Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                    <th className="py-2.5 px-3">Product Name</th>
                    <th className="py-2.5 px-3">Category · Brand</th>
                    <th className="py-2.5 px-3">Packaging</th>
                    <th className="py-2.5 px-3 text-right">Base Cost</th>
                    <th className="py-2.5 px-3 text-right">Base Sale</th>
                    <th className="py-2.5 px-3 text-right">Margin</th>
                    <th className="py-2.5 px-3 text-right">Stock</th>
                    <th className="py-2.5 px-3">Expiry</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                  {visibleProducts.map((p) => {
                    const st = getProductStockStatus(p, todayIso, alertDays);
                    const bd = formatStockBreakdown(p.currentStock, p);
                    const stockClass = st.isOutOfStock
                      ? 'text-[var(--cm-danger)] font-semibold'
                      : st.isLowStock
                        ? 'text-[var(--cm-warning)] font-semibold'
                        : 'text-[var(--cm-text-primary)]';
                    const isRowExpanded = expandedProductId === p.id;

                    return (
                      <Fragment key={p.id}>
                        <tr className={`hover:bg-[var(--cm-bg-hover)] ${p.isActive === false ? 'opacity-80 bg-[var(--cm-bg-subtle)]/40' : ''}`}>
                          <td className="py-2 px-3">
                            <button
                              type="button"
                              onClick={() =>
                                setExpandedProductId((cur) => (cur === p.id ? null : p.id))
                              }
                              aria-expanded={isRowExpanded}
                              className="inline-flex items-center gap-1.5 flex-wrap font-medium text-[var(--cm-text-primary)] hover:text-[var(--cm-accent-text)] text-left cursor-pointer"
                            >
                              {isRowExpanded ? (
                                <ChevronDown className="w-3.5 h-3.5 text-[var(--cm-accent-text)] shrink-0" />
                              ) : (
                                <ChevronRight className="w-3.5 h-3.5 text-[var(--cm-text-muted)] shrink-0" />
                              )}
                              <span>{p.name}</span>
                              {p.isActive === false && (
                                <span className="px-1.5 py-0.5 text-[10px] font-semibold rounded bg-[var(--cm-warning-soft)] text-[var(--cm-warning)] border border-[var(--cm-warning-border)]">
                                  Inactive
                                </span>
                              )}
                            </button>
                            {(p.bottleSize || p.storageLocation || p.originType || p.isReturnable) && (
                              <div className="flex flex-wrap items-center gap-1 mt-0.5 pl-5 text-[10px]">
                                {p.bottleSize && (
                                  <span className="px-1.5 py-0.2 rounded bg-[var(--cm-info-soft)] text-[var(--cm-info)] font-mono-num">
                                    {p.bottleSize}
                                  </span>
                                )}
                                {p.originType && (
                                  <span className="px-1.5 py-0.2 rounded bg-[var(--cm-bg-subtle)] text-[var(--cm-text-secondary)] capitalize">
                                    {p.originType}
                                  </span>
                                )}
                                {p.storageLocation && (
                                  <span className="text-[var(--cm-text-muted)]">{p.storageLocation}</span>
                                )}
                                {p.isReturnable && (
                                  <span className="px-1.5 py-0.2 rounded bg-[var(--cm-warning-soft)] text-[var(--cm-warning)] font-mono-num">
                                    Empties: {formatNumber(p.emptyContainersOnHand || 0)}
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-text-muted)]">
                            <div>{p.categoryName} · {p.brandName}</div>
                            <div className="text-[11px]">{p.supplierName || '—'}</div>
                          </td>
                          <td className="py-2 px-3 text-xs">
                            <div className="font-medium text-[var(--cm-text-secondary)]">
                              Smallest Unit: {bd.baseUnit}
                            </div>
                            {Array.isArray(p.packagingUnits) && p.packagingUnits.length > 0 && (
                              <div className="text-[11px] text-[var(--cm-text-muted)] space-y-0.5">
                                {p.packagingUnits.slice(0, 2).map((pkg) => {
                                  const hasParentChain =
                                    pkg.containsQty &&
                                    pkg.parentUnitName &&
                                    pkg.parentUnitName.toLowerCase() !== bd.baseUnit.toLowerCase();
                                  return (
                                      <div key={pkg.unitName} className="font-mono-num">
                                        {hasParentChain
                                          ? `1 ${pkg.unitName} = ${formatNumber(pkg.containsQty!)} ${pluralizeUnit(pkg.parentUnitName!, pkg.containsQty!)} (${formatNumber(pkg.conversionQty)})`
                                          : `1 ${pkg.unitName} = ${formatNumber(pkg.conversionQty)} ${pluralizeUnit(bd.baseUnit, pkg.conversionQty)}`}{' '}
                                        · {formatPKR(roundMoneyUp(pkg.salePrice))}
                                      </div>
                                    );
                                  })}
                                  {p.packagingUnits.length > 2 && (
                                    <div className="text-[10px] text-[var(--cm-accent-text)]">
                                      +{p.packagingUnits.length - 2} more levels
                                    </div>
                                  )}
                                </div>
                              )}
                            </td>
                            <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-secondary)] whitespace-nowrap">
                              {formatPKR(p.purchasePrice)}
                            </td>
                            <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-text-primary)] whitespace-nowrap">
                              {formatPKR(roundMoneyUp(p.salePrice))}
                            </td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-success)]">
                            {p.profitMarginPct}%
                          </td>
                          <td className={`py-2 px-3 text-right font-mono-num whitespace-nowrap ${stockClass}`}>
                            <div>{bd.totalLabel}</div>
                            {bd.packageBreakdownText && (
                              <div className="text-[11px] font-normal text-[var(--cm-text-muted)]">
                                ({bd.packageBreakdownText})
                              </div>
                            )}
                          </td>
                          <td className="py-2 px-3 font-mono-num text-xs">
                            {p.expiryDate ? (
                              <span
                                className={
                                  st.isExpired
                                    ? 'text-[var(--cm-danger)] font-semibold'
                                    : st.isNearingExpiry
                                      ? 'text-[var(--cm-warning)] font-semibold'
                                      : 'text-[var(--cm-text-secondary)]'
                                }
                              >
                                {formatDateDDMMYYYY(p.expiryDate)}
                              </span>
                            ) : (
                              <span className="text-[var(--cm-text-muted)]">—</span>
                            )}
                          </td>
                          <td className="py-2 px-3 text-right whitespace-nowrap">
                            <div className="inline-flex items-center gap-1">
                              <button
                                type="button"
                                onClick={() => openEditModal(p)}
                                className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-accent-text)] rounded cursor-pointer"
                                title="Edit product"
                              >
                                <Edit3 className="w-4 h-4" />
                              </button>
                              <button
                                type="button"
                                disabled={deletingProductId === p.id}
                                onClick={() => void handleDeleteProduct(p)}
                                className="inline-flex items-center gap-1 p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] rounded disabled:opacity-50 cursor-pointer"
                                title={deletingProductId === p.id ? 'Deleting product...' : 'Delete product'}
                                aria-label={`Delete ${p.name}`}
                              >
                                <Trash2 className="w-4 h-4" />
                                {deletingProductId === p.id && (
                                  <span className="text-xs font-medium text-[var(--cm-danger)]">Deleting...</span>
                                )}
                              </button>
                            </div>
                          </td>
                        </tr>
                        {isRowExpanded && (
                          <tr className="bg-[var(--cm-bg-subtle)]">
                            <td colSpan={9} className="px-4 py-3 space-y-2 text-xs">
                              <div className="flex flex-wrap items-center gap-x-5 gap-y-1 text-[var(--cm-text-secondary)]">
                                <span>
                                  <span className="text-[var(--cm-text-muted)]">Supplier:</span>{' '}
                                  <span className="text-[var(--cm-text-primary)]">{p.supplierName || '—'}</span>
                                </span>
                                {p.storageLocation && (
                                  <span>
                                    <span className="text-[var(--cm-text-muted)]">Location:</span>{' '}
                                    <span className="text-[var(--cm-text-primary)]">{p.storageLocation}</span>
                                  </span>
                                )}
                                {p.isReturnable && (
                                  <span>
                                    <span className="text-[var(--cm-text-muted)]">Empty Empties:</span>{' '}
                                    <span className="font-mono-num text-[var(--cm-text-primary)]">
                                      {formatNumber(p.emptyContainersOnHand || 0)} {p.returnableUnitName || 'Crate'}
                                    </span>
                                  </span>
                                )}
                                  <span>
                                    <span className="text-[var(--cm-text-muted)]">Wholesale ({bd.baseUnit}):</span>{' '}
                                    <span className="font-mono-num text-[var(--cm-text-primary)]">
                                      {roundMoneyUp(p.wholesalePrice || 0) > 0
                                        ? `${formatPKR(roundMoneyUp(p.wholesalePrice || 0))}/${bd.baseUnit}`
                                        : 'Not set'}
                                    </span>
                                    {(p.wholesaleMinQty || p.wholesaleMultipleQty) && (
                                      <span className="ml-1 text-[10px] text-[var(--cm-accent-text)] font-mono-num">
                                        ({[
                                          p.wholesaleMinQty ? `Min ${formatNumber(p.wholesaleMinQty)}` : '',
                                          p.wholesaleMultipleQty
                                            ? `×${formatNumber(p.wholesaleMultipleQty)}`
                                            : '',
                                        ]
                                          .filter(Boolean)
                                          .join(' · ')})
                                      </span>
                                    )}
                                  </span>
                                </div>
                                {Array.isArray(p.packagingUnits) && p.packagingUnits.length > 0 && (
                                  <div className="flex flex-wrap gap-1.5">
                                    {p.packagingUnits.map((pkg) => {
                                      const pkgRuleText = [
                                        pkg.wholesaleMinQty
                                          ? `Min ${formatNumber(pkg.wholesaleMinQty)}`
                                          : '',
                                        pkg.wholesaleMultipleQty
                                          ? `×${formatNumber(pkg.wholesaleMultipleQty)}`
                                          : '',
                                      ]
                                        .filter(Boolean)
                                        .join(' · ');
                                      return (
                                        <span
                                          key={pkg.unitName}
                                          className="px-2 py-0.5 rounded cm-surface border border-[var(--cm-border)] text-[11px] font-mono-num text-[var(--cm-text-secondary)]"
                                        >
                                          {pkg.unitName} ({formatNumber(pkg.conversionQty)}{' '}
                                          {pluralizeUnit(bd.baseUnit, pkg.conversionQty)}) · Buy{' '}
                                          {formatPKR(roundMoneyUp(pkg.purchasePrice))} · Retail{' '}
                                          {formatPKR(roundMoneyUp(pkg.salePrice))}
                                          {roundMoneyUp(pkg.wholesalePrice || 0) > 0
                                            ? ` · Wholesale ${formatPKR(roundMoneyUp(pkg.wholesalePrice || 0))}`
                                            : ''}
                                          {pkgRuleText ? ` (${pkgRuleText})` : ''}
                                        </span>
                                      );
                                    })}
                                  </div>
                                )}
                              <ProductRelatedSuggestions
                                shopId={activeShopId}
                                productId={p.id}
                                catalog={searchableCatalog}
                                onSelectProduct={(id) => setExpandedProductId(id)}
                              />
                            </td>
                          </tr>
                        )}
                      </Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>

            {filteredProducts.length > visibleProducts.length && (
              <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[var(--cm-text-muted)] font-mono-num">
                  Showing {formatNumber(visibleProducts.length)} of {formatNumber(filteredProducts.length)} products
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setCatalogRenderLimit((n) => n + 50)}
                    className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                  >
                    Show {Math.min(50, filteredProducts.length - visibleProducts.length)} more
                  </button>
                  <button
                    type="button"
                    onClick={() => setCatalogRenderLimit(filteredProducts.length)}
                    className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                  >
                    Show all ({formatNumber(filteredProducts.length)})
                  </button>
                </div>
              </div>
            )}
          </>
        )}
      </section>

      {/* Add / Edit Product Modal */}
      {modalState.open && (
        <ProductFormModal
          key={modalState.sessionId}
          activeShopId={activeShopId}
          editing={modalState.editing}
          products={products}
          categories={categories}
          brands={brands}
          suppliers={suppliers}
          productTemplates={productTemplates}
          categoryNameMap={categoryNameMap}
          categoryOptions={categoryOptions}
          supplierOptions={supplierOptions}
          indexedBrands={indexedBrands}
          frequentCategoryIds={frequentCategoryIds}
          frequentBrandIds={frequentBrandIds}
          frequentSupplierIds={frequentSupplierIds}
          frequentUnits={frequentUnits}
          unitOptions={unitOptions}
          onClose={closeModal}
          onOpenCatalogSettings={onOpenCatalogSettings}
          onSwitchToEditProduct={openEditModal}
        />
      )}
    </div>
  );
}
