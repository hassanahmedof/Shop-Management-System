import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CatalogTemplateManagerSection } from '../components/CatalogTemplateManagerSection';
import { ProductsPage } from '../pages/ProductsPage';
import type { Brand, Category, ProductTemplate } from '../types/shop';
import { DEFAULT_PRODUCT_BRANDS } from '../utils/brands';
import { DEFAULT_PRODUCT_CATEGORIES, sortCategoriesForDisplay } from '../utils/packaging';
import { resolveTemplateCategoryAndBrand } from '../utils/productTemplateHelpers';
import { DEFAULT_PRODUCT_TEMPLATES } from '../utils/productTemplates';

const mockCategories: Category[] = sortCategoriesForDisplay(
  DEFAULT_PRODUCT_CATEGORIES.map((c) => ({
    id: c.id,
    ownerUid: 'owner_1',
    name: c.name,
    description: c.description,
  }))
);

const mockBrands: Brand[] = DEFAULT_PRODUCT_BRANDS.map((b) => ({
  id: b.id,
  ownerUid: 'owner_1',
  name: b.name,
  categoryIds: b.categoryIds,
  isActive: true,
}));

const mockTemplates: ProductTemplate[] = DEFAULT_PRODUCT_TEMPLATES.map((def) => {
  const resolved = resolveTemplateCategoryAndBrand(def, mockCategories, mockBrands);
  return {
    ...def,
    ownerUid: 'owner_1',
    categoryId: resolved.categoryId,
    categoryName: resolved.categoryName,
    brandId: resolved.brandId,
    brandName: resolved.brandName,
    isActive: true,
    isCustom: false,
  };
});

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_1' } },
  db: {},
  OperationType: {
    CREATE: 'create',
    UPDATE: 'update',
    DELETE: 'delete',
    LIST: 'list',
    GET: 'get',
    WRITE: 'write',
  },
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' },
    shopId: 'owner_1',
  }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: vi.fn(),
    dismissToast: vi.fn(),
  }),
}));

vi.mock('../contexts/GoogleSheetsSyncContext', () => ({
  useGoogleSheetsSync: () => null,
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    products: [],
    categories: mockCategories,
    brands: mockBrands,
    suppliers: [],
    productTemplates: mockTemplates,
    sales: [],
    saleItems: [],
    purchaseItems: [],
    staffMembers: [],
    adminMembers: [],
    inventoryBatches: [],
    settings: {
      shopName: 'CareMart',
      ownerName: 'Owner',
      expiryAlertDays: 30,
    },
  }),
}));

vi.mock('../services/productService', () => ({
  createProduct: vi.fn(),
  updateProduct: vi.fn(),
  deleteProduct: vi.fn(),
}));

vi.mock('../services/categoryBrandService', () => ({
  createBrand: vi.fn(),
  updateBrand: vi.fn(),
  toggleBrandStatus: vi.fn(),
  deleteBrand: vi.fn(),
  createCategory: vi.fn(),
}));

vi.mock('../services/supplierService', () => ({
  createSupplier: vi.fn(),
}));

vi.mock('../services/catalogTemplateService', () => ({
  createProductTemplate: vi.fn(),
  updateProductTemplate: vi.fn(),
  deleteProductTemplate: vi.fn(),
  toggleProductTemplateStatus: vi.fn(),
  runLiveCatalogAuditAndSync: vi.fn(),
}));

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
  };
});

function selectComboboxOption(combobox: HTMLElement, optionText: string) {
  fireEvent.focus(combobox);
  fireEvent.change(combobox, { target: { value: optionText } });
  const matches = screen.getAllByText(optionText);
  const optionBtn = matches[matches.length - 1].closest('button') || matches[matches.length - 1];
  fireEvent.click(optionBtn);
}

describe('ProductsPage category and brand filters with reorganized catalog', () => {
  beforeEach(() => {
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      configurable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: vi.fn(),
        removeListener: vi.fn(),
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('displays all newly added categories and Nofea in ProductsPage filters', async () => {
    render(<ProductsPage />);

    const categoryFilter = screen.getByRole('combobox', { name: 'Filter by category' });
    fireEvent.focus(categoryFilter);

    // Load past the first 20 options so all 23 categories are rendered in the dropdown
    const loadMoreBtn = screen.queryByRole('button', { name: /Load \d+ More Results/i });
    if (loadMoreBtn) {
      fireEvent.click(loadMoreBtn);
    }

    expect(screen.getByText('Tea, Coffee & Whiteners')).toBeTruthy();
    expect(screen.getByText('Dairy & Milk')).toBeTruthy();
    expect(screen.getByText('Cooking Oil & Ghee')).toBeTruthy();
    expect(screen.getByText('Spices, Sauces & Condiments')).toBeTruthy();
    expect(screen.getByText('Pantry Staples, Rice & Spreads')).toBeTruthy();
    expect(screen.getByText('Frozen Foods')).toBeTruthy();
    expect(screen.getByText('Batteries & Electronics')).toBeTruthy();
    expect(screen.getByText('Other Products')).toBeTruthy();

    fireEvent.mouseDown(document.body);

    const brandFilter = screen.getByRole('combobox', { name: 'Filter by brand' });
    fireEvent.focus(brandFilter);
    fireEvent.change(brandFilter, { target: { value: 'Nofea' } });

    expect(await screen.findByText('Nofea')).toBeTruthy();
    expect(screen.getByText('Hygiene & Sanitary')).toBeTruthy();
  });

  it('shows templates for every newly added category and combines category + brand filters in Add Product modal', () => {
    render(<ProductsPage />);

    fireEvent.click(screen.getByRole('button', { name: /Add Product/i }));

    const modalCat = screen.getByRole('combobox', { name: 'Select category' });
    const modalBrand = screen.getByRole('combobox', { name: 'Select brand' });

    const newCategoryCases = [
      { catName: 'Tea, Coffee & Whiteners', brandName: 'Tapal', sampleText: /Tapal/i },
      { catName: 'Dairy & Milk', brandName: "Olper's", sampleText: /Olper/i },
      { catName: 'Cooking Oil & Ghee', brandName: 'Dalda', sampleText: /Dalda/i },
      { catName: 'Spices, Sauces & Condiments', brandName: 'Shangrila', sampleText: /Shangrila/i },
      { catName: 'Pantry Staples, Rice & Spreads', brandName: 'Guard', sampleText: /Guard/i },
      { catName: 'Frozen Foods', brandName: "K&N's", sampleText: /K&N/i },
      { catName: 'Batteries & Electronics', brandName: 'Duracell', sampleText: /Duracell/i },
      { catName: 'Hygiene & Sanitary', brandName: 'Nofea', sampleText: /Nofea/i },
    ];

    for (const c of newCategoryCases) {
      selectComboboxOption(modalCat, c.catName);

      // Category-level template count must be non-zero
      const heading = screen.getByText(/Suggested Catalog Products \(\d+\)/i);
      const catCount = Number(heading.textContent?.match(/\((\d+)\)/)?.[1] || 0);
      expect(catCount, `Expected templates in ${c.catName}`).toBeGreaterThan(0);

      // Selecting a brand within that category filters templates cleanly
      selectComboboxOption(modalBrand, c.brandName);
      const brandHeading = screen.getByText(/Suggested Catalog Products \(\d+\)/i);
      const brandCount = Number(brandHeading.textContent?.match(/\((\d+)\)/)?.[1] || 0);
      expect(brandCount, `Expected templates for ${c.catName} + ${c.brandName}`).toBeGreaterThan(0);
      expect(brandCount).toBeLessThanOrEqual(catCount);
      expect(screen.getAllByText(c.sampleText).length).toBeGreaterThan(0);
    }
  });

  it('filters templates accurately by category and brand together in CatalogTemplateManagerSection', () => {
    render(
      <CatalogTemplateManagerSection
        shopId="owner_1"
        productTemplates={mockTemplates}
        categories={mockCategories}
        brands={mockBrands}
      />
    );

    // Expand collapsible Product Suggestion Catalog section
    fireEvent.click(screen.getByRole('button', { name: /Product Suggestion Catalog/i }));

    const catSelect = screen.getByLabelText('Filter catalog by category') as HTMLSelectElement;
    const brandSelect = screen.getByLabelText('Filter catalog by brand') as HTMLSelectElement;

    fireEvent.change(catSelect, { target: { value: 'cat_tea_coffee' } });
    expect(Array.from(brandSelect.options).some((o) => o.value === 'brand_tapal')).toBe(true);
    expect(Array.from(brandSelect.options).some((o) => o.value === 'brand_duracell')).toBe(false);

    fireEvent.change(brandSelect, { target: { value: 'brand_tapal' } });
    expect(screen.getAllByText(/Tapal/i).length).toBeGreaterThan(0);
    expect(screen.queryByText(/Duracell/i)).toBeNull();

    // Switching to Frozen Foods + K&N's shows K&N's templates cleanly
    fireEvent.change(catSelect, { target: { value: 'cat_frozen_foods' } });
    fireEvent.change(brandSelect, { target: { value: 'brand_kns' } });
    expect(screen.getAllByText(/K&N/i).length).toBeGreaterThan(0);
  });
});
