import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ProductsPage } from '../pages/ProductsPage';
import type { Brand, Category, Product, ProductTemplate, Supplier } from '../types/shop';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
  categories: [] as Category[],
  brands: [] as Brand[],
  suppliers: [] as Supplier[],
  templates: [] as ProductTemplate[],
  relatedSuggestionsRenders: 0,
  createProduct: vi.fn(async () => 'prod_created'),
  updateProduct: vi.fn(async () => undefined),
  createProductTemplate: vi.fn(async () => 'tpl_created'),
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

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    products: mockState.products,
    categories: mockState.categories,
    brands: mockState.brands,
    suppliers: mockState.suppliers,
    productTemplates: mockState.templates,
    saleItems: [],
    purchaseItems: [],
    settings: {
      shopName: 'CareMart',
      ownerName: 'Owner',
      expiryAlertDays: 30,
    },
  }),
}));

vi.mock('./ProductRelatedSuggestions', () => ({
  ProductRelatedSuggestions: ({ productId }: { productId: string }) => {
    mockState.relatedSuggestionsRenders += 1;
    return <div data-testid={`related-${productId}`} />;
  },
}));

vi.mock('../services/productService', () => ({
  createProduct: (...args: unknown[]) => mockState.createProduct(...(args as [])),
  updateProduct: (...args: unknown[]) => mockState.updateProduct(...(args as [])),
  deleteProduct: vi.fn(),
}));

vi.mock('../services/categoryBrandService', () => ({
  createBrand: vi.fn(async () => 'br_new'),
  createCategory: vi.fn(async () => 'cat_new'),
}));

vi.mock('../services/supplierService', () => ({
  createSupplier: vi.fn(async () => 'sup_new'),
}));

vi.mock('../services/catalogTemplateService', () => ({
  createProductTemplate: (...args: unknown[]) =>
    mockState.createProductTemplate(...(args as [])),
}));

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
  };
});

function makeProduct(overrides: Partial<Product>): Product {
  return {
    id: 'p_1',
    ownerUid: 'owner_1',
    name: 'Molfix Diaper Medium 50s',
    categoryId: 'cat_baby',
    categoryName: 'Baby Care',
    brandId: 'br_molfix',
    brandName: 'Molfix',
    purchasePrice: 950,
    salePrice: 1150,
    wholesalePrice: 1100,
    currentStock: 12,
    minStockLevel: 4,
    maxStockLevel: 50,
    unit: 'Pack',
    baseUnit: 'Pack',
    supplierId: 'sup_1',
    supplierName: 'Metro Wholesale',
    expiryDate: '',
    profitMarginPct: 17.4,
    originType: 'imported',
    isActive: true,
    ...overrides,
  };
}

describe('ProductsPage deferred search + extracted ProductFormModal isolation and flows', () => {
  beforeEach(() => {
    Object.defineProperty(Element.prototype, 'scrollIntoView', {
      writable: true,
      value: vi.fn(),
    });
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });
    mockState.relatedSuggestionsRenders = 0;
    mockState.createProduct.mockClear();
    mockState.updateProduct.mockClear();
    mockState.createProductTemplate.mockClear();

    mockState.categories = [
      { id: 'cat_baby', ownerUid: 'owner_1', name: 'Baby Care', description: '' },
      { id: 'cat_bev', ownerUid: 'owner_1', name: 'Beverages', description: '' },
    ];
    mockState.brands = [
      { id: 'br_molfix', ownerUid: 'owner_1', name: 'Molfix', categoryIds: ['cat_baby'], isActive: true },
      { id: 'br_pepsi', ownerUid: 'owner_1', name: 'Pepsi', categoryIds: ['cat_bev'], isActive: true },
    ];
    mockState.suppliers = [
      {
        id: 'sup_1',
        ownerUid: 'owner_1',
        name: 'Metro Wholesale',
        phone: '03001112233',
        address: '',
        totalPurchased: 0,
        totalPaid: 0,
        outstandingBalance: 0,
        notes: '',
      },
      {
        id: 'sup_2',
        ownerUid: 'owner_1',
        name: 'Beverage Distributors',
        phone: '03009998877',
        address: '',
        totalPurchased: 0,
        totalPaid: 0,
        outstandingBalance: 0,
        notes: '',
      },
    ];
    mockState.templates = [
      {
        id: 'tpl_pepsi_15',
        ownerUid: 'owner_1',
        name: 'Pepsi 1.5L PET',
        variant: '1.5L',
        categoryId: 'cat_bev',
        categoryName: 'Beverages',
        brandId: 'br_pepsi',
        brandName: 'Pepsi',
        baseUnit: 'Bottle',
        defaultPurchaseUnit: 'Carton',
        defaultSaleUnit: 'Bottle',
        packagingUnits: [
          {
            unitName: 'Carton',
            containsQty: 6,
            parentUnitName: 'Bottle',
            conversionQty: 6,
            allowPurchase: true,
            allowSale: true,
            isDefaultPurchase: true,
            isDefaultSale: false,
          },
        ],
        hasUnconfirmedPackaging: false,
        suggestedPurchasePrice: 155.5,
        suggestedSalePrice: 180.2,
        suggestedWholesalePrice: 175.1,
        originType: 'local',
        bottleSize: '1.5L',
        isActive: true,
      },
      {
        id: 'tpl_molfix_50',
        ownerUid: 'owner_1',
        name: 'Molfix Pants 50s',
        variant: '50s',
        categoryId: 'cat_baby',
        categoryName: 'Baby Care',
        brandId: 'br_molfix',
        brandName: 'Molfix',
        baseUnit: 'Pack',
        defaultPurchaseUnit: 'Pack',
        defaultSaleUnit: 'Pack',
        packagingUnits: [],
        hasUnconfirmedPackaging: false,
        originType: 'imported',
        isActive: true,
      },
    ];
    mockState.products = [
      makeProduct({
        id: 'p_1',
        name: 'Molfix Diaper Medium 50s',
        categoryId: 'cat_baby',
        categoryName: 'Baby Care',
        brandId: 'br_molfix',
        brandName: 'Molfix',
        supplierId: 'sup_1',
        supplierName: 'Metro Wholesale',
        originType: 'imported',
        isActive: true,
      }),
      makeProduct({
        id: 'p_2',
        name: 'Pepsi 500ml Chilled',
        categoryId: 'cat_bev',
        categoryName: 'Beverages',
        brandId: 'br_pepsi',
        brandName: 'Pepsi',
        supplierId: 'sup_2',
        supplierName: 'Beverage Distributors',
        originType: 'local',
        isActive: false,
      }),
    ];
  });

  afterEach(() => {
    cleanup();
  });

  it('keeps search typing immediate while preserving all catalog filters (category, brand, supplier, origin, active/inactive)', async () => {
    render(<ProductsPage />);

    const searchInput = screen.getByPlaceholderText(
      /search products, brand, supplier, size/i
    ) as HTMLInputElement;
    fireEvent.change(searchInput, { target: { value: 'Pepsi' } });
    // Input updates synchronously immediately
    expect(searchInput.value).toBe('Pepsi');

    await waitFor(() => {
      expect(screen.queryByText('Molfix Diaper Medium 50s')).toBeNull();
      expect(screen.getAllByText('Pepsi 500ml Chilled').length).toBeGreaterThan(0);
    });

    fireEvent.change(searchInput, { target: { value: '' } });
    await waitFor(() => {
      expect(screen.getAllByText('Molfix Diaper Medium 50s').length).toBeGreaterThan(0);
    });

    // Origin filter + Status filter
    fireEvent.change(screen.getByLabelText('Filter by origin'), {
      target: { value: 'imported' },
    });
    expect(screen.queryByText('Pepsi 500ml Chilled')).toBeNull();
    expect(screen.getAllByText('Molfix Diaper Medium 50s').length).toBeGreaterThan(0);

    fireEvent.change(screen.getByLabelText('Filter by origin'), { target: { value: '' } });
    fireEvent.change(screen.getByLabelText('Filter by product status'), {
      target: { value: 'inactive' },
    });
    expect(screen.queryByText('Molfix Diaper Medium 50s')).toBeNull();
    expect(screen.getAllByText('Pepsi 500ml Chilled').length).toBeGreaterThan(0);
  });

  it('does not re-render ProductsPage catalog rows while typing inside ProductFormModal and prevents duplicate-click submits', async () => {
    render(<ProductsPage />);

    // Expand the first product row so ProductRelatedSuggestions mounts inside ProductsPage list
    const rowBtn = screen.getAllByRole('button', { name: /Molfix Diaper Medium 50s/i })[0];
    fireEvent.click(rowBtn);
    await waitFor(() => {
      expect(screen.getAllByTestId('related-p_1').length).toBeGreaterThan(0);
    });

    // Open Add Product modal
    fireEvent.click(screen.getByRole('button', { name: /add product/i }));
    const rendersAtOpen = mockState.relatedSuggestionsRenders;

    // Filter template suggestions via deferred search -> default category is Baby Care, so click Search Across All Categories & Brands
    const tplInput = screen.getByPlaceholderText(
      /search suggestions by product, size, variant/i
    ) as HTMLInputElement;
    fireEvent.change(tplInput, { target: { value: 'Pepsi 1.5L' } });
    expect(tplInput.value).toBe('Pepsi 1.5L');

    await waitFor(() => {
      expect(
        screen.getByRole('button', { name: /search across all categories/i })
      ).toBeTruthy();
    });
    fireEvent.click(
      screen.getByRole('button', { name: /search across all categories/i })
    );

    await waitFor(() => {
      expect(screen.getByText('Pepsi 1.5L PET')).toBeTruthy();
      expect(screen.queryByText('Molfix Pants 50s')).toBeNull();
    });

    fireEvent.click(screen.getByText('Pepsi 1.5L PET').closest('button')!);

    // Type in Product Name input inside modal -> must NOT cause extra renders of ProductsPage rows
    const nameInput = screen.getByPlaceholderText(
      /auto-filled from suggestion above/i
    ) as HTMLInputElement;
    for (let i = 0; i < 6; i += 1) {
      fireEvent.change(nameInput, { target: { value: `Pepsi 1.5L VIP ${i}` } });
    }
    expect(mockState.relatedSuggestionsRenders).toBe(rendersAtOpen);

    // Verify whole-rupee round-up applied from template suggestion (180.2 -> 181) while purchase kept (155.5)
    // and duplicate-click protection blocks concurrent submit while createProduct is pending
    let resolveCreate!: (id: string) => void;
    mockState.createProduct.mockImplementationOnce(
      () =>
        new Promise<string>((res) => {
          resolveCreate = res;
        })
    );

    const form = nameInput.closest('form')!;
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(mockState.createProduct).toHaveBeenCalledTimes(1);
    expect(mockState.createProduct).toHaveBeenCalledWith(
      'owner_1',
      expect.objectContaining({
        name: 'Pepsi 1.5L VIP 5',
        purchasePrice: 155.5,
        salePrice: 181,
        wholesalePrice: 176,
      })
    );

    resolveCreate('prod_pepsi_15');
    await waitFor(() => {
      expect(screen.queryByRole('heading', { name: /add new product/i })).toBeNull();
    });
  });

  it('edits an existing product cleanly through ProductFormModal', async () => {
    render(<ProductsPage />);
    const editBtns = screen.getAllByTitle('Edit product');
    fireEvent.click(editBtns[0]);

    expect(screen.getByRole('heading', { name: /edit product & packaging/i })).toBeTruthy();
    const nameInput = screen.getByPlaceholderText(
      /auto-filled from suggestion above/i
    ) as HTMLInputElement;
    expect(nameInput.value).toBe('Molfix Diaper Medium 50s');

    fireEvent.change(nameInput, { target: { value: 'Molfix Diaper Medium 52s' } });
    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));

    await waitFor(() => {
      expect(mockState.updateProduct).toHaveBeenCalledTimes(1);
    });
    expect(mockState.updateProduct).toHaveBeenCalledWith(
      'owner_1',
      'p_1',
      expect.objectContaining({
        name: 'Molfix Diaper Medium 52s',
      })
    );
  });

  it('blocks duplicate product creation on normalized identity and switches safely to Edit Existing Product without altering stock', async () => {
    mockState.products = [
      makeProduct({
        id: 'p_dup',
        name: 'Molfix Diaper',
        categoryId: 'cat_baby',
        categoryName: 'Baby Care',
        brandId: 'br_molfix',
        brandName: 'Molfix',
        bottleSize: 'NB',
        currentStock: 25,
        purchasePrice: 900,
        salePrice: 1100,
      }),
    ];

    render(<ProductsPage />);
    fireEvent.click(screen.getByRole('button', { name: /add product/i }));

    // Select Molfix brand
    fireEvent.focus(screen.getByLabelText('Select brand'));
    const brandListbox1 = await screen.findByRole('listbox');
    fireEvent.click(within(brandListbox1).getByText('Molfix').closest('button')!);

    // Enter normalized-identical name + variant/size ('NB' with different whitespace/case)
    const nameInput = screen.getByPlaceholderText(
      /auto-filled from suggestion above/i
    ) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '  molfix   diaper  ' } });

    fireEvent.click(
      screen.getByRole('button', { name: /Beverage, Chiller & Returnable Packaging/i })
    );
    const sizeInput = screen.getByPlaceholderText(/e\.g\., 250ml, 500ml, 1\.5L/i);
    fireEvent.change(sizeInput, { target: { value: ' nb ' } });

    // Warning names existing product and submit is blocked by default
    await waitFor(() => {
      expect(screen.getByText(/Existing product found/i)).toBeTruthy();
    });
    expect(screen.getByRole('button', { name: /Edit Existing Product/i })).toBeTruthy();

    fireEvent.submit(nameInput.closest('form')!);
    await waitFor(() => {
      expect(screen.getByText(/already exists for this brand, category, and variant\/size/i)).toBeTruthy();
    });
    expect(mockState.createProduct).not.toHaveBeenCalled();

    // Switch safely to Edit Existing Product -> Opening Stock hidden, updateProduct omits currentStock
    fireEvent.click(screen.getByRole('button', { name: /Edit Existing Product/i }));
    await waitFor(() => {
      expect(screen.getByRole('heading', { name: /edit product & packaging/i })).toBeTruthy();
    });
    expect(screen.queryByText('Opening Stock')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /save changes/i }));
    await waitFor(() => {
      expect(mockState.updateProduct).toHaveBeenCalledTimes(1);
    });
    expect(mockState.updateProduct).toHaveBeenCalledWith(
      'owner_1',
      'p_dup',
      expect.objectContaining({
        name: 'Molfix Diaper',
        bottleSize: 'NB',
      })
    );
    const updatePayload = (mockState.updateProduct.mock.calls[0] as unknown[])[2] as Record<
      string,
      unknown
    >;
    expect('currentStock' in updatePayload).toBe(false);
    expect(mockState.createProduct).not.toHaveBeenCalled();
  });

  it('allows distinct product variants (NB vs S) and permits explicit duplicate override when confirmed', async () => {
    mockState.products = [
      makeProduct({
        id: 'p_nb',
        name: 'Molfix Diaper',
        categoryId: 'cat_baby',
        categoryName: 'Baby Care',
        brandId: 'br_molfix',
        brandName: 'Molfix',
        bottleSize: 'NB',
      }),
    ];

    render(<ProductsPage />);
    fireEvent.click(screen.getByRole('button', { name: /add product/i }));

    fireEvent.focus(screen.getByLabelText('Select brand'));
    const brandListbox2 = await screen.findByRole('listbox');
    fireEvent.click(within(brandListbox2).getByText('Molfix').closest('button')!);

    const nameInput = screen.getByPlaceholderText(
      /auto-filled from suggestion above/i
    ) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: 'Molfix Diaper' } });

    fireEvent.click(
      screen.getByRole('button', { name: /Beverage, Chiller & Returnable Packaging/i })
    );
    const sizeInput = screen.getByPlaceholderText(/e\.g\., 250ml, 500ml, 1\.5L/i);

    // Distinct variant 'S' must NOT trigger duplicate block
    fireEvent.change(sizeInput, { target: { value: 'S' } });
    expect(screen.queryByText(/Existing product found/i)).toBeNull();

    fireEvent.submit(nameInput.closest('form')!);
    await waitFor(() => {
      expect(mockState.createProduct).toHaveBeenCalledTimes(1);
    });
    expect(mockState.createProduct).toHaveBeenCalledWith(
      'owner_1',
      expect.objectContaining({
        name: 'Molfix Diaper',
        bottleSize: 'S',
      })
    );

    // Re-open and test explicit duplicate override checkbox for exact match 'NB'
    mockState.createProduct.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /add product/i }));
    fireEvent.focus(screen.getByLabelText('Select brand'));
    const brandListbox3 = await screen.findByRole('listbox');
    fireEvent.click(within(brandListbox3).getByText('Molfix').closest('button')!);
    const nameInput2 = screen.getByPlaceholderText(
      /auto-filled from suggestion above/i
    ) as HTMLInputElement;
    fireEvent.change(nameInput2, { target: { value: 'Molfix Diaper' } });
    fireEvent.click(
      screen.getByRole('button', { name: /Beverage, Chiller & Returnable Packaging/i })
    );
    fireEvent.change(
      screen.getByPlaceholderText(/e\.g\., 250ml, 500ml, 1\.5L/i),
      { target: { value: 'NB' } }
    );

    const overrideCheckbox = screen.getByLabelText(
      /Confirm create as separate product/i
    ) as HTMLInputElement;
    fireEvent.click(overrideCheckbox);
    expect(overrideCheckbox.checked).toBe(true);

    fireEvent.submit(nameInput2.closest('form')!);
    await waitFor(() => {
      expect(mockState.createProduct).toHaveBeenCalledTimes(1);
    });
  });
});
