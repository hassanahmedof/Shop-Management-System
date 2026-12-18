import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SearchableSelect, type SearchableSelectOption } from './SearchableSelect';
import { InventoryPage } from '../pages/InventoryPage';
import { ProductsPage } from '../pages/ProductsPage';
import { PurchasesPage } from '../pages/PurchasesPage';
import type {
  Brand,
  Category,
  InventoryBatch,
  Product,
  Purchase,
  PurchaseItem,
  Supplier,
} from '../types/shop';
import { getKarachiDateIso } from '../utils/formatters';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
  categories: [] as Category[],
  brands: [] as Brand[],
  suppliers: [] as Supplier[],
  purchases: [] as Purchase[],
  purchaseItems: [] as PurchaseItem[],
  inventoryBatches: [] as InventoryBatch[],
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_search_1', email: 'owner@caremart.pk' } },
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
    user: { uid: 'owner_search_1', email: 'owner@caremart.pk', displayName: 'Owner' },
    shopId: 'owner_search_1',
    sessionRole: 'owner',
    permissions: null,
  }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: vi.fn(),
    dismissToast: vi.fn(),
  }),
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    products: mockState.products,
    categories: mockState.categories,
    brands: mockState.brands,
    suppliers: mockState.suppliers,
    purchases: mockState.purchases,
    purchaseItems: mockState.purchaseItems,
    inventoryBatches: mockState.inventoryBatches,
    productTemplates: [],
    sales: [],
    saleItems: [],
    stockMovements: [],
    stockAdjustments: [],
    hotWindowCutoffIso: '2026-01-01',
    ensureDateRangeLoaded: vi.fn(async () => undefined),
    loadOlderPurchases: vi.fn(async () => undefined),
    hasOlderPurchases: false,
    loadingOlderPurchases: false,
    syncHistoricalPurchaseRecord: vi.fn(async () => undefined),
    hasOlderStockMovements: false,
    loadingOlderStockMovements: false,
    loadOlderStockMovements: vi.fn(async () => undefined),
    settings: {
      shopName: 'CareMart',
      ownerName: 'Owner',
      expiryAlertDays: 30,
    },
  }),
}));

vi.mock('../services/purchasesService', () => ({
  createPurchase: vi.fn(async () => 'po_new'),
  cancelPurchase: vi.fn(async () => undefined),
  settlePurchaseBalance: vi.fn(async () => undefined),
}));

vi.mock('../services/supplierService', () => ({
  createSupplier: vi.fn(async () => 'sup_new'),
  updateSupplier: vi.fn(async () => undefined),
}));

vi.mock('../services/productService', () => ({
  createProduct: vi.fn(async () => 'prod_new'),
  updateProduct: vi.fn(async () => undefined),
  deleteProduct: vi.fn(async () => undefined),
}));

vi.mock('../services/stockAdjustmentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/stockAdjustmentService')>();
  return {
    ...actual,
    createStockAdjustment: vi.fn(async () => undefined),
    fetchHistoricalInventoryBatches: vi.fn(async () => []),
  };
});

vi.mock('../components/ProductRelatedSuggestions', () => ({
  ProductRelatedSuggestions: () => null,
}));

function seedFixtures(): void {
  const todayIso = getKarachiDateIso();

  mockState.categories = [
    { id: 'cat_baby', ownerUid: 'owner_search_1', name: 'Baby Care', description: '' },
    { id: 'cat_bev', ownerUid: 'owner_search_1', name: 'Beverages', description: '' },
  ];

  mockState.brands = [
    { id: 'br_molfix', ownerUid: 'owner_search_1', name: 'Molfix', categoryIds: ['cat_baby'], isActive: true },
    { id: 'br_pepsi', ownerUid: 'owner_search_1', name: 'Pepsi', categoryIds: ['cat_bev'], isActive: true },
  ];

  mockState.suppliers = [
    {
      id: 'sup_metro',
      ownerUid: 'owner_search_1',
      name: 'Metro Distributors',
      phone: '03001112233',
      address: 'Lahore',
      totalPurchased: 15000,
      totalPaid: 15000,
      outstandingBalance: 0,
      notes: '',
    },
    {
      id: 'sup_fatah',
      ownerUid: 'owner_search_1',
      name: 'Al-Fatah Beverage Agency',
      phone: '03219998877',
      address: 'Karachi',
      totalPurchased: 8000,
      totalPaid: 5000,
      outstandingBalance: 3000,
      notes: '',
    },
  ];

  mockState.products = [
    {
      id: 'prod_molfix',
      ownerUid: 'owner_search_1',
      name: 'Molfix Diaper Medium 50s',
      categoryId: 'cat_baby',
      categoryName: 'Baby Care',
      brandId: 'br_molfix',
      brandName: 'Molfix',
      purchasePrice: 950,
      salePrice: 1200,
      wholesalePrice: 1120,
      currentStock: 0,
      minStockLevel: 5,
      maxStockLevel: 50,
      unit: 'Pack',
      baseUnit: 'Pack',
      supplierId: 'sup_metro',
      supplierName: 'Metro Distributors',
      expiryDate: '',
      profitMarginPct: 20.83,
      originType: 'imported',
      storageLocation: 'Aisle A1',
      isActive: true,
    },
    {
      id: 'prod_pepsi',
      ownerUid: 'owner_search_1',
      name: 'Pepsi Cola 1.5L PET',
      categoryId: 'cat_bev',
      categoryName: 'Beverages',
      brandId: 'br_pepsi',
      brandName: 'Pepsi',
      purchasePrice: 150,
      salePrice: 180,
      wholesalePrice: 170,
      currentStock: 24,
      minStockLevel: 6,
      maxStockLevel: 120,
      unit: 'Bottle',
      baseUnit: 'Bottle',
      supplierId: 'sup_fatah',
      supplierName: 'Al-Fatah Beverage Agency',
      expiryDate: '',
      profitMarginPct: 16.67,
      originType: 'local',
      bottleSize: '1.5L',
      storageLocation: 'Chiller C2',
      isActive: true,
    },
  ];

  mockState.purchases = [
    {
      id: 'po_1',
      ownerUid: 'owner_search_1',
      purchaseNumber: 'PO-1042',
      purchaseDate: todayIso,
      supplierId: 'sup_metro',
      supplierName: 'Metro Distributors',
      paymentMethod: 'Cash',
      totalAmount: 9500,
      amountPaid: 9500,
      balanceDue: 0,
      totalQuantity: 10,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
    {
      id: 'po_2',
      ownerUid: 'owner_search_1',
      purchaseNumber: 'PO-2088',
      purchaseDate: todayIso,
      supplierId: 'sup_fatah',
      supplierName: 'Al-Fatah Beverage Agency',
      paymentMethod: 'Online',
      totalAmount: 8000,
      amountPaid: 5000,
      balanceDue: 3000,
      totalQuantity: 24,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
  ];

  mockState.purchaseItems = [
    {
      id: 'pi_1',
      ownerUid: 'owner_search_1',
      purchaseId: 'po_1',
      supplierId: 'sup_metro',
      productId: 'prod_molfix',
      productName: 'Molfix Diaper Medium 50s',
      quantity: 10,
      purchasePricePerUnit: 950,
      lineTotal: 9500,
      purchaseDate: todayIso,
      status: 'completed',
    },
    {
      id: 'pi_2',
      ownerUid: 'owner_search_1',
      purchaseId: 'po_2',
      supplierId: 'sup_fatah',
      productId: 'prod_pepsi',
      productName: 'Pepsi Cola 1.5L PET',
      quantity: 24,
      purchasePricePerUnit: 150,
      lineTotal: 3600,
      purchaseDate: todayIso,
      status: 'completed',
    },
  ];

  mockState.inventoryBatches = [
    {
      id: 'batch_1',
      ownerUid: 'owner_search_1',
      productId: 'prod_molfix',
      productName: 'Molfix Diaper Medium 50s',
      purchaseId: 'po_1',
      purchaseNumber: 'PO-1042',
      purchaseDate: todayIso,
      supplierId: 'sup_metro',
      supplierName: 'Metro Distributors',
      initialBaseQty: 10,
      remainingBaseQty: 0,
      unitCostInBase: 950,
      expiryDate: '',
      status: 'exhausted',
    },
    {
      id: 'batch_2',
      ownerUid: 'owner_search_1',
      productId: 'prod_pepsi',
      productName: 'Pepsi Cola 1.5L PET',
      purchaseId: 'po_2',
      purchaseNumber: 'PO-2088',
      purchaseDate: todayIso,
      supplierId: 'sup_fatah',
      supplierName: 'Al-Fatah Beverage Agency',
      initialBaseQty: 24,
      remainingBaseQty: 24,
      unitCostInBase: 150,
      expiryDate: '',
      status: 'active',
    },
  ];
}

describe('Application Search Audit UI Tests (Purchases, Products, Inventory, SearchableSelect)', () => {
  beforeEach(() => {
    window.localStorage.clear();
    seedFixtures();
    Element.prototype.scrollIntoView = vi.fn();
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
  });

  afterEach(() => {
    cleanup();
  });

  it('PurchasesPage: searches Purchase History by PO #, supplier, and product name, and Quick Add Product by name/brand/category/keywords', async () => {
    const { rerender } = render(<PurchasesPage />);

    fireEvent.click(screen.getByRole('button', { name: /Purchase History/i }));

    const historySearch = screen.getByPlaceholderText(
      /Search PO #, supplier, product/i
    ) as HTMLInputElement;

    // 1. Search by PO # (partial/case-insensitive)
    fireEvent.change(historySearch, { target: { value: '1042' } });
    expect(historySearch.value).toBe('1042');
    await waitFor(() => {
      expect(screen.getAllByText('PO-1042').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-2088')).toBeNull();
    });

    // 2. Search by supplier name (mid-word)
    fireEvent.change(historySearch, { target: { value: 'fatah' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-2088').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-1042')).toBeNull();
    });

    // 3. Search by purchased product name
    fireEvent.change(historySearch, { target: { value: 'olfix' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-1042').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-2088')).toBeNull();
    });

    // 4. Clear search restores full history; updated supplier name becomes immediately searchable
    fireEvent.change(historySearch, { target: { value: '' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-1042').length).toBeGreaterThan(0);
      expect(screen.getAllByText('PO-2088').length).toBeGreaterThan(0);
    });

    mockState.suppliers = [
      { ...mockState.suppliers[0], name: 'Prime Care Wholesale' },
      mockState.suppliers[1],
    ];
    rerender(<PurchasesPage />);
    fireEvent.change(historySearch, { target: { value: 'prime care' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-1042').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-2088')).toBeNull();
    });
    fireEvent.change(historySearch, { target: { value: '' } });

    // 5. Quick Add Product search by brand/category/keywords & keyboard selection
    const quickAddInput = screen.getByLabelText('Quick add purchase product') as HTMLInputElement;
    fireEvent.focus(quickAddInput);
    fireEvent.change(quickAddInput, { target: { value: 'beverages pepsi' } });

    await waitFor(() => {
      const listbox = screen.getByRole('listbox');
      expect(within(listbox).getByText(/1\.5L PET/i)).toBeTruthy();
      expect(within(listbox).queryByText(/Molfix/i)).toBeNull();
    });

    // Select via keyboard Enter and verify purchase row is added
    fireEvent.keyDown(quickAddInput, { key: 'Enter' });
    await waitFor(() => {
      expect(screen.getByText(/Purchased Items \(1\)/i)).toBeTruthy();
    });

    // Search inside expanded purchase row product selector by supplier keyword
    const rowProductInput = screen.getByLabelText('Select purchased product') as HTMLInputElement;
    fireEvent.focus(rowProductInput);
    fireEvent.change(rowProductInput, { target: { value: 'metro' } });
    await waitFor(() => {
      const listbox = screen.getByRole('listbox');
      expect(within(listbox).getByText('Molfix Diaper Medium 50s')).toBeTruthy();
      expect(within(listbox).queryByText(/Pepsi/i)).toBeNull();
    });

    // Newly added product updates Quick Add & row search results cleanly
    mockState.products = [
      ...mockState.products,
      {
        ...mockState.products[0],
        id: 'prod_nestle',
        name: 'Nestle Lactogen 400g',
        brandName: 'Nestle',
        supplierName: 'Nestle Direct',
      },
    ];
    rerender(<PurchasesPage />);
    fireEvent.change(rowProductInput, { target: { value: 'lactogen' } });
    await waitFor(() => {
      const listbox = screen.getByRole('listbox');
      expect(listbox.textContent).toContain('Nestle Lactogen 400g');
    });
  });

  it('ProductsPage: preserves main search + SearchableSelect Category/Brand/Supplier filter clearing & re-searching', async () => {
    render(<ProductsPage />);

    const mainSearch = screen.getByPlaceholderText(
      /Search products, brand, supplier, size/i
    ) as HTMLInputElement;

    // Partial mid-word size search
    fireEvent.change(mainSearch, { target: { value: '1.5l' } });
    await waitFor(() => {
      expect(screen.getAllByText('Pepsi Cola 1.5L PET').length).toBeGreaterThan(0);
      expect(screen.queryByText('Molfix Diaper Medium 50s')).toBeNull();
    });

    fireEvent.change(mainSearch, { target: { value: '' } });
    await waitFor(() => {
      expect(screen.getAllByText('Molfix Diaper Medium 50s').length).toBeGreaterThan(0);
    });

    // Category SearchableSelect filter: type -> clear -> type another query (verifies WeakMap stability with emptyOptionLabel)
    const catInput = screen.getByLabelText('Filter by category') as HTMLInputElement;
    fireEvent.focus(catInput);
    fireEvent.change(catInput, { target: { value: 'baby' } });
    await waitFor(() => {
      const listbox = screen.getByRole('listbox');
      expect(within(listbox).getByRole('button', { name: /Baby Care/i })).toBeTruthy();
    });
    fireEvent.change(catInput, { target: { value: '' } });
    fireEvent.change(catInput, { target: { value: 'bever' } });
    await waitFor(() => {
      const listbox = screen.getByRole('listbox');
      expect(within(listbox).getByRole('button', { name: /Beverages/i })).toBeTruthy();
    });
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('button', { name: /Beverages/i }));
    expect(screen.queryByText('Molfix Diaper Medium 50s')).toBeNull();
    expect(screen.getAllByText('Pepsi Cola 1.5L PET').length).toBeGreaterThan(0);

    // Clear category via SearchableSelect clear button
    fireEvent.click(screen.getAllByRole('button', { name: 'Clear search' })[0]);
    expect(screen.getAllByText('Molfix Diaper Medium 50s').length).toBeGreaterThan(0);

    // Brand & Supplier filters
    const brandInput = screen.getByLabelText('Filter by brand') as HTMLInputElement;
    fireEvent.focus(brandInput);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('button', { name: /Molfix/i }));
    expect(screen.getAllByText('Molfix Diaper Medium 50s').length).toBeGreaterThan(0);
    expect(screen.queryByText('Pepsi Cola 1.5L PET')).toBeNull();
  });

  it('InventoryPage: searches Current Stock, Alerts, and FIFO Batches cleanly and updates when data changes', async () => {
    const { rerender } = render(<InventoryPage />);

    const invSearch = screen.getByPlaceholderText(/Search inventory or location/i) as HTMLInputElement;

    // 1. Current Stock tab: search by storage location
    fireEvent.change(invSearch, { target: { value: 'chiller' } });
    await waitFor(() => {
      expect(screen.getAllByText('Pepsi Cola 1.5L PET').length).toBeGreaterThan(0);
      expect(screen.queryByText('Molfix Diaper Medium 50s')).toBeNull();
    });

    // 2. Alerts tab inherits deferred filteredProducts
    fireEvent.click(screen.getByRole('button', { name: /Alerts/i }));
    expect(screen.queryByText('Molfix Diaper Medium 50s')).toBeNull();

    fireEvent.change(invSearch, { target: { value: 'molfix' } });
    await waitFor(() => {
      expect(screen.getAllByText('Molfix Diaper Medium 50s').length).toBeGreaterThan(0);
    });

    // 3. FIFO Batches tab: search by PO #, supplier, status, or product
    fireEvent.click(screen.getByRole('button', { name: /FIFO Batches/i }));
    const batchSearch = screen.getByPlaceholderText(
      /Search batch, product, PO # or supplier/i
    ) as HTMLInputElement;
    fireEvent.change(batchSearch, { target: { value: '2088' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-2088').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-1042')).toBeNull();
    });

    fireEvent.change(batchSearch, { target: { value: 'exhausted' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-1042').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-2088')).toBeNull();
    });

    // Updating batches updates search index without stale results
    mockState.inventoryBatches = [
      ...mockState.inventoryBatches,
      {
        id: 'batch_3',
        ownerUid: 'owner_search_1',
        productId: 'prod_molfix',
        productName: 'Molfix Diaper Medium 50s',
        purchaseId: 'po_3',
        purchaseNumber: 'PO-9999',
        purchaseDate: getKarachiDateIso(),
        supplierId: 'sup_metro',
        supplierName: 'Metro Distributors',
        initialBaseQty: 5,
        remainingBaseQty: 5,
        unitCostInBase: 950,
        expiryDate: '',
        status: 'active',
      },
    ];
    rerender(<InventoryPage />);
    fireEvent.change(batchSearch, { target: { value: '9999' } });
    await waitFor(() => {
      expect(screen.getAllByText('PO-9999').length).toBeGreaterThan(0);
      expect(screen.queryByText('PO-1042')).toBeNull();
    });
  });

  it('SearchableSelect: supports keyboard navigation, pagination (Load More), clear reset, and updated options', async () => {
    const manyOptions: SearchableSelectOption[] = Array.from({ length: 28 }, (_, i) => ({
      value: `opt_${i + 1}`,
      label: `Product Option ${String(i + 1).padStart(2, '0')}`,
      subtitle: i === 25 ? 'Special Tea Category' : 'General',
    }));

    const onChange = vi.fn();
    const { rerender } = render(
      <SearchableSelect
        ariaLabel="Test selector"
        emptyOptionLabel="All Items"
        options={manyOptions}
        value=""
        onChange={onChange}
        pageSize={10}
      />
    );

    const input = screen.getByLabelText('Test selector') as HTMLInputElement;
    fireEvent.focus(input);

    // Bounded initial pagination (10 of 29 including empty reset)
    expect(screen.getByText(/Showing 10 of 29 records/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Load 10 More Results/i }));
    expect(screen.getByText(/Showing 20 of 29 records/i)).toBeTruthy();

    // Filter with debounce -> matches Product Option 26 via subtitle
    fireEvent.change(input, { target: { value: 'special tea' } });
    await waitFor(() => {
      expect(screen.getByText(/Showing 1 of 1 matches/i)).toBeTruthy();
      expect(screen.getByText(/Product Option 26/i)).toBeTruthy();
    });

    // Clear query and verify full list returns
    fireEvent.click(screen.getByRole('button', { name: 'Clear search' }));
    await waitFor(() => {
      expect(screen.getByText(/Showing 10 of 29 records/i)).toBeTruthy();
    });

    // Keyboard navigation & Enter selection
    fireEvent.keyDown(input, { key: 'ArrowDown' });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(onChange).toHaveBeenCalledTimes(1);

    // Updating options prop invalidates previous cached results cleanly
    rerender(
      <SearchableSelect
        ariaLabel="Test selector"
        emptyOptionLabel="All Items"
        options={[...manyOptions, { value: 'opt_new', label: 'Zebra Brand New' }]}
        value=""
        onChange={onChange}
        pageSize={10}
      />
    );
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: 'zebra' } });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 80));
    });
    expect(screen.getByText(/Brand New/i)).toBeTruthy();
  });
});
