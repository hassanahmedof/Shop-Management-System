import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PurchasesPage } from './PurchasesPage';
import type { Product, Purchase, PurchaseItem, Supplier } from '../types/shop';
import { getKarachiDateIso } from '../utils/formatters';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
  suppliers: [] as Supplier[],
  purchases: [] as Purchase[],
  purchaseItems: [] as PurchaseItem[],
  createPurchase: vi.fn<
    (
      uid: string,
      input: {
        items: Array<{
          salePricePerUnit?: number;
          purchasePricePerUnit: number;
          unitName?: string;
        }>;
      }
    ) => Promise<string>
  >(async () => 'po_new'),
  createSupplier: vi.fn(async () => 'sup_new'),
  cancelPurchase: vi.fn<() => Promise<void>>(async () => undefined),
  settlePurchaseBalance: vi.fn<() => Promise<void>>(async () => undefined),
  updateSupplier: vi.fn<() => Promise<void>>(async () => undefined),
  toastCalls: [] as Array<{ title?: string; message?: string; tone?: string }>,
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' } },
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
    throw err;
  },
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' },
    shopId: 'owner_1',
    sessionRole: 'owner',
    permissions: null,
  }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: (t: { title?: string; message?: string; tone?: string }) => {
      mockState.toastCalls.push(t);
    },
  }),
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    categories: [],
    brands: [],
    suppliers: mockState.suppliers,
    expenseCategories: [],
    products: mockState.products,
    staffCatalog: [],
    storefrontCatalog: [],
    sales: [],
    saleItems: [],
    purchases: mockState.purchases,
    purchaseItems: mockState.purchaseItems,
    expenses: [],
    stockMovements: [],
    stockAdjustments: [],
    inventoryBatches: [],
    staffMembers: [],
    staffSales: [],
    websiteOrders: [],
    auditLogs: [],
    backups: [],
    productTemplates: [],
    sheetsIntegration: null,
    sheetsSyncJobs: [],
    loading: false,
    error: null,
    shopSettings: {
      id: 'default',
      ownerUid: 'owner_1',
      shopName: 'CareMart',
      phone: '',
      address: '',
      receiptFooter: '',
      currency: 'PKR',
    },
  }),
}));

vi.mock('../services/purchasesService', () => ({
  createPurchase: mockState.createPurchase,
  cancelPurchase: mockState.cancelPurchase,
  settlePurchaseBalance: mockState.settlePurchaseBalance,
}));

vi.mock('../services/supplierService', () => ({
  createSupplier: mockState.createSupplier,
  updateSupplier: mockState.updateSupplier,
}));

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
    queryOwnerCollectionSlice: vi.fn(async () => []),
  };
});

function seedData(): void {
  const todayIso = getKarachiDateIso();
  mockState.suppliers = [
    {
      id: 'sup_1',
      ownerUid: 'owner_1',
      name: 'Metro Distributors',
      phone: '0300-1112233',
      address: 'Lahore',
      email: 'metro@example.com',
      totalPurchased: 2500,
      totalPaid: 2000,
      outstandingBalance: 500,
      notes: '',
    },
  ];
  mockState.products = [
    {
      id: 'prod_1',
      ownerUid: 'owner_1',
      name: 'LEO Baby Wipes 72s',
      categoryId: 'cat_1',
      categoryName: 'Baby Care',
      brandId: 'br_1',
      brandName: 'LEO',
      purchasePrice: 100,
      salePrice: 150,
      wholesalePrice: 140,
      currentStock: 10,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      expiryDate: '',
      profitMarginPct: 33.33,
      isActive: true,
    },
    {
      id: 'prod_zero_cost',
      ownerUid: 'owner_1',
      name: 'New Vitamin Drops',
      categoryId: 'cat_1',
      categoryName: 'Baby Care',
      brandId: 'br_1',
      brandName: 'LEO',
      purchasePrice: 0,
      salePrice: 300,
      wholesalePrice: 280,
      currentStock: 0,
      minStockLevel: 2,
      maxStockLevel: 50,
      unit: 'Bottle',
      baseUnit: 'Bottle',
      packagingUnits: [
        {
          unitName: 'Bottle',
          conversionQty: 1,
          allowPurchase: true,
          allowSale: true,
          purchasePrice: 0,
          salePrice: 300,
          wholesalePrice: 280,
        },
        {
          unitName: 'Box',
          conversionQty: 6,
          containsQty: 6,
          parentUnitName: 'Bottle',
          allowPurchase: true,
          allowSale: true,
          purchasePrice: 1200,
          salePrice: 1800,
          wholesalePrice: 1680,
        },
      ],
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      expiryDate: '',
      profitMarginPct: 100,
      isActive: true,
    },
  ];
  mockState.purchases = [
    {
      id: 'po_existing',
      ownerUid: 'owner_1',
      purchaseNumber: 'PO-0001',
      purchaseDate: todayIso,
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      paymentMethod: 'Cash',
      totalAmount: 2500,
      amountPaid: 2000,
      balanceDue: 500,
      totalQuantity: 10,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
  ];
  mockState.purchaseItems = [];
}

function selectSupplier(name: string): void {
  const trigger = screen.getByLabelText('Select supplier');
  fireEvent.click(trigger);
  fireEvent.focus(trigger);
  const listboxes = screen.getAllByRole('listbox');
  const optionBtn = within(listboxes[listboxes.length - 1]).getByRole('button', {
    name: new RegExp(name, 'i'),
  });
  fireEvent.click(optionBtn);
}

function quickAddProduct(name: string): void {
  const trigger = screen.getByLabelText('Quick add purchase product');
  fireEvent.click(trigger);
  fireEvent.focus(trigger);
  const listboxes = screen.getAllByRole('listbox');
  const optionBtn = within(listboxes[listboxes.length - 1]).getByRole('button', {
    name: new RegExp(name, 'i'),
  });
  fireEvent.click(optionBtn);
}

describe('PurchasesPage cost & sell price validation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockState.toastCalls = [];
    seedData();
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: true,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
  });

  afterEach(() => {
    cleanup();
  });

  it('pre-fills required Cost and editable Sell Price, blocks empty/0 cost, blocks sell < cost inline & on save, allows zero margin, and passes changed sellPrice on save', async () => {
    render(<PurchasesPage />);

    selectSupplier('Metro Distributors');
    quickAddProduct('LEO Baby Wipes 72s');

    const costInput = screen.getByLabelText(/Cost \/ Piece \(PKR\)/i) as HTMLInputElement;
    const sellInput = screen.getByLabelText(/Sell \/ Piece \(PKR\)/i) as HTMLInputElement;

    expect(costInput.required).toBe(true);
    expect(costInput.value).toBe('100');
    expect(sellInput.value).toBe('150');

    // 1. Empty cost is rejected
    fireEvent.change(costInput, { target: { value: '' } });
    expect(screen.getByRole('alert').textContent).toContain('greater than 0');
    fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    expect(mockState.createPurchase).not.toHaveBeenCalled();
    expect(
      screen.getByText(/Purchase cost is required and must be greater than 0 for "LEO Baby Wipes 72s"/i)
    ).toBeTruthy();

    // 2. Cost of 0 is rejected
    fireEvent.change(costInput, { target: { value: '0' } });
    fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    expect(mockState.createPurchase).not.toHaveBeenCalled();

    // 3. Sell price below cost shows inline validation and blocks save
    fireEvent.change(costInput, { target: { value: '120' } });
    fireEvent.change(sellInput, { target: { value: '110' } });
    expect(screen.getByRole('alert').textContent).toContain('cannot be less than purchase cost');

    fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    expect(mockState.createPurchase).not.toHaveBeenCalled();
    expect(
      screen.getByText(
        /Sell price \(PKR 110\) cannot be less than purchase cost \(PKR 120\) for "LEO Baby Wipes 72s"/i
      )
    ).toBeTruthy();

    // 4. Sell price equal to cost (zero margin) is valid
    fireEvent.change(sellInput, { target: { value: '120' } });
    expect(screen.queryByRole('alert')).toBeNull();

    // 5. Updating sell price to 180 passes salePricePerUnit: 180 to createPurchase
    fireEvent.change(sellInput, { target: { value: '180' } });
    expect(screen.getByText(/Updates sell price to PKR 180 \/ Piece/i)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    });

    await waitFor(() => {
      expect(mockState.createPurchase).toHaveBeenCalledTimes(1);
    });
    expect(mockState.createPurchase).toHaveBeenCalledWith(
      'owner_1',
      expect.objectContaining({
        supplierId: 'sup_1',
        items: [
          expect.objectContaining({
            productId: 'prod_1',
            purchasePricePerUnit: 120,
            salePricePerUnit: 180,
          }),
        ],
      })
    );
  });

  it('omits salePricePerUnit when sell price is left unchanged and pre-fills unit pricing on packaging unit switch while keeping existing PO history working', async () => {
    render(<PurchasesPage />);

    fireEvent.click(screen.getByRole('button', { name: /Purchase History/i }));

    // Existing PO history & Pay Due remain intact
    expect(screen.getAllByText('PO-0001').length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByRole('button', { name: /Pay Due/i }).length).toBeGreaterThanOrEqual(1);

    selectSupplier('Metro Distributors');
    quickAddProduct('New Vitamin Drops');

    const costInput = screen.getByLabelText(/Cost \/ Bottle \(PKR\)/i) as HTMLInputElement;
    const sellInput = screen.getByLabelText(/Sell \/ Bottle \(PKR\)/i) as HTMLInputElement;
    // Product with 0 default cost leaves Cost empty (required) while Sell pre-fills to 300
    expect(costInput.value).toBe('');
    expect(sellInput.value).toBe('300');

    // Switch purchase unit from Bottle to Box -> pre-fills Box cost (1200) & Box sell (1800)
    const unitSelect = screen.getByDisplayValue('Bottle') as HTMLSelectElement;
    fireEvent.change(unitSelect, { target: { value: 'Box' } });
    expect((screen.getByLabelText(/Cost \/ Box \(PKR\)/i) as HTMLInputElement).value).toBe('1200');
    expect((screen.getByLabelText(/Sell \/ Box \(PKR\)/i) as HTMLInputElement).value).toBe('1800');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    });

    await waitFor(() => {
      expect(mockState.createPurchase).toHaveBeenCalledTimes(1);
    });
    const payload = mockState.createPurchase.mock.calls[0]?.[1];
    expect(payload?.items[0].unitName).toBe('Box');
    expect(payload?.items[0].purchasePricePerUnit).toBe(1200);
    expect(payload?.items[0].salePricePerUnit).toBeUndefined();
  });

  it('validates purchaseDate and translates permission-denied sell-price errors into an actionable rules deployment message', async () => {
    render(<PurchasesPage />);

    selectSupplier('Metro Distributors');
    quickAddProduct('LEO Baby Wipes 72s');

    const dateInput = document.querySelector('input[type="date"][required]') as HTMLInputElement;
    fireEvent.change(dateInput, { target: { value: '' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    });
    expect(screen.getByText(/Please select a valid purchase date\./i)).toBeTruthy();
    expect(mockState.createPurchase).not.toHaveBeenCalled();

    fireEvent.change(dateInput, { target: { value: getKarachiDateIso() } });
    const sellInput = screen.getByLabelText(/Sell \/ Piece \(PKR\)/i) as HTMLInputElement;
    fireEvent.change(sellInput, { target: { value: '175' } });

    mockState.createPurchase.mockRejectedValueOnce(
      new Error(
        JSON.stringify({
          error: 'Missing or insufficient permissions.',
          operationType: 'write',
          path: 'shops/owner_1/purchases/po_fail',
        })
      )
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /Save Purchase/i }));
    });

    await waitFor(() => {
      expect(
        screen.getByText(/You do not have permission to update product sell prices during purchase/i)
      ).toBeTruthy();
    });
    expect(screen.queryByText(/shops\/owner_1/i)).toBeNull();
  });
});
