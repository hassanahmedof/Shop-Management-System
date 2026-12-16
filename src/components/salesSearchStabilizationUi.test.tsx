import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SalesPage } from '../pages/SalesPage';
import {
  getProductSearchPerfStats,
  resetProductSearchPerfStats,
} from '../services/productSearchService';
import type { Product } from '../types/shop';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
  categories: [{ id: 'cat_1', ownerUid: 'owner_1', name: 'Baby Care', description: '' }],
  productTemplates: [],
}));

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
    products: mockState.products,
    categories: mockState.categories,
    brands: [],
    suppliers: [],
    productTemplates: mockState.productTemplates,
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

vi.mock('../services/salesService', () => ({
  createSale: vi.fn(),
  editSale: vi.fn(),
  cancelSale: vi.fn(),
}));

vi.mock('../services/inventoryBatchService', () => ({
  selectMinimalFifoBatchPrefix: vi.fn(),
}));

vi.mock('../services/ledgerQueryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/ledgerQueryService')>();
  return {
    ...actual,
    fetchSaleItemsBySaleId: vi.fn(async () => []),
    searchSalesTargeted: vi.fn(async () => []),
  };
});

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
  };
});

vi.mock('../hooks/useSalesAssistant', () => ({
  useSalesAssistant: () => ({
    suggestion: null,
    dismissSuggestion: vi.fn(),
    onSuggestionAccepted: vi.fn(),
    onProductAdded: vi.fn(),
    onCartCleared: vi.fn(),
    onSaleSaved: vi.fn(),
  }),
}));

function makeProduct(i: number, overrides: Partial<Product> = {}): Product {
  return {
    id: `p_${i}`,
    ownerUid: 'owner_1',
    name: `Care Product ${i}`,
    categoryId: 'cat_1',
    categoryName: 'Baby Care',
    brandId: 'br_1',
    brandName: 'LEO',
    purchasePrice: 150,
    salePrice: 220,
    wholesalePrice: 200,
    currentStock: 25,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    expiryDate: '',
    profitMarginPct: 31.8,
    isActive: true,
    ...overrides,
  };
}

describe('SalesPage UI regression: stock updates keep search index intact and show fresh stock', () => {
  beforeEach(() => {
    resetProductSearchPerfStats();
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

  it('does not rebuild product search indexes when stock decrements on SalesPage and renders fresh stock / out-of-stock lock', async () => {
    mockState.products = [
      makeProduct(1, { name: 'LEO Baby Wipes 72s', currentStock: 25 }),
      makeProduct(2, { name: 'LEO Baby Lotion 200ml', currentStock: 5 }),
      ...Array.from({ length: 198 }, (_, idx) => makeProduct(idx + 3, { currentStock: 12 })),
    ];

    const { rerender } = render(<SalesPage />);
    const quickInput = document.getElementById('quick-add-product-search') as HTMLInputElement;
    expect(quickInput).toBeTruthy();

    fireEvent.focus(quickInput);
    fireEvent.change(quickInput, { target: { value: 'LEO Baby' } });
    await waitFor(() => {
      expect(screen.getByText(/Stock: 25 Piece/i)).toBeTruthy();
    });

    // Clear counters before simulating a completed sale updating product stocks
    resetProductSearchPerfStats();

    mockState.products = mockState.products.map((p) => {
      if (p.id === 'p_1') return { ...p, currentStock: 18 };
      if (p.id === 'p_2') return { ...p, currentStock: 0 };
      return p;
    });

    rerender(<SalesPage />);

    // Fresh stock counts & Out of Stock state reflect immediately without rebuilding search indexes
    await waitFor(() => {
      expect(screen.getByText(/Stock: 18 Piece/i)).toBeTruthy();
      expect(screen.getByText(/Out of Stock/i)).toBeTruthy();
    });

    const stats = getProductSearchPerfStats();
    expect(stats.indexBuilds).toBe(0);
    expect(stats.compiledCatalogRebuilds).toBe(0);
    expect(stats.compiledIndexReuses).toBe(1);
    expect(stats.candidateCacheHits).toBe(1);
  });
});
