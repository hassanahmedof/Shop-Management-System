import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InventoryPage } from './InventoryPage';
import type { InventoryBatch, Product } from '../types/shop';

const mockState = vi.hoisted(() => ({
  products: [] as Product[],
  inventoryBatches: [] as InventoryBatch[],
  historicalResult: [] as InventoryBatch[],
  fetchHistoricalSpy: vi.fn(),
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_inv_1', email: 'owner@caremart.pk' } },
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
    user: { uid: 'owner_inv_1', email: 'owner@caremart.pk' },
    shopId: 'owner_inv_1',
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
    categories: [],
    brands: [],
    suppliers: [],
    stockMovements: [],
    stockAdjustments: [],
    inventoryBatches: mockState.inventoryBatches,
    settings: { expiryAlertDays: 30 },
  }),
}));

vi.mock('../services/stockAdjustmentService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/stockAdjustmentService')>();
  return {
    ...actual,
    createStockAdjustment: vi.fn(),
    fetchHistoricalInventoryBatches: (...args: unknown[]) =>
      mockState.fetchHistoricalSpy(...args),
  };
});

describe('InventoryPage on-demand historical batch loading', () => {
  beforeEach(() => {
    mockState.products = [];
    mockState.inventoryBatches = [
      {
        id: 'b_act_1',
        ownerUid: 'owner_inv_1',
        productId: 'prod_1',
        productName: 'Active Baby Oil',
        purchaseId: 'po_101',
        purchaseNumber: 'PO-ACTIVE-01',
        purchaseDate: '2026-03-01',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        initialBaseQty: 10,
        remainingBaseQty: 7,
        unitCostInBase: 250,
        expiryDate: '',
        status: 'active',
      },
    ];
    mockState.historicalResult = [
      {
        id: 'b_exh_1',
        ownerUid: 'owner_inv_1',
        productId: 'prod_1',
        productName: 'Old Baby Lotion',
        purchaseId: 'po_001',
        purchaseNumber: 'PO-EXHAUSTED-99',
        purchaseDate: '2025-11-15',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        initialBaseQty: 20,
        remainingBaseQty: 0,
        unitCostInBase: 200,
        expiryDate: '',
        status: 'exhausted',
      },
    ];
    mockState.fetchHistoricalSpy.mockReset();
    mockState.fetchHistoricalSpy.mockImplementation(async () => mockState.historicalResult);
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

  it('shows active batches initially and loads historical batches on demand without duplicate fetches', async () => {
    render(<InventoryPage />);

    // Open FIFO Batches tab
    fireEvent.click(screen.getByRole('button', { name: /FIFO Batches \(1\)/i }));

    expect(screen.getAllByText('PO-ACTIVE-01').length).toBeGreaterThan(0);
    expect(screen.queryByText('PO-EXHAUSTED-99')).toBeNull();
    expect(mockState.fetchHistoricalSpy).not.toHaveBeenCalled();

    // Load historical batches on demand
    fireEvent.click(
      screen.getByRole('button', { name: /Load Exhausted & Cancelled Batches/i })
    );

    await waitFor(() => {
      expect(screen.getAllByText('PO-EXHAUSTED-99').length).toBeGreaterThan(0);
    });
    expect(mockState.fetchHistoricalSpy).toHaveBeenCalledTimes(1);
    expect(mockState.fetchHistoricalSpy).toHaveBeenCalledWith('owner_inv_1');

    // Toggle hide -> show should reuse cached result with 0 extra Firestore reads
    fireEvent.click(screen.getByRole('button', { name: /Hide Historical Batches/i }));
    expect(screen.queryByText('PO-EXHAUSTED-99')).toBeNull();

    fireEvent.click(
      screen.getByRole('button', { name: /Load Exhausted & Cancelled Batches/i })
    );
    expect(screen.getAllByText('PO-EXHAUSTED-99').length).toBeGreaterThan(0);
    expect(mockState.fetchHistoricalSpy).toHaveBeenCalledTimes(1);
  });

  it('paginates batches beyond 10 rows with Show more / Show all controls', () => {
    mockState.inventoryBatches = Array.from({ length: 60 }, (_, idx) => ({
      id: `b_${idx}`,
      ownerUid: 'owner_inv_1',
      productId: 'prod_1',
      productName: `Product ${idx}`,
      purchaseId: `po_${idx}`,
      purchaseNumber: `PO-NUM-${String(idx).padStart(3, '0')}`,
      purchaseDate: `2026-03-${String((idx % 28) + 1).padStart(2, '0')}`,
      supplierId: 'sup_1',
      supplierName: 'Metro',
      initialBaseQty: 10,
      remainingBaseQty: 5,
      unitCostInBase: 100,
      expiryDate: '',
      status: 'active' as const,
    }));

    render(<InventoryPage />);
    fireEvent.click(screen.getByRole('button', { name: /FIFO Batches \(60\)/i }));

    expect(screen.getByText('Showing 10 of 60 batches')).toBeTruthy();
    expect(screen.queryByText('PO-NUM-059')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: /Show 10 more/i }));
    expect(screen.getByText('Showing 20 of 60 batches')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /Show all \(60\)/i }));
    expect(screen.getAllByText('PO-NUM-059').length).toBeGreaterThan(0);
  });
});
