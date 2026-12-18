import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SalesPage } from '../pages/SalesPage';
import type { Product, Sale, SaleItem } from '../types/shop';
import { formatPKR, getKarachiDateIso } from '../utils/formatters';

const mockUiState = vi.hoisted(() => ({
  products: [] as Product[],
  sales: [] as Sale[],
  saleItems: [] as SaleItem[],
  toastCalls: [] as Array<{ title?: string; message?: string; tone?: string }>,
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_ui_1', email: 'owner@caremart.pk', displayName: 'Owner' } },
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
    user: { uid: 'owner_ui_1', email: 'owner@caremart.pk', displayName: 'Owner' },
    shopId: 'owner_ui_1',
  }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: (payload: { title?: string; message?: string; tone?: string }) => {
      mockUiState.toastCalls.push(payload);
    },
    dismissToast: vi.fn(),
  }),
}));

vi.mock('../contexts/GoogleSheetsSyncContext', () => ({
  useGoogleSheetsSync: () => null,
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    products: mockUiState.products,
    categories: [{ id: 'cat_1', ownerUid: 'owner_ui_1', name: 'General', description: '' }],
    brands: [{ id: 'br_1', ownerUid: 'owner_ui_1', name: 'CareBrand', categoryIds: ['cat_1'], isActive: true }],
    suppliers: [],
    productTemplates: [],
    sales: mockUiState.sales,
    saleItems: mockUiState.saleItems,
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

vi.mock('../services/salesService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/salesService')>();
  return {
    ...actual,
    createSale: vi.fn(async () => 'sale_created'),
    editSale: vi.fn(async () => undefined),
    cancelSale: vi.fn(async () => undefined),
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

function setViewportMatches(isDesktop: boolean) {
  Object.defineProperty(window, 'matchMedia', {
    writable: true,
    value: vi.fn().mockImplementation((query: string) => ({
      matches: isDesktop,
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  });
}

function seedFortyFiveSales(): { expectedDailyTotal: number; expectedMonthlyTotal: number } {
  const todayIso = getKarachiDateIso();
  const prod: Product = {
    id: 'prod_1',
    ownerUid: 'owner_ui_1',
    name: 'LEO Baby Wipes',
    categoryId: 'cat_1',
    categoryName: 'General',
    brandId: 'br_1',
    brandName: 'CareBrand',
    purchasePrice: 100,
    salePrice: 200,
    wholesalePrice: 180,
    currentStock: 500,
    minStockLevel: 5,
    maxStockLevel: 1000,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Main',
    expiryDate: '',
    profitMarginPct: 50,
    isActive: true,
  };
  mockUiState.products = [prod];

  const sales: Sale[] = [];
  const saleItems: SaleItem[] = [];
  let expectedDailyTotal = 0;
  let expectedMonthlyTotal = 0;

  for (let i = 1; i <= 45; i += 1) {
    const saleId = `sale_${i}`;
    const totalAmount = 1000;
    expectedDailyTotal += totalAmount;
    expectedMonthlyTotal += totalAmount;
    sales.push({
      id: saleId,
      ownerUid: 'owner_ui_1',
      saleNumber: `SL-${String(i).padStart(4, '0')}`,
      saleDate: todayIso,
      saleDateTime: `${todayIso} 10:${String(i % 60).padStart(2, '0')}`,
      paymentMethod: 'Cash',
      totalAmount,
      totalCost: 600,
      totalProfit: 400,
      totalQuantity: 5,
      itemCount: 1,
      staffId: '__owner__',
      staffName: 'Owner',
      recordedByRole: 'owner',
      customerWhatsapp: i <= 20 ? `030011100${String(i).padStart(2, '0')}` : undefined,
      notes: '',
      status: 'completed',
    });
    saleItems.push({
      id: `si_${i}`,
      ownerUid: 'owner_ui_1',
      saleId,
      saleDate: todayIso,
      productId: prod.id,
      productName: prod.name,
      categoryId: 'cat_1',
      categoryName: 'General',
      brandId: 'br_1',
      brandName: 'CareBrand',
      quantity: 5,
      unitName: 'Piece',
      unitQuantity: 5,
      conversionFactor: 1,
      baseQuantity: 5,
      salePricePerUnit: 200,
      purchasePriceAtSale: 120,
      lineTotal: 1000,
      lineCost: 600,
      lineProfit: 400,
      status: 'completed',
    });
  }

  mockUiState.sales = sales;
  mockUiState.saleItems = saleItems;
  return { expectedDailyTotal, expectedMonthlyTotal };
}

describe('P3 SalesPage Single-Mount Responsive History + Windowed Pagination + Uncut Totals & CSV Export', () => {
  beforeEach(() => {
    mockUiState.toastCalls = [];
    seedFortyFiveSales();
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('mounts only mobile list on mobile viewport, expands collapsed Sales History, paginates DOM to 10 rows while summing all 45 sales, and exports all 20 WhatsApp contacts', async () => {
    setViewportMatches(false);
    let capturedCsvText = '';
    const originalCreateObjectURL = URL.createObjectURL;
    const originalRevokeObjectURL = URL.revokeObjectURL;
    URL.createObjectURL = vi.fn((blob: Blob) => {
      void blob.text().then((txt) => {
        capturedCsvText = txt;
      });
      return 'blob:mock';
    });
    URL.revokeObjectURL = vi.fn();

    try {
      const { container } = render(<SalesPage />);

      // Desktop table must NOT be mounted on mobile viewport
      expect(container.querySelector('table')).toBeNull();

      // KPI cards & header badge must reflect all 45 sales (PKR 45,000) even before expanding Sales History
      expect(screen.getByText('45 records')).toBeTruthy();
      expect(screen.getAllByText(formatPKR(45000)).length).toBeGreaterThanOrEqual(3);

      // Expand collapsed Sales History section
      fireEvent.click(screen.getByRole('button', { name: /Sales History/i }));

      // Initially renders 10 rows
      expect(screen.getByText('Showing 10 of 45 sales')).toBeTruthy();
      expect(screen.queryByText('SL-0001')).toBeTruthy();
      expect(screen.queryByText('SL-0010')).toBeTruthy();
      expect(screen.queryByText('SL-0011')).toBeNull();

      // Export CSV exports ALL 20 matching contacts across full filteredSales (beyond the 10 visible rows!)
      const exportBtn = screen.getByTitle(
        'Export customer WhatsApp numbers from filtered sales as CSV'
      );
      fireEvent.click(exportBtn);
      await vi.waitFor(() => {
        expect(capturedCsvText.length).toBeGreaterThan(0);
      });
      const csvLines = capturedCsvText.trim().split(/\r?\n/);
      expect(csvLines).toHaveLength(21); // 1 header + 20 customer WhatsApp records

      // Clicking "Show 10 more" reveals rows 11..20, then "Show all (45)" reveals all 45
      fireEvent.click(screen.getByRole('button', { name: /Show 10 more/i }));
      expect(screen.getByText('Showing 20 of 45 sales')).toBeTruthy();
      expect(screen.getByText('SL-0020')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: /Show all \(45\)/i }));
      expect(screen.getByText('SL-0045')).toBeTruthy();
      expect(screen.queryByText(/Showing .* of 45 sales/i)).toBeNull();
    } finally {
      URL.createObjectURL = originalCreateObjectURL;
      URL.revokeObjectURL = originalRevokeObjectURL;
    }
  });

  it('mounts only desktop table on desktop viewport, paginates tbody rows to 10, and expands all on "Show all (45)"', () => {
    setViewportMatches(true);
    const { container } = render(<SalesPage />);

    // Expand collapsed Sales History section
    fireEvent.click(screen.getByRole('button', { name: /Sales History/i }));

    const table = container.querySelector('table');
    expect(table).toBeTruthy();
    expect(table?.querySelectorAll('tbody tr')).toHaveLength(10);
    expect(screen.getByText('Showing 10 of 45 sales')).toBeTruthy();
    expect(screen.getByText('45 records')).toBeTruthy();
    expect(screen.getAllByText(formatPKR(45000)).length).toBeGreaterThanOrEqual(3);

    fireEvent.click(screen.getByRole('button', { name: /Show all \(45\)/i }));
    expect(table?.querySelectorAll('tbody tr')).toHaveLength(45);
  });
});
