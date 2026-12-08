import { render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '../types/shop';

const hookState = vi.hoisted(() => ({
  auth: {
    user: { uid: 'owner_test_1', email: 'owner@caremart.test' },
    sessionRole: 'owner' as 'owner' | 'sales_staff' | null,
    shopReady: true,
  },
  shopData: {
    products: [] as Product[],
    loading: false,
  },
  showToast: vi.fn(),
  clearToasts: vi.fn(),
}));

vi.mock('../lib/firebase', () => ({
  db: {},
  auth: { currentUser: null },
}));

vi.mock('../services/discordNotificationService', () => ({
  initializeDiscordQueueWorker: () => () => undefined,
}));

vi.mock('../components/ErrorBoundary', () => ({
  ErrorBoundary: ({ children }: { children: unknown }) => children,
}));

vi.mock('../components/Layout', () => ({
  Layout: ({ children }: { children: unknown }) => children,
}));

vi.mock('../components/LoginScreen', () => ({
  LoginScreen: () => null,
}));

vi.mock('../contexts/AuthContext', () => ({
  AuthProvider: ({ children }: { children: unknown }) => children,
  useAuth: () => hookState.auth,
}));

vi.mock('../contexts/ShopDataContext', () => ({
  ShopDataProvider: ({ children }: { children: unknown }) => children,
  useShopData: () => hookState.shopData,
}));

vi.mock('../contexts/OfflineSyncContext', () => ({
  OfflineSyncProvider: ({ children }: { children: unknown }) => children,
}));

vi.mock('../contexts/GoogleSheetsSyncContext', () => ({
  GoogleSheetsSyncProvider: ({ children }: { children: unknown }) => children,
}));

vi.mock('../contexts/ThemeContext', () => ({
  ThemeProvider: ({ children }: { children: unknown }) => children,
}));

vi.mock('../contexts/ToastContext', () => ({
  ToastProvider: ({ children }: { children: unknown }) => children,
  useToast: () => ({
    showToast: hookState.showToast,
    dismissToast: vi.fn(),
    clearToasts: hookState.clearToasts,
  }),
}));

import { OwnerLowStockLoginNotifier } from '../App';

function makeProduct(id: string, overrides: Partial<Product> = {}): Product {
  return {
    id,
    ownerUid: 'owner_test_1',
    name: `Product ${id}`,
    categoryId: 'cat_1',
    categoryName: 'General',
    brandId: 'br_1',
    brandName: 'Brand',
    purchasePrice: 50,
    salePrice: 100,
    wholesalePrice: 90,
    currentStock: 25,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Supplier 1',
    expiryDate: '',
    profitMarginPct: 50,
    isActive: true,
    ...overrides,
  };
}

describe('OwnerLowStockLoginNotifier session flag timing', () => {
  beforeEach(() => {
    sessionStorage.clear();
    hookState.showToast.mockReset();
    hookState.clearToasts.mockReset();
    hookState.auth = {
      user: { uid: 'owner_test_1', email: 'owner@caremart.test' },
      sessionRole: 'owner',
      shopReady: true,
    };
    hookState.shopData = {
      products: [],
      loading: false,
    };
  });

  it('does not set sessionStorage while loading or when alerts are zero, and fires once alerts become available', () => {
    const onNavigate = vi.fn();
    const sessionKey = 'cm_low_stock_notified_owner_test_1';

    // 1. Products still loading -> no toast, no session flag
    hookState.shopData = { products: [], loading: true };
    const { rerender } = render(<OwnerLowStockLoginNotifier onNavigate={onNavigate} />);
    expect(hookState.showToast).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(sessionKey)).toBeNull();

    // 2. Loading cleared early with empty products (e.g. v2 metadata cache) -> no toast, no session flag
    hookState.shopData = { products: [], loading: false };
    rerender(<OwnerLowStockLoginNotifier onNavigate={onNavigate} />);
    expect(hookState.showToast).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(sessionKey)).toBeNull();

    // 3. Healthy stock and inactive out-of-stock products (zero active alerts) -> no toast, no session flag
    hookState.shopData = {
      loading: false,
      products: [
        makeProduct('p_ok', { currentStock: 20, minStockLevel: 5 }),
        makeProduct('p_inactive_zero', { currentStock: 0, minStockLevel: 5, isActive: false }),
      ],
    };
    rerender(<OwnerLowStockLoginNotifier onNavigate={onNavigate} />);
    expect(hookState.showToast).not.toHaveBeenCalled();
    expect(sessionStorage.getItem(sessionKey)).toBeNull();

    // 4. Alerts become available -> shows toast once and sets session flag
    hookState.shopData = {
      loading: false,
      products: [
        makeProduct('p_out', { currentStock: 0, minStockLevel: 5 }),
        makeProduct('p_low', { currentStock: 4, minStockLevel: 5 }),
      ],
    };
    rerender(<OwnerLowStockLoginNotifier onNavigate={onNavigate} />);
    expect(hookState.showToast).toHaveBeenCalledTimes(1);
    const toastArg = hookState.showToast.mock.calls[0][0];
    expect(toastArg.title).toBe('Low Stock Alert');
    expect(toastArg.tone).toBe('error');
    expect(toastArg.message).toContain('2 products require immediate inventory review');
    expect(sessionStorage.getItem(sessionKey)).toBe('1');

    toastArg.onAction();
    expect(onNavigate).toHaveBeenCalledWith('inventory');

    // 5. Further product updates in same session do not duplicate toast
    hookState.shopData = {
      loading: false,
      products: [
        makeProduct('p_out', { currentStock: 0, minStockLevel: 5 }),
        makeProduct('p_low', { currentStock: 3, minStockLevel: 5 }),
      ],
    };
    rerender(<OwnerLowStockLoginNotifier onNavigate={onNavigate} />);
    expect(hookState.showToast).toHaveBeenCalledTimes(1);
  });

  it('clears toasts when user is not an authenticated owner', () => {
    const onNavigate = vi.fn();
    hookState.auth = {
      user: { uid: 'staff_1', email: 'staff@staff.caremart.app' },
      sessionRole: 'sales_staff',
      shopReady: true,
    };

    render(<OwnerLowStockLoginNotifier onNavigate={onNavigate} />);
    expect(hookState.clearToasts).toHaveBeenCalledTimes(1);
    expect(hookState.showToast).not.toHaveBeenCalled();
  });
});
