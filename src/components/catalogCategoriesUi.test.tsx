import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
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

vi.mock('../services/shopService', () => ({
  createProduct: vi.fn(),
  updateProduct: vi.fn(),
  deleteProduct: vi.fn(),
  createBrand: vi.fn(),
  createCategory: vi.fn(),
  createSupplier: vi.fn(),
  createProductTemplate: vi.fn(),
}));

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
  };
});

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
});
