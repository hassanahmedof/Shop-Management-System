import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BrandManagerSection } from '../components/BrandManagerSection';
import { SupplierEditModal } from '../components/SupplierEditModal';
import { ExpensesPage } from './ExpensesPage';
import { ProductsPage } from './ProductsPage';
import { PurchasesPage } from './PurchasesPage';
import { SalesPage } from './SalesPage';
import { SettingsPage } from './SettingsPage';
import { WebsiteOrdersPage } from './WebsiteOrdersPage';
import type {
  Brand,
  Category,
  Expense,
  ExpenseCategory,
  Product,
  Purchase,
  PurchaseItem,
  Sale,
  SaleItem,
  Supplier,
  WebsiteOrder,
  WebsiteOrderItem,
} from '../types/shop';
import { getKarachiDateIso } from '../utils/formatters';
import { QUOTA_EXHAUSTED_USER_MESSAGE } from '../utils/userErrorMessage';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockStore = vi.hoisted(() => ({
  categories: [] as Category[],
  brands: [] as Brand[],
  suppliers: [] as Supplier[],
  expenseCategories: [] as ExpenseCategory[],
  products: [] as Product[],
  purchases: [] as Purchase[],
  purchaseItems: [] as PurchaseItem[],
  sales: [] as Sale[],
  saleItems: [] as SaleItem[],
  expenses: [] as Expense[],
  websiteOrders: [] as WebsiteOrder[],
  toastCalls: [] as Array<{ title?: string; message?: string; tone?: string }>,
  cancelPurchase: vi.fn<() => Promise<void>>(async () => undefined),
  createPurchase: vi.fn<() => Promise<string>>(async () => 'po_new'),
  settlePurchaseBalance: vi.fn<() => Promise<void>>(async () => undefined),
  createSupplier: vi.fn(async () => 'sup_new'),
  updateSupplier: vi.fn<() => Promise<void>>(async () => undefined),
  createSale: vi.fn<() => Promise<string>>(async () => 'sale_new'),
  cancelSale: vi.fn<() => Promise<void>>(async () => undefined),
  editSale: vi.fn<() => Promise<void>>(async () => undefined),
  createExpense: vi.fn(async () => 'exp_new'),
  deleteExpense: vi.fn<() => Promise<void>>(async () => undefined),
  createExpenseCategory: vi.fn(async () => 'ec_new'),
  deleteProduct: vi.fn<() => Promise<void>>(async () => undefined),
  createCategory: vi.fn(async () => 'cat_new'),
  deleteCategory: vi.fn<() => Promise<void>>(async () => undefined),
  updateShopSettings: vi.fn<() => Promise<void>>(async () => undefined),
  recordBackupSnapshot: vi.fn<() => Promise<void>>(async () => undefined),
  toggleBrandStatus: vi.fn<() => Promise<void>>(async () => undefined),
  confirmWebsiteOrder: vi.fn(async () => ({ saleId: 'sale_wo', saleNumber: 'SL-900' })),
  updateWebsiteOrderDeliveryStatus: vi.fn<() => Promise<void>>(async () => undefined),
  fetchWebsiteOrderItems: vi.fn(async () => [] as WebsiteOrderItem[]),
}));

vi.mock('recharts', () => ({
  ResponsiveContainer: ({ children }: { children?: ReactNode }) => (
    <div data-testid="recharts-container">{children}</div>
  ),
  BarChart: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Bar: () => null,
  XAxis: () => null,
  YAxis: () => null,
  CartesianGrid: () => null,
  Tooltip: () => null,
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
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

const mockUser = vi.hoisted(() => ({
  uid: 'owner_1',
  email: 'owner@caremart.pk',
  displayName: 'Owner',
}));

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: mockUser,
    shopId: 'owner_1',
    isAdmin: true,
    isOwner: true,
  }),
}));

vi.mock('../contexts/ThemeContext', () => ({
  useTheme: () => ({
    isDark: false,
    toggleTheme: vi.fn(),
  }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: (payload: { title?: string; message?: string; tone?: string }) => {
      mockStore.toastCalls.push(payload);
    },
    dismissToast: vi.fn(),
  }),
}));

vi.mock('../contexts/GoogleSheetsSyncContext', () => ({
  useGoogleSheetsSync: () => null,
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => ({
    settings: {
      shopName: 'CareMart',
      ownerName: 'Owner',
      phone: '0300-0000000',
      address: 'Lahore',
      expiryAlertDays: 30,
      autoBackupEnabled: true,
    },
    categories: mockStore.categories,
    brands: mockStore.brands,
    productTemplates: [],
    suppliers: mockStore.suppliers,
    expenseCategories: mockStore.expenseCategories,
    products: mockStore.products,
    sales: mockStore.sales,
    saleItems: mockStore.saleItems,
    purchases: mockStore.purchases,
    purchaseItems: mockStore.purchaseItems,
    expenses: mockStore.expenses,
    stockMovements: [],
    stockAdjustments: [],
    inventoryBatches: [],
    staffMembers: [],
    adminMembers: [],
    websiteOrders: mockStore.websiteOrders,
    loadingWebsiteOrders: false,
    auditLogs: [],
    backups: [],
  }),
}));

vi.mock('../services/discordNotificationService', () => ({
  fetchDiscordCapabilities: vi.fn(async () => ({ configured: false })),
  getDiscordQueueStats: vi.fn(() => ({ pending: 0, completed: 0, failed: 0 })),
  removeDiscordWebhookVault: vi.fn(),
  retryFailedDiscordNotifications: vi.fn(),
  saveDiscordWebhookVault: vi.fn(),
  sendDiscordTestAlert: vi.fn(),
  subscribeDiscordQueue: vi.fn(() => () => {}),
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

vi.mock('../services/purchasesService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/purchasesService')>();
  return {
    ...actual,
    createPurchase: (...args: unknown[]) => mockStore.createPurchase(...(args as [])),
    cancelPurchase: (...args: unknown[]) => mockStore.cancelPurchase(...(args as [])),
    settlePurchaseBalance: (...args: unknown[]) => mockStore.settlePurchaseBalance(...(args as [])),
  };
});

vi.mock('../services/supplierService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/supplierService')>();
  return {
    ...actual,
    createSupplier: (...args: unknown[]) => mockStore.createSupplier(...(args as [])),
    updateSupplier: (...args: unknown[]) => mockStore.updateSupplier(...(args as [])),
  };
});

vi.mock('../services/salesService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/salesService')>();
  return {
    ...actual,
    createSale: (...args: unknown[]) => mockStore.createSale(...(args as [])),
    cancelSale: (...args: unknown[]) => mockStore.cancelSale(...(args as [])),
    editSale: (...args: unknown[]) => mockStore.editSale(...(args as [])),
  };
});

vi.mock('../services/expensesService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/expensesService')>();
  return {
    ...actual,
    createExpense: (...args: unknown[]) => mockStore.createExpense(...(args as [])),
    deleteExpense: (...args: unknown[]) => mockStore.deleteExpense(...(args as [])),
    createExpenseCategory: (...args: unknown[]) => mockStore.createExpenseCategory(...(args as [])),
  };
});

vi.mock('../services/productService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/productService')>();
  return {
    ...actual,
    deleteProduct: (...args: unknown[]) => mockStore.deleteProduct(...(args as [])),
  };
});

vi.mock('../services/categoryBrandService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/categoryBrandService')>();
  return {
    ...actual,
    createCategory: (...args: unknown[]) => mockStore.createCategory(...(args as [])),
    deleteCategory: (...args: unknown[]) => mockStore.deleteCategory(...(args as [])),
    toggleBrandStatus: (...args: unknown[]) => mockStore.toggleBrandStatus(...(args as [])),
  };
});

vi.mock('../services/shopInitService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/shopInitService')>();
  return {
    ...actual,
    updateShopSettings: (...args: unknown[]) => mockStore.updateShopSettings(...(args as [])),
    recordBackupSnapshot: (...args: unknown[]) => mockStore.recordBackupSnapshot(...(args as [])),
  };
});

vi.mock('../services/websiteOrderService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/websiteOrderService')>();
  return {
    ...actual,
    confirmWebsiteOrder: (...args: unknown[]) => mockStore.confirmWebsiteOrder(...(args as [])),
    updateWebsiteOrderDeliveryStatus: (...args: unknown[]) =>
      mockStore.updateWebsiteOrderDeliveryStatus(...(args as [])),
    fetchWebsiteOrderItems: (...args: unknown[]) =>
      mockStore.fetchWebsiteOrderItems(...(args as [])),
  };
});

function setMatchMedia(isDesktop: boolean) {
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

function seedFixtures() {
  const todayIso = getKarachiDateIso();
  mockStore.categories = [
    { id: 'cat_1', ownerUid: 'owner_1', name: 'Baby Care', description: '' },
  ];
  mockStore.brands = [
    { id: 'br_1', ownerUid: 'owner_1', name: 'LEO', categoryIds: ['cat_1'], isActive: true },
    { id: 'br_2', ownerUid: 'owner_1', name: 'Shan Foods', categoryIds: ['cat_1'], isActive: true },
  ];
  mockStore.suppliers = [
    {
      id: 'sup_1',
      ownerUid: 'owner_1',
      name: 'Metro Distributors',
      phone: '0300-1112233',
      address: 'Lahore',
      email: 'metro@caremart.pk',
      totalPurchased: 2000,
      totalPaid: 1000,
      outstandingBalance: 1000,
      notes: '',
    },
  ];
  mockStore.expenseCategories = [
    { id: 'ec_1', ownerUid: 'owner_1', name: 'Utilities', isDefault: true },
  ];
  mockStore.products = [
    {
      id: 'prod_1',
      ownerUid: 'owner_1',
      name: 'LEO Baby Wipes',
      categoryId: 'cat_1',
      categoryName: 'Baby Care',
      brandId: 'br_1',
      brandName: 'LEO',
      purchasePrice: 100,
      salePrice: 150,
      wholesalePrice: 130,
      currentStock: 20,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      expiryDate: '',
      profitMarginPct: 33.3,
      isActive: true,
    },
    {
      id: 'prod_2',
      ownerUid: 'owner_1',
      name: 'Shan Biryani Masala',
      categoryId: 'cat_1',
      categoryName: 'Baby Care',
      brandId: 'br_2',
      brandName: 'Shan Foods',
      purchasePrice: 80,
      salePrice: 120,
      wholesalePrice: 100,
      currentStock: 30,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Piece',
      baseUnit: 'Piece',
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      expiryDate: '',
      profitMarginPct: 33.3,
      isActive: true,
    },
  ];
  mockStore.purchases = [
    {
      id: 'po_1',
      ownerUid: 'owner_1',
      purchaseNumber: 'PO-0001',
      purchaseDate: todayIso,
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      paymentMethod: 'Cash',
      totalAmount: 1000,
      amountPaid: 400,
      balanceDue: 600,
      totalQuantity: 10,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
    {
      id: 'po_2',
      ownerUid: 'owner_1',
      purchaseNumber: 'PO-0002',
      purchaseDate: todayIso,
      supplierId: 'sup_1',
      supplierName: 'Metro Distributors',
      paymentMethod: 'Cash',
      totalAmount: 1000,
      amountPaid: 600,
      balanceDue: 400,
      totalQuantity: 10,
      itemCount: 1,
      notes: '',
      status: 'completed',
    },
  ];
  mockStore.purchaseItems = [
    {
      id: 'pi_1',
      ownerUid: 'owner_1',
      purchaseId: 'po_1',
      supplierId: 'sup_1',
      purchaseDate: todayIso,
      productId: 'prod_1',
      productName: 'LEO Baby Wipes',
      quantity: 10,
      purchasePricePerUnit: 100,
      lineTotal: 1000,
      expiryDate: '',
      status: 'completed',
    },
  ];
  mockStore.sales = [
    {
      id: 'sale_1',
      ownerUid: 'owner_1',
      saleNumber: 'SL-0001',
      saleDate: todayIso,
      saleDateTime: `${todayIso} 10:00`,
      paymentMethod: 'Cash',
      totalAmount: 300,
      totalCost: 200,
      totalProfit: 100,
      totalQuantity: 2,
      itemCount: 1,
      staffId: '__owner__',
      staffName: 'Owner',
      recordedByRole: 'owner',
      notes: '',
      status: 'completed',
    },
    {
      id: 'sale_2',
      ownerUid: 'owner_1',
      saleNumber: 'SL-0002',
      saleDate: todayIso,
      saleDateTime: `${todayIso} 11:00`,
      paymentMethod: 'Cash',
      totalAmount: 240,
      totalCost: 160,
      totalProfit: 80,
      totalQuantity: 2,
      itemCount: 1,
      staffId: '__owner__',
      staffName: 'Owner',
      recordedByRole: 'owner',
      notes: '',
      status: 'completed',
    },
  ];
  mockStore.saleItems = [
    {
      id: 'si_1',
      ownerUid: 'owner_1',
      saleId: 'sale_1',
      saleDate: todayIso,
      productId: 'prod_1',
      productName: 'LEO Baby Wipes',
      categoryId: 'cat_1',
      categoryName: 'Baby Care',
      brandId: 'br_1',
      brandName: 'LEO',
      quantity: 2,
      unitName: 'Piece',
      unitQuantity: 2,
      conversionFactor: 1,
      baseQuantity: 2,
      salePricePerUnit: 150,
      purchasePriceAtSale: 100,
      lineTotal: 300,
      lineCost: 200,
      lineProfit: 100,
      status: 'completed',
    },
  ];
  mockStore.expenses = [
    {
      id: 'exp_1',
      ownerUid: 'owner_1',
      title: 'Electricity Bill',
      categoryId: 'ec_1',
      categoryName: 'Utilities',
      amount: 1500,
      expenseDate: todayIso,
      paymentMethod: 'Cash',
      notes: '',
    },
    {
      id: 'exp_2',
      ownerUid: 'owner_1',
      title: 'Courier Charges',
      categoryId: 'ec_1',
      categoryName: 'Utilities',
      amount: 450,
      expenseDate: todayIso,
      paymentMethod: 'Cash',
      notes: '',
    },
  ];
  mockStore.websiteOrders = [
    {
      id: 'wo_1',
      ownerUid: 'owner_1',
      shopId: 'owner_1',
      orderNumber: 'WEB-0001',
      customerName: 'Ayesha Khan',
      customerPhone: '03001234567',
      customerAddress: 'Gulberg III, Lahore',
      customerNotes: '',
      paymentMethod: 'Cash on Delivery',
      subtotal: 300,
      deliveryFee: 0,
      totalAmount: 300,
      itemCount: 1,
      totalQuantity: 2,
      status: 'Pending Confirmation',
      items: [],
      createdAt: `${todayIso}T10:00:00.000Z` as unknown as WebsiteOrder['createdAt'],
      updatedAt: `${todayIso}T10:00:00.000Z` as unknown as WebsiteOrder['updatedAt'],
    },
    {
      id: 'wo_2',
      ownerUid: 'owner_1',
      shopId: 'owner_1',
      orderNumber: 'WEB-0002',
      customerName: 'Bilal Ahmed',
      customerPhone: '03219876543',
      customerAddress: 'Model Town, Lahore',
      customerNotes: '',
      paymentMethod: 'Cash on Delivery',
      subtotal: 240,
      deliveryFee: 0,
      totalAmount: 240,
      itemCount: 1,
      totalQuantity: 2,
      status: 'Confirmed',
      items: [],
      createdAt: `${todayIso}T11:00:00.000Z` as unknown as WebsiteOrder['createdAt'],
      updatedAt: `${todayIso}T11:00:00.000Z` as unknown as WebsiteOrder['updatedAt'],
    },
  ];
}

describe('Duplicate-click protection across CareMart pages and modals', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStore.toastCalls = [];
    seedFixtures();
    setMatchMedia(true);
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('PurchasesPage: prevents duplicate Cancel Purchase clicks on desktop & mobile, shows Cancelling..., keeps unrelated POs enabled, and recovers on failure & success', async () => {
    const firstCancel = createDeferred<void>();
    mockStore.cancelPurchase.mockReturnValueOnce(firstCancel.promise);

    render(<PurchasesPage />);

    fireEvent.click(screen.getByRole('button', { name: /Purchase History/i }));

    // Desktop table: two active POs -> two "Cancel purchase" buttons
    const cancelBtns = screen.getAllByTitle('Cancel purchase') as HTMLButtonElement[];
    expect(cancelBtns).toHaveLength(2);

    // Rapid double click on PO-0001 cancel button
    fireEvent.click(cancelBtns[0]);
    fireEvent.click(cancelBtns[0]);
    fireEvent.click(cancelBtns[0]);

    expect(mockStore.cancelPurchase).toHaveBeenCalledTimes(1);

    // Target PO buttons (both mobile & desktop) are disabled and show Cancelling...
    const cancellingTexts = screen.getAllByText('Cancelling...');
    expect(cancellingTexts.length).toBeGreaterThanOrEqual(1);
    const busyDesktopBtn = screen.getByTitle('Cancelling purchase...') as HTMLButtonElement;
    expect(busyDesktopBtn.disabled).toBe(true);

    // Unrelated PO-0002 cancel button remains enabled
    const otherDesktopBtns = screen.getAllByTitle('Cancel purchase') as HTMLButtonElement[];
    expect(otherDesktopBtns[0].disabled).toBe(false);

    // Clicking other button while first is locked doesn't trigger a second cancel until first settles
    // (or let's verify failure unlocks the button so retry works)
    await act(async () => {
      firstCancel.reject(new Error('Network glitch'));
    });

    await waitFor(() => {
      expect(screen.queryByText('Cancelling...')).toBeNull();
    });

    const restoredBtns = screen.getAllByTitle('Cancel purchase') as HTMLButtonElement[];
    expect(restoredBtns[0].disabled).toBe(false);

    // Retry succeeds and sends one call
    const retryCancel = createDeferred<void>();
    mockStore.cancelPurchase.mockReturnValueOnce(retryCancel.promise);
    fireEvent.click(restoredBtns[0]);
    fireEvent.click(restoredBtns[0]);
    expect(mockStore.cancelPurchase).toHaveBeenCalledTimes(2);

    await act(async () => {
      retryCancel.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByText('Cancelling...')).toBeNull();
    });

    // Also test mobile "Cancel PO" button inside expandable row
    const po1MobileTitle = screen.getAllByText('PO-0001')[0];
    fireEvent.click(po1MobileTitle);
    const mobileCancelPoBtn = screen.getByRole('button', { name: /Cancel PO/i }) as HTMLButtonElement;
    const mobileCancelDeferred = createDeferred<void>();
    mockStore.cancelPurchase.mockReturnValueOnce(mobileCancelDeferred.promise);

    fireEvent.click(mobileCancelPoBtn);
    fireEvent.click(mobileCancelPoBtn);
    expect(mockStore.cancelPurchase).toHaveBeenCalledTimes(3);
    expect(mobileCancelPoBtn.disabled).toBe(true);
    expect(screen.getAllByText('Cancelling...').length).toBeGreaterThanOrEqual(1);

    await act(async () => {
      mobileCancelDeferred.resolve();
    });
    await waitFor(() => {
      expect(mobileCancelPoBtn.disabled).toBe(false);
    });
  });

  it('PurchasesPage: prevents duplicate Record Payment and Quick Add Supplier submissions and restores on error', async () => {
    const settleDeferred = createDeferred<void>();
    mockStore.settlePurchaseBalance.mockReturnValueOnce(settleDeferred.promise);

    render(<PurchasesPage />);

    fireEvent.click(screen.getByRole('button', { name: /Supplier-Wise Balances/i }));

    // Open Settle Balance modal for first supplier/PO
    const payDueBtns = screen.getAllByRole('button', { name: /Pay Due/i });
    fireEvent.click(payDueBtns[0]);

    const recordBtn = screen.getByRole('button', { name: /Record Payment/i }) as HTMLButtonElement;
    fireEvent.click(recordBtn);
    fireEvent.click(recordBtn);

    expect(mockStore.settlePurchaseBalance).toHaveBeenCalledTimes(1);
    expect(recordBtn.disabled).toBe(true);
    expect(recordBtn.textContent).toContain('Recording...');

    await act(async () => {
      settleDeferred.reject(new Error('Payment write failed'));
    });

    await waitFor(() => {
      expect(recordBtn.disabled).toBe(false);
    });
    expect(recordBtn.textContent).toContain('Record Payment');
    expect(screen.getByText('Payment write failed')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /^Cancel$/i }));

    // Quick Add Supplier duplicate click test
    const supplierDeferred = createDeferred<string>();
    mockStore.createSupplier.mockReturnValueOnce(supplierDeferred.promise);

    fireEvent.click(screen.getByRole('button', { name: /\+ New Supplier/i }));
    fireEvent.change(screen.getByPlaceholderText('e.g., Metro Distributors'), {
      target: { value: 'Crescent Traders' },
    });
    const saveSupplierBtn = screen.getByRole('button', { name: /^Save$/i }) as HTMLButtonElement;
    fireEvent.click(saveSupplierBtn);
    fireEvent.click(saveSupplierBtn);

    expect(mockStore.createSupplier).toHaveBeenCalledTimes(1);
    expect(saveSupplierBtn.disabled).toBe(true);
    expect(saveSupplierBtn.textContent).toContain('Saving...');

    await act(async () => {
      supplierDeferred.resolve('sup_crescent');
    });
    await waitFor(() => {
      expect(screen.queryByPlaceholderText('e.g., Metro Distributors')).toBeNull();
    });
  });

  it('SalesPage: prevents duplicate Cancel Sale and Edit Sale clicks, disables only active row, and recovers on failure', async () => {
    const cancelDeferred = createDeferred<void>();
    mockStore.cancelSale.mockReturnValueOnce(cancelDeferred.promise);

    render(<SalesPage />);

    fireEvent.click(screen.getByRole('button', { name: /Sales History/i }));

    const cancelBtns = screen.getAllByTitle('Cancel sale and restore stock') as HTMLButtonElement[];
    expect(cancelBtns).toHaveLength(2);

    fireEvent.click(cancelBtns[0]);
    fireEvent.click(cancelBtns[0]);
    expect(mockStore.cancelSale).toHaveBeenCalledTimes(1);

    const busyCancelBtn = screen.getByTitle('Cancelling sale...') as HTMLButtonElement;
    expect(busyCancelBtn.disabled).toBe(true);
    expect(screen.getByText('Cancelling...')).toBeTruthy();

    // Second sale cancel button remains enabled
    const otherCancelBtns = screen.getAllByTitle('Cancel sale and restore stock') as HTMLButtonElement[];
    expect(otherCancelBtns).toHaveLength(1);
    expect(otherCancelBtns[0].disabled).toBe(false);

    await act(async () => {
      cancelDeferred.reject(new Error('Cancel failed'));
    });

    await waitFor(() => {
      expect(screen.queryByText('Cancelling...')).toBeNull();
    });
    expect(screen.getAllByTitle('Cancel sale and restore stock')).toHaveLength(2);

    // Edit Sale duplicate click protection
    const editDeferred = createDeferred<void>();
    mockStore.editSale.mockReturnValueOnce(editDeferred.promise);

    const editBtns = screen.getAllByTitle('Edit sale');
    fireEvent.click(editBtns[0]);

    const saveEditBtn = screen.getByRole('button', { name: /Update Sale/i }) as HTMLButtonElement;
    fireEvent.click(saveEditBtn);
    fireEvent.click(saveEditBtn);

    expect(mockStore.editSale).toHaveBeenCalledTimes(1);
    expect(saveEditBtn.disabled).toBe(true);
    expect(saveEditBtn.textContent).toContain('Updating...');

    await act(async () => {
      editDeferred.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /Update Sale|Updating\.\.\./i })).toBeNull();
    });
  });

  it('ExpensesPage: prevents duplicate Delete Expense, Save Expense, and Add Custom Category clicks with proper pending & recovery states', async () => {
    const deleteDeferred = createDeferred<void>();
    mockStore.deleteExpense.mockReturnValueOnce(deleteDeferred.promise);

    render(<ExpensesPage />);

    fireEvent.click(screen.getByRole('button', { name: /Add Business Expense/i }));
    fireEvent.click(screen.getByRole('button', { name: /Expense History/i }));

    const deleteExp1Btn = screen.getByRole('button', {
      name: 'Delete Electricity Bill',
    }) as HTMLButtonElement;
    const deleteExp2Btn = screen.getByRole('button', {
      name: 'Delete Courier Charges',
    }) as HTMLButtonElement;

    fireEvent.click(deleteExp1Btn);
    fireEvent.click(deleteExp1Btn);

    expect(mockStore.deleteExpense).toHaveBeenCalledTimes(1);
    expect(deleteExp1Btn.disabled).toBe(true);
    expect(screen.getByText('Deleting...')).toBeTruthy();
    expect(deleteExp2Btn.disabled).toBe(false);

    await act(async () => {
      deleteDeferred.reject(new Error('Permission denied'));
    });
    await waitFor(() => {
      expect(deleteExp1Btn.disabled).toBe(false);
    });

    // Save Expense duplicate protection
    const saveExpDeferred = createDeferred<string>();
    mockStore.createExpense.mockReturnValueOnce(saveExpDeferred.promise);

    fireEvent.change(screen.getByPlaceholderText('e.g., November Shop Rent'), {
      target: { value: 'Internet Bill' },
    });
    const amountInputs = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    fireEvent.change(amountInputs[0], { target: { value: '2500' } });

    const saveExpenseBtn = screen.getByRole('button', { name: /Save Expense/i }) as HTMLButtonElement;
    fireEvent.click(saveExpenseBtn);
    fireEvent.click(saveExpenseBtn);

    expect(mockStore.createExpense).toHaveBeenCalledTimes(1);
    expect(saveExpenseBtn.disabled).toBe(true);
    expect(saveExpenseBtn.textContent).toContain('Saving...');

    await act(async () => {
      saveExpDeferred.resolve('exp_new');
    });
    await waitFor(() => {
      expect(saveExpenseBtn.disabled).toBe(false);
    });

    // Custom Category duplicate protection
    const customCatDeferred = createDeferred<string>();
    mockStore.createExpenseCategory.mockReturnValueOnce(customCatDeferred.promise);

    fireEvent.click(screen.getByRole('button', { name: /\+ Custom/i }));
    fireEvent.change(screen.getByPlaceholderText('New custom category name...'), {
      target: { value: 'Logistics' },
    });
    const addCatBtn = screen.getByRole('button', { name: /Add Category/i }) as HTMLButtonElement;
    fireEvent.click(addCatBtn);
    fireEvent.click(addCatBtn);

    expect(mockStore.createExpenseCategory).toHaveBeenCalledTimes(1);
    expect(addCatBtn.disabled).toBe(true);
    expect(addCatBtn.textContent).toContain('Adding...');

    await act(async () => {
      customCatDeferred.resolve('ec_logistics');
    });
    await waitFor(() => {
      expect(screen.queryByPlaceholderText('New custom category name...')).toBeNull();
    });
  });

  it('ProductsPage: prevents duplicate Delete Product clicks on same row while other product remains enabled', async () => {
    const deleteProdDeferred = createDeferred<void>();
    mockStore.deleteProduct.mockReturnValueOnce(deleteProdDeferred.promise);

    render(<ProductsPage />);

    const deleteLeoBtn = screen.getByRole('button', {
      name: 'Delete LEO Baby Wipes',
    }) as HTMLButtonElement;
    const deleteShanBtn = screen.getByRole('button', {
      name: 'Delete Shan Biryani Masala',
    }) as HTMLButtonElement;

    fireEvent.click(deleteLeoBtn);
    fireEvent.click(deleteLeoBtn);

    expect(mockStore.deleteProduct).toHaveBeenCalledTimes(1);
    expect(deleteLeoBtn.disabled).toBe(true);
    expect(screen.getByText('Deleting...')).toBeTruthy();
    expect(deleteShanBtn.disabled).toBe(false);

    await act(async () => {
      deleteProdDeferred.resolve();
    });
    await waitFor(() => {
      expect(deleteLeoBtn.disabled).toBe(false);
    });
  });

  it('WebsiteOrdersPage: prevents duplicate Confirm Order and Delivery Status clicks per order while other orders stay enabled', async () => {
    const confirmDeferred = createDeferred<{ saleId: string; saleNumber: string }>();
    mockStore.confirmWebsiteOrder.mockReturnValueOnce(confirmDeferred.promise);

    render(<WebsiteOrdersPage />);

    // Open confirm modal for WEB-0001
    fireEvent.click(screen.getByRole('button', { name: /Confirm Order/i }));
    const confirmSubmitBtn = screen.getByRole('button', {
      name: /Confirm & Deduct Stock/i,
    }) as HTMLButtonElement;

    fireEvent.click(confirmSubmitBtn);
    fireEvent.click(confirmSubmitBtn);

    expect(mockStore.confirmWebsiteOrder).toHaveBeenCalledTimes(1);
    expect(confirmSubmitBtn.disabled).toBe(true);
    expect(confirmSubmitBtn.textContent).toContain('Confirming...');

    // Unrelated order WEB-0002's delivery button stays enabled
    const dispatchBtn = screen.getByRole('button', { name: 'Out for Delivery' }) as HTMLButtonElement;
    expect(dispatchBtn.disabled).toBe(false);

    await act(async () => {
      confirmDeferred.reject(new Error('Stock conflict'));
    });
    await waitFor(() => {
      expect(confirmSubmitBtn.disabled).toBe(false);
    });
    expect(confirmSubmitBtn.textContent).toContain('Confirm & Deduct Stock');

    // Delivery status rapid clicks on WEB-0002
    const deliveryDeferred = createDeferred<void>();
    mockStore.updateWebsiteOrderDeliveryStatus.mockReturnValueOnce(deliveryDeferred.promise);

    fireEvent.click(dispatchBtn);
    fireEvent.click(dispatchBtn);

    expect(mockStore.updateWebsiteOrderDeliveryStatus).toHaveBeenCalledTimes(1);
    expect(dispatchBtn.disabled).toBe(true);
    expect(dispatchBtn.textContent).toContain('Updating...');

    await act(async () => {
      deliveryDeferred.resolve();
    });
    await waitFor(() => {
      expect(dispatchBtn.disabled).toBe(false);
    });
  });

  it('SupplierEditModal: prevents duplicate Save Changes clicks and invokes onClose once', async () => {
    const supUpdateDeferred = createDeferred<void>();
    mockStore.updateSupplier.mockReturnValueOnce(supUpdateDeferred.promise);
    const onClose = vi.fn();

    render(
      <SupplierEditModal
        shopId="owner_1"
        supplier={mockStore.suppliers[0]}
        existingSuppliers={mockStore.suppliers}
        onClose={onClose}
      />
    );
    const saveSupBtn = screen.getByRole('button', { name: /Save Changes/i }) as HTMLButtonElement;
    fireEvent.click(saveSupBtn);
    fireEvent.click(saveSupBtn);

    expect(mockStore.updateSupplier).toHaveBeenCalledTimes(1);
    expect(saveSupBtn.disabled).toBe(true);
    expect(saveSupBtn.textContent).toContain('Saving...');

    await act(async () => {
      supUpdateDeferred.resolve();
    });
    await waitFor(() => {
      expect(onClose).toHaveBeenCalledTimes(1);
    });
  });

  it('BrandManagerSection: prevents duplicate status toggle clicks on same brand and restores on completion', async () => {
    const toggleDeferred = createDeferred<void>();
    mockStore.toggleBrandStatus.mockReturnValueOnce(toggleDeferred.promise);

    render(
      <BrandManagerSection
        shopId="owner_1"
        brands={mockStore.brands}
        categories={mockStore.categories}
        products={mockStore.products}
      />
    );
    fireEvent.click(screen.getByRole('button', { name: /Brand Library & Management/i }));
    const toggleBtns = screen.getAllByTitle('Deactivate brand') as HTMLButtonElement[];
    fireEvent.click(toggleBtns[0]);
    fireEvent.click(toggleBtns[0]);

    expect(mockStore.toggleBrandStatus).toHaveBeenCalledTimes(1);
    const busyToggleBtn = screen.getByTitle('Updating status...') as HTMLButtonElement;
    expect(busyToggleBtn.disabled).toBe(true);

    await act(async () => {
      toggleDeferred.resolve();
    });
    await waitFor(() => {
      expect(screen.queryByTitle('Updating status...')).toBeNull();
    });
  });

  it('SettingsPage: prevents duplicate Save Settings and inline category Add/Delete clicks', async () => {
    const saveSettingsDeferred = createDeferred<void>();
    mockStore.updateShopSettings.mockReturnValueOnce(saveSettingsDeferred.promise);

    render(<SettingsPage />);
    const saveSettingsBtn = screen.getByRole('button', { name: /Save Settings/i }) as HTMLButtonElement;
    fireEvent.click(saveSettingsBtn);
    fireEvent.click(saveSettingsBtn);

    expect(mockStore.updateShopSettings).toHaveBeenCalledTimes(1);
    expect(saveSettingsBtn.disabled).toBe(true);
    expect(saveSettingsBtn.textContent).toContain('Saving...');

    await act(async () => {
      saveSettingsDeferred.resolve();
    });
    await waitFor(() => {
      expect(saveSettingsBtn.disabled).toBe(false);
    });

    // Open Product Categories collapsible section and test Add & Delete
    fireEvent.click(screen.getByRole('button', { name: /Product Categories/i }));

    const addCatDeferred = createDeferred<string>();
    mockStore.createCategory.mockReturnValueOnce(addCatDeferred.promise);

    fireEvent.change(screen.getByPlaceholderText('New category...'), {
      target: { value: 'Snacks' },
    });
    const catAddBtns = screen.getAllByRole('button', { name: /^Add$/i }) as HTMLButtonElement[];
    fireEvent.click(catAddBtns[0]);
    fireEvent.click(catAddBtns[0]);

    expect(mockStore.createCategory).toHaveBeenCalledTimes(1);
    expect(catAddBtns[0].disabled).toBe(true);
    expect(catAddBtns[0].textContent).toContain('Adding...');

    await act(async () => {
      addCatDeferred.resolve('cat_snacks');
    });
    await waitFor(() => {
      expect(screen.queryByText('Adding...')).toBeNull();
    });

    const delCatDeferred = createDeferred<void>();
    mockStore.deleteCategory.mockReturnValueOnce(delCatDeferred.promise);
    const delCatBtn = screen.getByRole('button', { name: 'Delete Baby Care' }) as HTMLButtonElement;
    fireEvent.click(delCatBtn);
    fireEvent.click(delCatBtn);

    expect(mockStore.deleteCategory).toHaveBeenCalledTimes(1);
    expect(delCatBtn.disabled).toBe(true);

    await act(async () => {
      delCatDeferred.resolve();
    });
    await waitFor(() => {
      expect(delCatBtn.disabled).toBe(false);
    });
  });

  it('SalesPage: prevents duplicate Save Sale submissions, sanitizes raw quota JSON, and preserves cart & notes on failure', async () => {
    const saveDeferred = createDeferred<string>();
    mockStore.createSale.mockReturnValueOnce(saveDeferred.promise);
    Element.prototype.scrollIntoView = vi.fn();
    Object.defineProperty(window, 'matchMedia', {
      writable: true,
      value: vi.fn().mockImplementation((query: string) => ({
        matches: !query.includes('max-width'),
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    });

    render(<SalesPage />);

    // Add a product via Quick Add Product search
    const searchInput = document.getElementById('quick-add-product-search') as HTMLInputElement;
    fireEvent.focus(searchInput);
    fireEvent.change(searchInput, { target: { value: 'LEO Baby Wipes' } });
    const listbox = await screen.findByRole('listbox');
    const productOption = within(listbox).getByRole('button', { name: /LEO/i });
    fireEvent.click(productOption);

    const noteInput = document.getElementById('sale-notes') as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: 'Preserve me on quota error' } });

    const saveBtn = screen.getByRole('button', { name: /^Save Sale$/i }) as HTMLButtonElement;
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);

    expect(mockStore.createSale).toHaveBeenCalledTimes(1);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toContain('Saving Sale...');

    await act(async () => {
      saveDeferred.reject(
        new Error(
          JSON.stringify({
            error: '8 RESOURCE_EXHAUSTED: Quota exceeded',
            operationType: 'write',
            path: 'shops/owner_1/sales/sale_abc',
            authInfo: { userId: 'owner_1', email: 'owner@caremart.pk' },
          })
        )
      );
    });

    await waitFor(() => {
      expect(saveBtn.disabled).toBe(false);
    });
    expect(screen.getByText(QUOTA_EXHAUSTED_USER_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(/authInfo/i)).toBeNull();
    expect(screen.queryByText(/shops\/owner_1/i)).toBeNull();
    // Cart item & notes preserved after failure
    expect((document.getElementById('sale-notes') as HTMLInputElement).value).toBe(
      'Preserve me on quota error'
    );
    expect(screen.getByRole('button', { name: /Clear All \(1\)/i })).toBeTruthy();
  });

  it('PurchasesPage: prevents duplicate Save Purchase submissions, sanitizes raw quota JSON, and preserves rows & notes on failure', async () => {
    const saveDeferred = createDeferred<string>();
    mockStore.createPurchase.mockReturnValueOnce(saveDeferred.promise);
    Element.prototype.scrollIntoView = vi.fn();

    render(<PurchasesPage />);

    // Select supplier
    const supTrigger = screen.getByLabelText('Select supplier');
    fireEvent.click(supTrigger);
    fireEvent.focus(supTrigger);
    const supListboxes = screen.getAllByRole('listbox');
    fireEvent.click(
      within(supListboxes[supListboxes.length - 1]).getByRole('button', {
        name: /Metro Distributors/i,
      })
    );

    // Quick add product
    const prodTrigger = screen.getByLabelText('Quick add purchase product');
    fireEvent.click(prodTrigger);
    fireEvent.focus(prodTrigger);
    const prodListboxes = screen.getAllByRole('listbox');
    fireEvent.click(
      within(prodListboxes[prodListboxes.length - 1]).getByRole('button', {
        name: /LEO Baby Wipes/i,
      })
    );

    const noteInput = screen.getByPlaceholderText(
      'Invoice reference or delivery details'
    ) as HTMLInputElement;
    fireEvent.change(noteInput, { target: { value: 'Keep PO draft on failure' } });

    const saveBtn = screen.getByRole('button', { name: /^Save Purchase$/i }) as HTMLButtonElement;
    fireEvent.click(saveBtn);
    fireEvent.click(saveBtn);

    expect(mockStore.createPurchase).toHaveBeenCalledTimes(1);
    expect(saveBtn.disabled).toBe(true);
    expect(saveBtn.textContent).toContain('Saving...');

    await act(async () => {
      saveDeferred.reject(
        new Error(
          JSON.stringify({
            error: 'Firestore read failed (429).',
            operationType: 'write',
            path: 'shops/owner_1/purchases/po_abc',
            authInfo: { userId: 'owner_1', email: 'owner@caremart.pk' },
          })
        )
      );
    });

    await waitFor(() => {
      expect(saveBtn.disabled).toBe(false);
    });
    expect(screen.getByText(QUOTA_EXHAUSTED_USER_MESSAGE)).toBeTruthy();
    expect(screen.queryByText(/authInfo/i)).toBeNull();
    expect(screen.queryByText(/shops\/owner_1/i)).toBeNull();
    // Purchased row & notes preserved after failure
    expect(
      (
        screen.getByPlaceholderText(
          'Invoice reference or delivery details'
        ) as HTMLInputElement
      ).value
    ).toBe('Keep PO draft on failure');
    expect(screen.getByText(/Purchased Items \(1\)/i)).toBeTruthy();
  });
});
