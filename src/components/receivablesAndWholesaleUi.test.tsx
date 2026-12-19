// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type IndexedBrandsCatalog, ProductFormModal } from './ProductFormModal';
import { AnalyticsPage } from '../pages/AnalyticsPage';
import { ReportsPage } from '../pages/ReportsPage';
import { SalesPage } from '../pages/SalesPage';
import type { Brand, Customer, CustomerPayment, Product, Sale } from '../types/shop';
import { getKarachiDateIso } from '../utils/formatters';

const uiMock = vi.hoisted(() => ({
  products: [] as Product[],
  sales: [] as Sale[],
  customers: [] as Customer[],
  customerPayments: [] as CustomerPayment[],
  ensureDateRangeLoaded: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  stockAdjustmentsHasMore: false,
  ensureAllStockAdjustmentsLoaded: vi.fn<() => Promise<void>>(async () => undefined),
  createProduct: vi.fn<(...args: unknown[]) => Promise<string>>(async () => 'prod_new'),
  updateProduct: vi.fn<(...args: unknown[]) => Promise<void>>(async () => undefined),
  createSale: vi.fn<(...args: unknown[]) => Promise<string>>(async () => 'sale_new'),
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_ui_1', displayName: 'Owner', email: 'owner@caremart.test' } },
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
    user: { uid: 'owner_ui_1', email: 'owner@caremart.test', displayName: 'Owner' },
    shopId: 'owner_ui_1',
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
    products: uiMock.products,
    categories: [{ id: 'cat_1', ownerUid: 'owner_ui_1', name: 'Baby Care', description: '' }],
    brands: [{ id: 'br_1', ownerUid: 'owner_ui_1', name: 'CareDry', categoryIds: ['cat_1'], isActive: true }],
    suppliers: [
      {
        id: 'sup_1',
        ownerUid: 'owner_ui_1',
        name: 'Main Supplier',
        phone: '03001112233',
        address: '',
        totalPurchased: 0,
        totalPaid: 0,
        outstandingBalance: 0,
        notes: '',
      },
    ],
    customers: uiMock.customers,
    customerPayments: uiMock.customerPayments,
    productTemplates: [],
    sales: uiMock.sales,
    saleItems: [],
    purchases: [],
    purchaseItems: [],
    purchaseReturns: [],
    supplierCredits: [],
    ownerWithdrawals: [],
    stockAdjustments: [],
    stockAdjustmentsHasMore: uiMock.stockAdjustmentsHasMore,
    inventoryBatches: [],
    expenses: [],
    stockMovements: [],
    staffMembers: [],
    adminMembers: [],
    settings: {
      shopName: 'CareMart',
      ownerName: 'Owner',
      expiryAlertDays: 30,
    },
    hotWindowCutoffIso: getKarachiDateIso(),
    ensureDateRangeLoaded: uiMock.ensureDateRangeLoaded,
    ensureAllStockAdjustmentsLoaded: uiMock.ensureAllStockAdjustmentsLoaded,
    rangeLoading: false,
    lifetimeKPIs: null,
  }),
}));

vi.mock('../services/productService', () => ({
  createProduct: (...args: unknown[]) => uiMock.createProduct(...(args as [])),
  updateProduct: (...args: unknown[]) => uiMock.updateProduct(...(args as [])),
}));

vi.mock('../services/salesService', () => ({
  createSale: (...args: unknown[]) => uiMock.createSale(...(args as [])),
  editSale: vi.fn(),
  cancelSale: vi.fn(),
}));

vi.mock('../services/customerService', () => ({
  createCustomer: vi.fn(async () => 'cust_created'),
  updateCustomer: vi.fn(async () => undefined),
  deleteCustomer: vi.fn(async () => undefined),
  recordCustomerPayment: vi.fn(async () => 'pay_created'),
}));

vi.mock('../services/categoryBrandService', () => ({
  createBrand: vi.fn(),
  createCategory: vi.fn(),
}));

vi.mock('../services/supplierService', () => ({
  createSupplier: vi.fn(),
}));

vi.mock('../services/catalogTemplateService', () => ({
  createProductTemplate: vi.fn(),
}));

vi.mock('../services/ledgerQueryService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/ledgerQueryService')>();
  return {
    ...actual,
    fetchYearTotalsUnfiltered: vi.fn(async () => []),
    fetchMonthTotalsUnfiltered: vi.fn(async () => []),
    discoverFiscalYearBounds: vi.fn(async () => null),
    fetchSaleItemsBySaleId: vi.fn(async () => []),
  };
});

vi.mock('../services/inventoryBatchService', () => ({
  selectMinimalFifoBatchPrefix: () => ({
    prefixBatchIds: [],
    hasMoreActiveBatchesByProduct: {},
  }),
}));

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

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children: unknown }) => <div>{children as never}</div>,
  LineChart: ({ children }: { children: unknown }) => <div>{children as never}</div>,
  BarChart: ({ children }: { children: unknown }) => <div>{children as never}</div>,
  Line: () => null,
  Bar: () => null,
  CartesianGrid: () => null,
  Legend: () => null,
  ReferenceLine: () => null,
  Tooltip: () => null,
  XAxis: () => null,
  YAxis: () => null,
}));

function buildIndexedBrandsFixture(brands: Brand[]): IndexedBrandsCatalog {
  const activeByCategory = new Map<string, Brand[]>();
  const byId = new Map<string, Brand>();
  const baseOptionById = new Map<string, { value: string; label: string }>();
  for (const b of brands) {
    byId.set(b.id, b);
    baseOptionById.set(b.id, { value: b.id, label: b.name });
    for (const cid of b.categoryIds || []) {
      const list = activeByCategory.get(cid);
      if (list) list.push(b);
      else activeByCategory.set(cid, [b]);
    }
  }
  return {
    activeAll: brands,
    activeByCategory,
    byId,
    baseOptionById,
    allOptions: brands.map((b) => ({ value: b.id, label: b.name })),
  };
}

function seedUiData() {
  const today = getKarachiDateIso();
  uiMock.products = [
    {
      id: 'p_custom_ws',
      ownerUid: 'owner_ui_1',
      name: 'Nursery Powder 200g',
      categoryId: 'cat_1',
      categoryName: 'Baby Care',
      brandId: 'br_1',
      brandName: 'CareDry',
      purchasePrice: 300,
      salePrice: 500,
      wholesalePrice: 0,
      currentStock: 50,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_1',
      supplierName: 'Main Supplier',
      expiryDate: '',
      profitMarginPct: 40,
      isActive: true,
    },
  ];
  uiMock.customers = [
    {
      id: 'c_no_phone',
      ownerUid: 'owner_ui_1',
      name: 'Akbar Traders',
      phone: '',
      address: 'Lahore',
      totalBilled: 5000,
      totalPaid: 2000,
      outstandingBalance: 3000,
      notes: '',
      isActive: true,
      createdAt: {} as never,
      updatedAt: {} as never,
    },
  ];
  uiMock.sales = [
    {
      id: 's_1',
      ownerUid: 'owner_ui_1',
      saleNumber: 'SL-001',
      saleDate: today,
      saleDateTime: '14-12-2026 10:00',
      saleType: 'wholesale',
      customerId: 'c_no_phone',
      customerName: 'Akbar Traders',
      paymentMethod: 'Cash',
      totalAmount: 3000,
      amountPaid: 0,
      balanceDue: 3000,
      paymentStatus: 'unpaid',
      totalCost: 2000,
      totalProfit: 1000,
      totalQuantity: 5,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
    {
      id: 's_2',
      ownerUid: 'owner_ui_1',
      saleNumber: 'SL-002',
      saleDate: today,
      saleDateTime: '14-12-2026 11:00',
      saleType: 'retail',
      customerId: 'c_no_phone',
      customerName: 'Akbar Traders',
      paymentMethod: 'Online',
      totalAmount: 2000,
      amountPaid: 2000,
      balanceDue: 0,
      paymentStatus: 'paid',
      totalCost: 1200,
      totalProfit: 800,
      totalQuantity: 2,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
  ];
  uiMock.customerPayments = [
    {
      id: 'cp_1',
      ownerUid: 'owner_ui_1',
      paymentNumber: 'CP-001',
      paymentDate: today,
      customerId: 'c_no_phone',
      customerName: 'Akbar Traders',
      amount: 1000,
      paymentMethod: 'Online',
      allocations: [],
      notes: '',
      createdAt: {} as never,
    },
  ];
}

describe('Receivables, Analytics, Reports & Wholesale UI regressions', () => {
  beforeEach(() => {
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: query.includes('min-width'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    window.HTMLElement.prototype.scrollIntoView = vi.fn();
    seedUiData();
    uiMock.ensureDateRangeLoaded.mockClear();
    uiMock.stockAdjustmentsHasMore = false;
    uiMock.ensureAllStockAdjustmentsLoaded.mockClear();
    uiMock.createProduct.mockClear();
    uiMock.updateProduct.mockClear();
    uiMock.createSale.mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('AnalyticsPage requests customerPayments across products, comparison, and pnl tabs when loading historical date ranges', async () => {
    render(<AnalyticsPage />);

    // Default tab is Product Performance (with 30-day range starting before today/cutoff) -> includes customerPayments
    await waitFor(() => {
      expect(uiMock.ensureDateRangeLoaded).toHaveBeenCalled();
    });
    const firstCols = (uiMock.ensureDateRangeLoaded.mock.calls[0]?.[2] ?? []) as string[];
    expect(firstCols).toContain('customerPayments');

    // Switch to Monthly & Yearly tab -> also loads customerPayments for the period strip
    uiMock.ensureDateRangeLoaded.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Monthly & Yearly/i }));
    await waitFor(() => {
      const hasComparisonPayments = uiMock.ensureDateRangeLoaded.mock.calls.some((call) =>
        ((call[2] ?? []) as string[]).includes('customerPayments')
      );
      expect(hasComparisonPayments).toBe(true);
    });

    // Switch to Profit & Loss tab -> also loads customerPayments
    uiMock.ensureDateRangeLoaded.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Profit & Loss/i }));
    await waitFor(() => {
      const hasPnlPayments = uiMock.ensureDateRangeLoaded.mock.calls.some((call) =>
        ((call[2] ?? []) as string[]).includes('customerPayments')
      );
      expect(hasPnlPayments).toBe(true);
    });
  });

  it('AnalyticsPage defers full stockAdjustments loading until pnl/comparison tabs and skips when filtered', async () => {
    uiMock.stockAdjustmentsHasMore = true;
    render(<AnalyticsPage />);

    // Default tab is products -> should NOT trigger full stockAdjustments scan
    await waitFor(() => {
      expect(uiMock.ensureDateRangeLoaded).toHaveBeenCalled();
    });
    expect(uiMock.ensureAllStockAdjustmentsLoaded).not.toHaveBeenCalled();

    // Switching to Profit & Loss (unfiltered) -> triggers full stockAdjustments load
    fireEvent.click(screen.getByRole('button', { name: /Profit & Loss/i }));
    await waitFor(() => {
      expect(uiMock.ensureAllStockAdjustmentsLoaded).toHaveBeenCalledTimes(1);
    });

    // Switching to Monthly & Yearly (unfiltered) -> checks full stockAdjustments load
    uiMock.ensureAllStockAdjustmentsLoaded.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /Monthly & Yearly/i }));
    await waitFor(() => {
      expect(uiMock.ensureAllStockAdjustmentsLoaded).toHaveBeenCalledTimes(1);
    });
  });

  it('ReportsPage keeps customer_receivables Open Bills consistent with Outstanding (PKR) even when filters are applied', async () => {
    render(<ReportsPage />);

    // Open report directory and select Customer Receivables Report
    fireEvent.click(screen.getByRole('button', { name: /All .* Report Types/i }));
    fireEvent.click(screen.getByRole('button', { name: /Customer Receivables Report/i }));

    // Filter to Payment = Online (s_1 unpaid Cash bill must still count in Open Bills!)
    const paymentCombo = screen.getByRole('combobox', { name: /Filter report by payment method/i });
    fireEvent.focus(paymentCombo);
    const listbox = await screen.findByRole('listbox');
    const onlineBtn = within(listbox).getByRole('button', { name: /Online/i });
    fireEvent.click(onlineBtn);

    await waitFor(() => {
      const rows = screen.getAllByRole('row');
      const akbarRow = rows.find((r) => r.textContent?.includes('Akbar Traders'));
      expect(akbarRow).toBeTruthy();
      expect(akbarRow?.textContent).toContain('3000'); // Outstanding
      expect(akbarRow?.textContent).toContain('1000'); // Collections in Period (Online)
      // Open Bills cell (index 7) must be 1 (s_1 Cash unpaid), not 0!
      const cells = Array.from(akbarRow!.querySelectorAll('td')).map((td) => td.textContent?.trim());
      expect(cells[7]).toBe('1');
    });
  });

  it('ProductFormModal rejects invalid wholesale MOQ vs Multiple ratios on submit without calling save services', async () => {
    const sampleBrands: Brand[] = [
      { id: 'br_1', ownerUid: 'owner_ui_1', name: 'CareDry', categoryIds: ['cat_1'], isActive: true },
    ];
    render(
      <ProductFormModal
        editing={null}
        activeShopId="owner_ui_1"
        products={[]}
        categories={[{ id: 'cat_1', ownerUid: 'owner_ui_1', name: 'Baby Care', description: '' }]}
        brands={sampleBrands}
        suppliers={[]}
        productTemplates={[]}
        categoryNameMap={new Map([['cat_1', 'Baby Care']])}
        categoryOptions={[{ value: 'cat_1', label: 'Baby Care' }]}
        supplierOptions={[]}
        indexedBrands={buildIndexedBrandsFixture(sampleBrands)}
        frequentCategoryIds={[]}
        frequentBrandIds={[]}
        frequentSupplierIds={[]}
        frequentUnits={[]}
        unitOptions={[{ value: 'Piece', label: 'Piece' }]}
        onClose={vi.fn()}
      />
    );

    const nameInput = screen.getByPlaceholderText(/custom product name/i);
    fireEvent.change(nameInput, { target: { value: 'Test Baby Oil' } });

    const minInput = screen.getByPlaceholderText('No minimum');
    const multInput = screen.getByPlaceholderText('Any quantity');

    // Case 1: MOQ=5, Multiple=3 -> valid step=1 inputs, fails exact multiple rule
    fireEvent.change(minInput, { target: { value: '5' } });
    fireEvent.change(multInput, { target: { value: '3' } });

    fireEvent.click(screen.getByRole('button', { name: /Add Product/i }));

    await waitFor(() => {
      expect(screen.getByText(/must be an exact multiple/i)).toBeTruthy();
    });
    expect(uiMock.createProduct).not.toHaveBeenCalled();

    // Case 2: MOQ=2 < Multiple=3
    fireEvent.change(minInput, { target: { value: '2' } });
    fireEvent.change(multInput, { target: { value: '3' } });
    fireEvent.click(screen.getByRole('button', { name: /Add Product/i }));

    await waitFor(() => {
      expect(screen.getByText(/must be greater than or equal/i)).toBeTruthy();
    });
    expect(uiMock.createProduct).not.toHaveBeenCalled();
  });

  it('SalesPage lets owner quick-add a wholesale product with catalog wholesalePrice=0, enter custom price, and enforces required phone only on unpaid/partial credit bills', async () => {
    render(<SalesPage />);

    // Switch to Wholesale mode
    fireEvent.click(screen.getByRole('button', { name: /^wholesale$/i }));

    // Search & quick-add product whose catalog wholesalePrice === 0
    const quickInput = document.getElementById('quick-add-product-search') as HTMLInputElement;
    expect(quickInput).toBeTruthy();
    fireEvent.focus(quickInput);
    fireEvent.change(quickInput, { target: { value: 'Nursery Powder' } });
    const quickListbox = await screen.findByRole('listbox');
    const quickOptionBtn = within(quickListbox).getByRole('option').querySelector('button');
    expect(quickOptionBtn).toBeTruthy();
    fireEvent.click(quickOptionBtn!);

    // Row should be added (and auto-expanded) with selling price input = 0
    const priceInput = await screen.findByLabelText(/Selling price for Nursery Powder 200g/i);
    expect((priceInput as HTMLInputElement).value).toBe('0');

    // Save button in wholesale mode with price=0 should reject
    const saveBtn = screen.getByRole('button', { name: /Save Wholesale Sale/i });
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getAllByText(/Wholesale price is missing or zero/i).length).toBeGreaterThan(0);
    });

    // Enter valid custom wholesale price = 420 and select unpaid + Akbar Traders (no phone)
    fireEvent.change(priceInput, { target: { value: '420' } });

    fireEvent.click(screen.getByRole('button', { name: /^unpaid$/i }));
    const customerCombo = screen.getByRole('combobox', { name: /Select customer/i });
    fireEvent.focus(customerCombo);
    const custListbox = await screen.findByRole('listbox');
    const akbarBtn = within(custListbox).getByRole('button', { name: /Akbar Traders/i });
    fireEvent.click(akbarBtn);

    // Unpaid sale with customer lacking phone -> blocks without WhatsApp
    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(screen.getByText(/phone\/WhatsApp number is required/i)).toBeTruthy();
    });
    expect(uiMock.createSale).not.toHaveBeenCalled();

    // Paid walk-in sale with custom wholesale price 420 succeeds without phone
    fireEvent.click(screen.getByRole('button', { name: /^paid$/i }));
    fireEvent.focus(customerCombo);
    const walkInListbox = await screen.findByRole('listbox');
    const walkInBtn = within(walkInListbox).getByRole('button', { name: /Walk-in Customer/i });
    fireEvent.click(walkInBtn);

    fireEvent.click(saveBtn);
    await waitFor(() => {
      expect(uiMock.createSale).toHaveBeenCalledTimes(1);
    });
    const callArg = uiMock.createSale.mock.calls[0]?.[1] as unknown as {
      saleType: string;
      items: Array<{ salePricePerUnit: number }>;
    };
    expect(callArg.saleType).toBe('wholesale');
    expect(callArg.items[0].salePricePerUnit).toBe(420);
  });
});
