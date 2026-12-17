import { beforeEach, describe, expect, it, vi } from 'vitest';

const staffServiceMock = vi.hoisted(() => ({
  createStaffSale: vi.fn(),
  toDeterministicStaffSaleId: vi.fn((localId: string) => `det_${localId}`),
}));

const firestoreMock = vi.hoisted(() => ({
  getDoc: vi.fn(),
  getDocs: vi.fn(),
  writeBatch: vi.fn(),
}));

vi.mock('../lib/firebase', () => ({
  auth: {},
  db: {},
}));

vi.mock('../services/staffService', () => ({
  createStaffSale: staffServiceMock.createStaffSale,
  toDeterministicStaffSaleId: staffServiceMock.toDeterministicStaffSaleId,
}));

vi.mock('firebase/firestore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('firebase/firestore')>();
  return {
    ...actual,
    doc: vi.fn((...args: unknown[]) => ({ path: args.slice(1).join('/') })),
    collection: vi.fn((...args: unknown[]) => ({ path: args.slice(1).join('/') })),
    query: vi.fn((target: unknown) => target),
    where: vi.fn(() => ({})),
    documentId: vi.fn(() => '__name__'),
    getDoc: (...args: unknown[]) => firestoreMock.getDoc(...args),
    getDocs: (...args: unknown[]) => firestoreMock.getDocs(...args),
    writeBatch: (...args: unknown[]) => firestoreMock.writeBatch(...args),
  };
});

import { withOfflineRetry } from '../services/shopBase';
import {
  createAndEnqueueOfflineSale,
  getQueuedOfflineSales,
  isNetworkOrOfflineError,
  syncQueuedOfflineSales,
} from '../services/offlineSyncService';
import {
  clearCatalogProjectionRetries,
  loadCatalogProjectionRetries,
  syncCatalogProjectionsForProducts,
} from '../services/catalogProjectionService';
import type { StaffCatalogItem, StaffMember } from '../types/shop';
import {
  NETWORK_ERROR_USER_MESSAGE,
  PERMISSION_DENIED_USER_MESSAGE,
  QUOTA_EXHAUSTED_USER_MESSAGE,
  getSafeUserErrorMessage,
  isNetworkConnectionError,
  isPermissionDeniedError,
  isQuotaExhaustedError,
  sanitizeUiAlertText,
} from './userErrorMessage';

describe('userErrorMessage sanitization and quota retry guards', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('sanitizes raw Firestore JSON quota errors without leaking authInfo, userId, email, or paths', () => {
    const rawJsonErr = new Error(
      JSON.stringify({
        error: '8 RESOURCE_EXHAUSTED: Quota exceeded for quota metric Read/Write requests',
        operationType: 'write',
        path: 'shops/shop_123/sales/sale_999',
        authInfo: {
          userId: 'uid_secret_123',
          email: 'owner@caremart.pk',
          emailVerified: true,
        },
      })
    );

    expect(isQuotaExhaustedError(rawJsonErr)).toBe(true);
    const safe = getSafeUserErrorMessage(rawJsonErr, 'Failed to save sale.');
    expect(safe).toBe(QUOTA_EXHAUSTED_USER_MESSAGE);
    expect(safe).not.toContain('authInfo');
    expect(safe).not.toContain('uid_secret_123');
    expect(safe).not.toContain('owner@caremart.pk');
    expect(safe).not.toContain('shops/shop_123');
    expect(safe).not.toContain('operationType');
  });

  it('sanitizes raw Firestore JSON permission and network errors and rejects internal project/path leaks', () => {
    const permErr = new Error(
      JSON.stringify({
        error: '7 PERMISSION_DENIED: Missing or insufficient permissions.',
        operationType: 'update',
        path: 'shops/shop_1/purchases/po_1',
        authInfo: { userId: 'u_1', email: 'staff@caremart.pk' },
      })
    );
    expect(isPermissionDeniedError(permErr)).toBe(true);
    expect(getSafeUserErrorMessage(permErr, 'Failed.')).toBe(PERMISSION_DENIED_USER_MESSAGE);

    const netErr = new Error(
      JSON.stringify({
        error: '14 UNAVAILABLE: Failed to fetch',
        operationType: 'create',
        path: 'shops/shop_1/sales/s_1',
        authInfo: { userId: 'u_1' },
      })
    );
    expect(isNetworkConnectionError(netErr)).toBe(true);
    expect(getSafeUserErrorMessage(netErr, 'Failed.')).toBe(NETWORK_ERROR_USER_MESSAGE);

    const internalLeak = new Error(
      'FirebaseError: internal error at projects/123456/databases/(default)/documents/shops/s1/sales/s2 project_number: 987654'
    );
    expect(getSafeUserErrorMessage(internalLeak, 'Failed to save record.')).toBe(
      'Failed to save record.'
    );
  });

  it('preserves clean domain messages and keeps toast/alert sanitization non-destructive for normal text', () => {
    expect(getSafeUserErrorMessage(new Error('Payment write failed'), 'Fallback')).toBe(
      'Payment write failed'
    );
    expect(sanitizeUiAlertText('Payment write failed')).toBe('Payment write failed');
    expect(
      sanitizeUiAlertText(
        '{"error":"Firestore read failed (429).","path":"shops/abc/sales","authInfo":{"userId":"u1"}}'
      )
    ).toBe(QUOTA_EXHAUSTED_USER_MESSAGE);
  });

  it('does not misclassify Google Sheets rate limit or Firebase Auth too-many-requests as Firestore quota exhaustion', () => {
    expect(
      isQuotaExhaustedError({ status: 429, code: 'GOOGLE_RATE_LIMIT', message: 'Quota exceeded' })
    ).toBe(false);
    expect(
      isQuotaExhaustedError({ code: 'auth/too-many-requests', message: 'Too many requests' })
    ).toBe(false);
  });

  it('stops withOfflineRetry immediately on quota-exhausted errors while retrying transient unavailable errors', async () => {
    const quotaFn = vi.fn(async () => {
      const err = new Error('RESOURCE_EXHAUSTED: Quota exceeded');
      (err as { code?: string }).code = 'resource-exhausted';
      throw err;
    });

    await expect(withOfflineRetry(quotaFn, 2)).rejects.toThrow('RESOURCE_EXHAUSTED');
    expect(quotaFn).toHaveBeenCalledTimes(1);

    let attempts = 0;
    const flakyFn = vi.fn(async () => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('unavailable');
        (err as { code?: string }).code = 'unavailable';
        throw err;
      }
      return 'ok';
    });

    await expect(withOfflineRetry(flakyFn, 2)).resolves.toBe('ok');
    expect(flakyFn).toHaveBeenCalledTimes(2);
  });

  it('treats quota-exhausted and permission-denied errors as non-network and halts offline queue sync immediately', async () => {
    expect(isNetworkOrOfflineError({ code: 'resource-exhausted', message: 'Quota exceeded' })).toBe(
      false
    );
    expect(
      isNetworkOrOfflineError({
        code: 'permission-denied',
        message: 'Missing or insufficient permissions',
      })
    ).toBe(false);

    const shopId = 'shop_quota_test';
    const staff: StaffMember = {
      id: 'sp_1',
      ownerUid: shopId,
      shopId,
      shopCode: 'shop_q',
      name: 'Ali',
      phone: '03001234567',
      username: 'ali',
      usernameLower: 'ali',
      authUid: 'staff_1',
      loginVersion: 1,
      role: 'sales_staff',
      isActive: true,
      permissions: { canAddSales: true, canViewOwnSales: true, canViewStock: true },
    };
    localStorage.removeItem(`cm_offline_sale_queue_${shopId}_staff_1`);

    const catalogMap = new Map<string, StaffCatalogItem>([
      [
        'p1',
        {
          id: 'p1',
          ownerUid: shopId,
          productId: 'p1',
          name: 'Test Item',
          categoryName: 'General',
          brandName: 'Brand',
          salePrice: 100,
          currentStock: 10,
          unit: 'Piece',
          baseUnit: 'Piece',
          packagingUnits: [],
          isActive: true,
          allowedStaffUids: ['staff_1'],
        },
      ],
    ]);

    createAndEnqueueOfflineSale(shopId, staff, catalogMap, {
      saleDate: '2026-12-17',
      saleType: 'retail',
      paymentMethod: 'Cash',
      customerWhatsapp: '',
      notes: 'q1',
      items: [{ productId: 'p1', unitName: 'Piece', conversionFactor: 1, quantity: 1 }],
    });
    createAndEnqueueOfflineSale(shopId, staff, catalogMap, {
      saleDate: '2026-12-17',
      saleType: 'retail',
      paymentMethod: 'Cash',
      customerWhatsapp: '',
      notes: 'q2',
      items: [{ productId: 'p1', unitName: 'Piece', conversionFactor: 1, quantity: 1 }],
    });

    staffServiceMock.createStaffSale.mockRejectedValue(
      Object.assign(
        new Error(
          JSON.stringify({
            error: '8 RESOURCE_EXHAUSTED: Quota exceeded',
            path: 'shops/shop_quota_test/sales',
            authInfo: { userId: 'staff_1', email: 'ali@caremart.pk' },
          })
        ),
        { code: 'resource-exhausted' }
      )
    );

    const res = await syncQueuedOfflineSales(shopId, staff, []);

    // Must stop on first quota error without hammering remaining items
    expect(staffServiceMock.createStaffSale).toHaveBeenCalledTimes(1);
    expect(res.failedCount).toBe(1);
    const stored = getQueuedOfflineSales(shopId, 'staff_1');
    expect(stored).toHaveLength(2);
    expect(stored[0].syncStatus).toBe('failed');
    expect(stored[0].lastError).toBe(QUOTA_EXHAUSTED_USER_MESSAGE);
    expect(stored[1].syncStatus).toBe('pending');
    localStorage.removeItem(`cm_offline_sale_queue_${shopId}_staff_1`);
  });

  it('skips enqueueing catalog projection retry when Firestore quota is exhausted', async () => {
    const shopId = 'shop_proj_quota';
    clearCatalogProjectionRetries(shopId);

    const quotaErr = Object.assign(new Error('RESOURCE_EXHAUSTED: Quota exceeded'), {
      code: 'resource-exhausted',
    });
    firestoreMock.getDoc.mockRejectedValue(quotaErr);
    firestoreMock.getDocs.mockRejectedValue(quotaErr);

    const res = await syncCatalogProjectionsForProducts(shopId, ['prod_1'], {
      throwOnError: false,
    });
    expect(res).toEqual({ written: 0, deleted: 0 });
    expect(loadCatalogProjectionRetries(shopId)).toEqual([]);
    clearCatalogProjectionRetries(shopId);
  });
});
