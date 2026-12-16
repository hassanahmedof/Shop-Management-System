import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InventoryPage } from '../pages/InventoryPage';
import { ProductsPage } from '../pages/ProductsPage';
import type { Product } from '../types/shop';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_ui_scale' } },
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
    user: { uid: 'owner_ui_scale', email: 'owner@caremart.pk', displayName: 'Owner' },
    shopId: 'owner_ui_scale',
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
    products: mockState.products,
    categories: [{ id: 'cat_1', ownerUid: 'owner_ui_scale', name: 'Baby Care', description: '' }],
    brands: [{ id: 'br_1', ownerUid: 'owner_ui_scale', name: 'LEO', categoryIds: ['cat_1'], isActive: true }],
    suppliers: [
      {
        id: 'sup_1',
        ownerUid: 'owner_ui_scale',
        name: 'Main Supplier',
        phone: '03001112233',
        address: '',
        totalPurchased: 0,
        totalPaid: 0,
        outstandingBalance: 0,
        notes: '',
      },
    ],
    productTemplates: [],
    sales: [],
    saleItems: [],
    purchaseItems: [],
    stockMovements: [],
    stockAdjustments: [],
    inventoryBatches: [],
    settings: {
      shopName: 'CareMart',
      ownerName: 'Owner',
      expiryAlertDays: 30,
    },
    hasOlderStockMovements: false,
    loadingOlderStockMovements: false,
    loadOlderStockMovements: vi.fn(),
  }),
}));

vi.mock('../services/productService', () => ({
  createProduct: vi.fn(),
  updateProduct: vi.fn(),
  deleteProduct: vi.fn(),
}));

vi.mock('../services/stockAdjustmentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/stockAdjustmentService')>();
  return {
    ...actual,
    createStockAdjustment: vi.fn(),
    fetchHistoricalInventoryBatches: vi.fn(async () => []),
  };
});

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
  };
});

function buildSyntheticUiProducts(count: number): Product[] {
  return Array.from({ length: count }, (_, i) => ({
    id: `ui_prod_${i + 1}`,
    ownerUid: 'owner_ui_scale',
    name: `Catalog Item ${String(i + 1).padStart(3, '0')}`,
    categoryId: 'cat_1',
    categoryName: 'Baby Care',
    brandId: 'br_1',
    brandName: 'LEO',
    purchasePrice: 100,
    salePrice: 150,
    wholesalePrice: 140,
    currentStock: 10,
    minStockLevel: 2,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    expiryDate: '',
    profitMarginPct: 33.33,
    isActive: true,
  }));
}

describe('Bounded 50-row UI render pagination tests', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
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
    mockState.products = buildSyntheticUiProducts(120);
  });

  afterEach(() => {
    cleanup();
  });

  it('bounds ProductsPage initial render to 50 rows and expands incrementally via Show more / Show all', () => {
    const { container } = render(<ProductsPage />);

    expect(screen.getByText('120 products')).toBeTruthy();
    expect(screen.getByText('Showing 50 of 120 products')).toBeTruthy();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(50);

    fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
    expect(screen.getByText('Showing 100 of 120 products')).toBeTruthy();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(100);

    fireEvent.click(screen.getByRole('button', { name: 'Show all (120)' }));
    expect(screen.queryByText(/Showing \d+ of 120 products/)).toBeNull();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(120);
  }, 15000);

  it('bounds InventoryPage Stock Overview to 50 rows while preserving full 120-product KPI totals', () => {
    const { container } = render(<InventoryPage />);

    // 120 products * 10 stock = 1,200 total stock units; 120 * 10 * 150 = PKR 180,000 retail value
    expect(screen.getByText('1,200')).toBeTruthy();
    expect(screen.getByText('Showing 50 of 120 products')).toBeTruthy();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(50);

    fireEvent.click(screen.getByRole('button', { name: 'Show 50 more' }));
    expect(screen.getByText('Showing 100 of 120 products')).toBeTruthy();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(100);
  });
});
