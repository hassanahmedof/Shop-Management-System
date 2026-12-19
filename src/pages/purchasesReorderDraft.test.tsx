import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product, Supplier } from '../types/shop';
import { buildReorderDraftPayload } from '../utils/reorderDraft';
import { PurchasesPage } from './PurchasesPage';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
  suppliers: [] as Supplier[],
  toastCalls: [] as Array<{ title?: string; message?: string; tone?: string }>,
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_1', email: 'owner@hifazat.pk', displayName: 'Owner' } },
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
    user: { uid: 'owner_1', email: 'owner@hifazat.pk', displayName: 'Owner' },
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
    products: mockState.products,
    suppliers: mockState.suppliers,
    purchases: [],
    purchaseItems: [],
    purchaseReturns: [],
    supplierCredits: [],
    inventoryBatches: [],
    loading: false,
    hotWindowCutoffIso: '2026-01-01',
    ensureDateRangeLoaded: vi.fn(async () => undefined),
    loadOlderPurchases: vi.fn(async () => undefined),
    hasOlderPurchases: false,
    loadingOlderPurchases: false,
    loadOlderPurchaseReturns: vi.fn(async () => undefined),
    hasOlderPurchaseReturns: false,
    loadingOlderPurchaseReturns: false,
    loadOlderSupplierCredits: vi.fn(async () => undefined),
    hasOlderSupplierCredits: false,
    loadingOlderSupplierCredits: false,
    syncHistoricalPurchaseRecord: vi.fn(),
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

vi.mock('../services/recordSearchService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/recordSearchService')>();
  return {
    ...actual,
    computeTopActivityValues: () => [],
    queryOwnerCollectionSlice: vi.fn(async () => []),
  };
});

describe('PurchasesPage pendingReorderDraft', () => {
  beforeEach(() => {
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
    mockState.toastCalls = [];
    mockState.suppliers = [
      {
        id: 'sup_1',
        ownerUid: 'owner_1',
        name: 'Metro Traders',
        phone: '0300-1111111',
        address: 'Karachi',
        notes: '',
        totalPurchased: 0,
        totalPaid: 0,
        outstandingBalance: 0,
      },
    ];
    mockState.products = [
      {
        id: 'prod_1',
        ownerUid: 'owner_1',
        name: 'Milk Pack 1L',
        categoryId: 'cat_1',
        categoryName: 'Dairy',
        brandId: 'b_1',
        brandName: 'Brand',
        purchasePrice: 280,
        salePrice: 320,
        wholesalePrice: 300,
        currentStock: 2,
        minStockLevel: 10,
        maxStockLevel: 24,
        unit: 'Pack',
        baseUnit: 'Pack',
        packagingUnits: [
          {
            unitName: 'Carton',
            containsQty: 12,
            parentUnitName: 'Pack',
            conversionQty: 12,
            purchasePrice: 3300,
            salePrice: 3800,
            wholesalePrice: 3600,
            allowPurchase: true,
            allowSale: true,
            isDefaultPurchase: true,
            isDefaultSale: false,
          },
        ],
        supplierId: 'sup_1',
        supplierName: 'Metro Traders',
        expiryDate: '',
        profitMarginPct: 14,
        isActive: true,
      },
    ];
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('pre-fills supplier, default purchase unit row, notes, and consumes the draft', async () => {
    const onConsume = vi.fn();
    const draft = buildReorderDraftPayload({
      supplierId: 'sup_1',
      supplierName: 'Metro Traders',
      notes: 'Low-stock reorder draft for Metro Traders',
      items: [{ productId: 'prod_1', suggestedBaseQty: 22 }],
    });

    render(
      <PurchasesPage pendingReorderDraft={draft} onConsumeReorderDraft={onConsume} />
    );

    await waitFor(() => {
      expect(onConsume).toHaveBeenCalledTimes(1);
    });

    expect(screen.getByText(/Reorder draft pre-filled \(1 item · Metro Traders\)/i)).toBeTruthy();
    expect(screen.getByText('Milk Pack 1L')).toBeTruthy();
    expect(screen.getByText(/2 Carton × PKR 3,300/i)).toBeTruthy();
    expect(mockState.toastCalls[0]?.title).toBe('Reorder draft ready');
  });

  it('asks for confirmation before overwriting partially entered notes or amount paid', async () => {
    const { fireEvent } = await import('@testing-library/react');
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const onConsume = vi.fn();
    const { rerender } = render(
      <PurchasesPage pendingReorderDraft={null} onConsumeReorderDraft={onConsume} />
    );

    const notesInput = screen.getByPlaceholderText(
      /Invoice reference or delivery details/i
    ) as HTMLInputElement;
    fireEvent.change(notesInput, { target: { value: 'Partial PO note' } });

    const draft = buildReorderDraftPayload({
      supplierId: 'sup_1',
      supplierName: 'Metro Traders',
      notes: 'Draft note',
      items: [{ productId: 'prod_1', suggestedBaseQty: 12 }],
    });

    rerender(<PurchasesPage pendingReorderDraft={draft} onConsumeReorderDraft={onConsume} />);

    await waitFor(() => {
      expect(confirmSpy).toHaveBeenCalledTimes(1);
      expect(onConsume).toHaveBeenCalledTimes(1);
    });
    expect(notesInput.value).toBe('Partial PO note');
    expect(screen.queryByText(/Reorder draft pre-filled/i)).toBeNull();
  });

  it('shows a multi-supplier warning notice when Draft All merges items from multiple suppliers', async () => {
    const onConsume = vi.fn();
    const draft = buildReorderDraftPayload({
      isMixedSuppliers: true,
      items: [{ productId: 'prod_1', suggestedBaseQty: 12 }],
    });

    render(<PurchasesPage pendingReorderDraft={draft} onConsumeReorderDraft={onConsume} />);

    await waitFor(() => {
      expect(onConsume).toHaveBeenCalledTimes(1);
    });

    expect(
      screen.getByText(/combines items from multiple suppliers/i)
    ).toBeTruthy();
    expect(
      screen.getByText(/per-supplier Draft PO buttons/i)
    ).toBeTruthy();
  });
});
