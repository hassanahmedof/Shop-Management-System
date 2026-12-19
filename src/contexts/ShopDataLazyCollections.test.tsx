import { act, cleanup, render, waitFor } from '@testing-library/react';
import { getDocs } from 'firebase/firestore';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditLog, BackupRecord, ExpenseCategory, ProductTemplate } from '../types/shop';

const testState = vi.hoisted(() => ({
  authValue: {
    user: { uid: 'owner_lazy_1', email: 'owner@caremart.pk', displayName: 'Owner' } as {
      uid: string;
      email?: string;
      displayName?: string;
    } | null,
    sessionRole: 'owner' as 'owner' | 'sales_staff' | null,
    shopId: 'shop_lazy_1' as string | null,
    initializingShop: false,
    shopReady: true,
    staffProfile: null,
  },
  snapshotSubs: [] as Array<{
    path: string;
    onNext: (snap: {
      empty: boolean;
      exists?: () => boolean;
      metadata: { fromCache: boolean };
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
      data?: () => Record<string, unknown>;
    }) => void;
    unsub: ReturnType<typeof vi.fn>;
  }>,
  getDocsCalls: [] as Array<{
    path: string;
    constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
  }>,
  getDocsImpl: null as
    | null
    | ((target: {
        path: string;
        constraints?: Array<{
          __type: string;
          field?: string;
          op?: string;
          value?: unknown;
          count?: number;
        }>;
      }) => Promise<{ empty: boolean; docs: Array<{ id: string; data: () => Record<string, unknown> }> }>),
}));

vi.mock('./AuthContext', () => ({
  useAuth: () => testState.authValue,
}));

vi.mock('./ThemeContext', () => ({
  useTheme: () => ({ isDark: false, toggleTheme: vi.fn() }),
}));

vi.mock('./ToastContext', () => ({
  useToast: () => ({ showToast: vi.fn(), dismissToast: vi.fn() }),
}));

vi.mock('./GoogleSheetsSyncContext', () => ({
  useGoogleSheetsSync: () => null,
}));

vi.mock('../lib/firebase', () => ({
  db: { __mockDb: true },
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

vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  }),
  doc: (_db: unknown, ...segments: string[]) => ({
    __type: 'doc',
    path: segments.join('/'),
  }),
  where: (field: string, op: string, value: unknown) => ({ __type: 'where', field, op, value }),
  orderBy: (field: string, dir = 'asc') => ({ __type: 'orderBy', field, dir }),
  limit: (countVal: number) => ({ __type: 'limit', count: countVal }),
  startAfter: (cursor: unknown) => ({ __type: 'startAfter', value: cursor }),
  query: (
    ref: { path: string },
    ...constraints: Array<{
      __type: string;
      field?: string;
      op?: string;
      value?: unknown;
      count?: number;
    }>
  ) => ({
    __type: 'query',
    path: ref.path,
    constraints,
  }),
  getDoc: vi.fn(async () => ({ exists: () => false, data: () => ({}) })),
  getDocs: vi.fn(
    async (target: {
      path: string;
      constraints?: Array<{
        __type: string;
        field?: string;
        op?: string;
        value?: unknown;
        count?: number;
      }>;
    }) => {
      testState.getDocsCalls.push({
        path: target.path,
        constraints: target.constraints || [],
      });
      if (testState.getDocsImpl) {
        return testState.getDocsImpl(target);
      }
      return { empty: true, docs: [] };
    }
  ),
  onSnapshot: vi.fn(
    (
      target: { path: string },
      onNext: (snap: {
        empty: boolean;
        exists?: () => boolean;
        metadata: { fromCache: boolean };
        docs: Array<{ id: string; data: () => Record<string, unknown> }>;
        data?: () => Record<string, unknown>;
      }) => void
    ) => {
      const unsub = vi.fn();
      testState.snapshotSubs.push({ path: target.path, onNext, unsub });
      return unsub;
    }
  ),
  getCountFromServer: vi.fn(async () => ({ data: () => ({ count: 0 }) })),
  getAggregateFromServer: vi.fn(async () => ({ data: () => ({ totalCount: 0, totalAmount: 0 }) })),
  count: () => ({ __type: 'count' }),
  sum: (field: string) => ({ __type: 'sum', field }),
  Timestamp: { fromDate: (d: Date) => ({ toDate: () => d, toMillis: () => d.getTime() }) },
}));

vi.mock('../services/offlineSyncService', () => ({
  isNetworkOrOfflineError: () => false,
  loadCachedOwnerCatalog: () => null,
  loadCachedStaffCatalog: () => [],
  loadCachedStaffSales: () => [],
  saveCachedOwnerCatalog: vi.fn(),
  saveCachedStaffCatalog: vi.fn(),
  saveCachedStaffSales: vi.fn(),
}));

vi.mock('../services/shopBase', () => ({
  ensureProductsActiveStatus: vi.fn(async () => 0),
}));

vi.mock('../services/shopInitService', () => ({
  recordBackupSnapshot: vi.fn(async () => undefined),
  resetShopInitializationCache: vi.fn(),
  updateShopSettings: vi.fn(async () => undefined),
}));

vi.mock('../services/catalogBackfillService', () => ({
  ensureDefaultBrands: vi.fn(async () => false),
  ensureDefaultCategories: vi.fn(async () => false),
  ensureDefaultProductTemplates: vi.fn(async () => false),
}));

vi.mock('../services/staffService', () => ({
  ensureUsernameStaffLookupIndexes: vi.fn(async () => 0),
  reconcileStaffSaleToOwnerLedger: vi.fn(async () => undefined),
}));

vi.mock('../services/catalogIntelligenceService', () => ({
  scheduleCatalogIntelligenceBuild: vi.fn(),
}));

vi.mock('../services/productSearchService', () => ({
  reconcileSearchableProducts: vi.fn(async () => ({ signature: 's', total: 0 })),
  reconcileSearchableStaffCatalog: vi.fn(async () => ({ signature: 's', total: 0 })),
}));

vi.mock('../services/upsellCooccurrenceService', () => ({
  isSaleHandledIncrementally: () => true,
  syncCooccurrenceWithBackend: vi.fn(async () => undefined),
}));

vi.mock('../services/lowInventoryNotificationService', () => ({
  flushPendingLowInventoryNotifications: vi.fn(async () => undefined),
  scheduleLowInventoryEvaluation: vi.fn(),
}));

vi.mock('../services/upsellFeedbackService', () => ({
  syncFeedbackWithBackend: vi.fn(async () => undefined),
}));

vi.mock('../services/websiteOrderService', () => ({
  syncStorefrontMeta: vi.fn(async () => undefined),
}));

vi.mock('../services/catalogProjectionService', () => ({
  computeAllowedStaffUidsFromList: () => [],
  computePendingReservationsFromOrders: () => ({}),
  flushPendingCatalogProjectionRetries: vi.fn(async () => undefined),
  probeStorefrontCatalogEnabled: vi.fn(async () => false),
  setCachedCatalogProjectionContext: vi.fn(),
  syncCatalogProjectionsForStaffChange: vi.fn(async () => undefined),
}));

vi.mock('../services/ledgerQueryService', async () => {
  const actual = await vi.importActual<typeof import('../services/ledgerQueryService')>(
    '../services/ledgerQueryService'
  );
  return {
    ...actual,
    fetchShopLifetimeKPIs: vi.fn(async () => null),
    fetchDateRangeCollection: vi.fn(async () => []),
    fetchSupplierCreditsInRangeByStatus: vi.fn(async () => []),
    verifyCollectionDateCompleteness: vi.fn(async () => ({
      allComplete: true,
      checkedAt: '2026-12-01T00:00:00Z',
      collections: {},
    })),
  };
});

import { ensureDefaultProductTemplates } from '../services/catalogBackfillService';
import { ShopDataProvider, useShopData } from './ShopDataContext';

let latestCtx: ReturnType<typeof useShopData> | null = null;

function ProviderHarness({ children }: { children?: ReactNode }) {
  latestCtx = useShopData();
  return <div data-testid="loading-flag">{String(latestCtx.loading)}</div>;
}

describe('ShopDataContext lazy collections (backups, auditLogs, expenseCategories, productTemplates)', () => {
  beforeEach(() => {
    latestCtx = null;
    testState.snapshotSubs = [];
    testState.getDocsCalls = [];
    testState.getDocsImpl = null;
    testState.authValue = {
      user: { uid: 'owner_lazy_1', email: 'owner@caremart.pk', displayName: 'Owner' },
      sessionRole: 'owner',
      shopId: 'shop_lazy_1',
      initializingShop: false,
      shopReady: true,
      staffProfile: null,
    };
    vi.mocked(getDocs).mockClear();
    vi.mocked(ensureDefaultProductTemplates).mockClear();
  });

  afterEach(() => {
    cleanup();
  });

  it('does NOT subscribe to backups, auditLogs, expenseCategories, or productTemplates at startup and settles remaining 26 listeners', async () => {
    render(
      <ShopDataProvider>
        <ProviderHarness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(testState.snapshotSubs.length).toBe(26);
    });

    const subPaths = testState.snapshotSubs.map((s) => s.path);
    expect(subPaths.some((p) => p.endsWith('/backups'))).toBe(false);
    expect(subPaths.some((p) => p.endsWith('/auditLogs'))).toBe(false);
    expect(subPaths.some((p) => p.endsWith('/expenseCategories'))).toBe(false);
    expect(subPaths.some((p) => p.endsWith('/productTemplates'))).toBe(false);

    // Essential listeners stay live
    expect(subPaths).toContain('shops/shop_lazy_1/stockMovements');
    expect(subPaths).toContain('shops/shop_lazy_1/staff');
    expect(subPaths).toContain('shops/shop_lazy_1/products');
    expect(subPaths).toContain('shops/shop_lazy_1/settings/general');

    await act(async () => {
      for (const sub of testState.snapshotSubs) {
        sub.onNext({
          empty: sub.path.endsWith('/settings/general') ? false : true,
          exists: () => sub.path.endsWith('/settings/general'),
          metadata: { fromCache: false },
          docs: [],
          data: () => ({ shopName: 'Lazy Shop', ownerUid: 'shop_lazy_1', expiryAlertDays: 30, autoBackupEnabled: true }),
        });
      }
    });

    expect(latestCtx?.loading).toBe(false);
    expect(latestCtx?.backups).toEqual([]);
    expect(latestCtx?.auditLogs).toEqual([]);
    expect(latestCtx?.expenseCategories).toEqual([]);
    expect(latestCtx?.productTemplates).toEqual([]);
    expect(latestCtx?.productTemplatesLoaded).toBe(false);
    expect(vi.mocked(ensureDefaultProductTemplates)).not.toHaveBeenCalled();
  });

  it('fetches backups, auditLogs, and expenseCategories on demand with deduplication, limit(10), and shop-switch reset', async () => {
    testState.getDocsImpl = async (target) => {
      if (target.path === 'shops/shop_lazy_1/productTemplates') {
        return {
          empty: false,
          docs: [
            {
              id: 'tpl_2',
              data: (): Omit<ProductTemplate, 'id'> => ({
                ownerUid: 'shop_lazy_1',
                name: 'Tapal Tea 450g',
                categoryId: 'cat_tea',
                categoryName: 'Tea',
                brandId: 'brand_tapal',
                brandName: 'Tapal',
                variant: '450g',
                baseUnit: 'pack',
                isActive: true,
              }),
            },
            {
              id: 'tpl_1',
              data: (): Omit<ProductTemplate, 'id'> => ({
                ownerUid: 'shop_lazy_1',
                name: 'Dalda Oil 1L',
                categoryId: 'cat_oil',
                categoryName: 'Cooking Oil',
                brandId: 'brand_dalda',
                brandName: 'Dalda',
                variant: '1L',
                baseUnit: 'pouch',
                isActive: true,
              }),
            },
          ],
        };
      }
      if (target.path === 'shops/shop_lazy_1/expenseCategories') {
        return {
          empty: false,
          docs: [
            {
              id: 'ec_util',
              data: (): Omit<ExpenseCategory, 'id'> => ({
                ownerUid: 'shop_lazy_1',
                name: 'Utilities',
                isDefault: true,
              }),
            },
            {
              id: 'ec_rent',
              data: (): Omit<ExpenseCategory, 'id'> => ({
                ownerUid: 'shop_lazy_1',
                name: 'Rent',
                isDefault: true,
              }),
            },
          ],
        };
      }
      if (target.path === 'shops/shop_lazy_1/auditLogs') {
        const docs = Array.from({ length: 10 }, (_, idx) => ({
          id: `log_${idx}`,
          data: (): Omit<AuditLog, 'id'> & { ownerUid: string } => ({
            ownerUid: 'shop_lazy_1',
            action: 'CREATE_SALE',
            entityType: 'sale',
            entityId: `sale_${idx}`,
            summary: `Sale ${idx}`,
            createdAt: { seconds: 2000 - idx, nanoseconds: 0 } as unknown as AuditLog['createdAt'],
          }),
        }));
        return { empty: false, docs };
      }
      if (target.path === 'shops/shop_lazy_1/backups') {
        const docs = Array.from({ length: 3 }, (_, idx) => ({
          id: `bak_${idx}`,
          data: (): Omit<BackupRecord, 'id'> & { ownerUid: string } => ({
            ownerUid: 'shop_lazy_1',
            backupType: 'manual',
            recordCount: 100 + idx,
            notes: `Backup ${idx}`,
            createdAt: { seconds: 3000 - idx, nanoseconds: 0 } as unknown as BackupRecord['createdAt'],
          }),
        }));
        return { empty: false, docs };
      }
      return { empty: true, docs: [] };
    };

    const { rerender } = render(
      <ShopDataProvider>
        <ProviderHarness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(testState.snapshotSubs.length).toBe(26);
    });
    expect(testState.getDocsCalls).toHaveLength(0);

    // Concurrent calls deduplicate into a single getDocs call per collection
    await act(async () => {
      await Promise.all([
        latestCtx!.ensureExpenseCategoriesLoaded!(),
        latestCtx!.ensureExpenseCategoriesLoaded!(),
        latestCtx!.ensureProductTemplatesLoaded!(),
        latestCtx!.ensureProductTemplatesLoaded!(),
        latestCtx!.ensureAuditLogsLoaded!(),
        latestCtx!.ensureAuditLogsLoaded!(),
        latestCtx!.ensureBackupsLoaded!(),
        latestCtx!.ensureBackupsLoaded!(),
      ]);
    });

    expect(testState.getDocsCalls).toHaveLength(4);
    expect(latestCtx?.expenseCategories.map((c) => c.name)).toEqual(['Rent', 'Utilities']);
    expect(latestCtx?.expenseCategoriesLoaded).toBe(true);
    expect(latestCtx?.productTemplates.map((t) => t.name)).toEqual(['Dalda Oil 1L', 'Tapal Tea 450g']);
    expect(latestCtx?.productTemplatesLoaded).toBe(true);
    expect(latestCtx?.auditLogs).toHaveLength(10);
    expect(latestCtx?.auditLogsHasMore).toBe(true);
    expect(latestCtx?.auditLogsLastDoc?.id).toBe('log_9');
    expect(latestCtx?.backups).toHaveLength(3);
    expect(latestCtx?.backupsHasMore).toBe(false);
    expect(latestCtx?.backupsLastDoc?.id).toBe('bak_2');

    // Verify limit(10) constraints on auditLogs and backups queries
    const auditCall = testState.getDocsCalls.find((c) => c.path.endsWith('/auditLogs'));
    const backupCall = testState.getDocsCalls.find((c) => c.path.endsWith('/backups'));
    expect(auditCall?.constraints.some((c) => c.__type === 'limit' && c.count === 10)).toBe(true);
    expect(backupCall?.constraints.some((c) => c.__type === 'limit' && c.count === 10)).toBe(true);

    // Re-calling without force=true triggers 0 additional Firestore reads
    await act(async () => {
      await latestCtx!.ensureExpenseCategoriesLoaded!();
      await latestCtx!.ensureProductTemplatesLoaded!();
      await latestCtx!.ensureAuditLogsLoaded!();
      await latestCtx!.ensureBackupsLoaded!();
    });
    expect(testState.getDocsCalls).toHaveLength(4);

    // Re-calling with force=true refreshes cleanly
    await act(async () => {
      await latestCtx!.ensureExpenseCategoriesLoaded!(true);
      await latestCtx!.ensureProductTemplatesLoaded!(true);
    });
    expect(testState.getDocsCalls).toHaveLength(6);

    // Switching shop clears all 4 lazy caches cleanly
    testState.authValue = {
      user: { uid: 'owner_lazy_2', email: 'owner2@caremart.pk', displayName: 'Owner 2' },
      sessionRole: 'owner',
      shopId: 'shop_lazy_2',
      initializingShop: false,
      shopReady: true,
      staffProfile: null,
    };
    rerender(
      <ShopDataProvider>
        <ProviderHarness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(latestCtx?.expenseCategories).toEqual([]);
      expect(latestCtx?.productTemplates).toEqual([]);
      expect(latestCtx?.auditLogs).toEqual([]);
      expect(latestCtx?.backups).toEqual([]);
      expect(latestCtx?.expenseCategoriesLoaded).toBe(false);
      expect(latestCtx?.productTemplatesLoaded).toBe(false);
      expect(latestCtx?.auditLogsLoaded).toBe(false);
      expect(latestCtx?.backupsLoaded).toBe(false);
    });
  });

  it('drops stale in-flight lazy responses across shop switch without overwriting new shop state', async () => {
    let resolveStaleCats!: (val: {
      empty: boolean;
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
    }) => void;
    const staleCatsPromise = new Promise<{
      empty: boolean;
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
    }>((res) => {
      resolveStaleCats = res;
    });

    let resolveStaleTpls!: (val: {
      empty: boolean;
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
    }) => void;
    const staleTplsPromise = new Promise<{
      empty: boolean;
      docs: Array<{ id: string; data: () => Record<string, unknown> }>;
    }>((res) => {
      resolveStaleTpls = res;
    });

    testState.getDocsImpl = (target) => {
      if (target.path === 'shops/shop_lazy_1/expenseCategories') {
        return staleCatsPromise;
      }
      if (target.path === 'shops/shop_lazy_1/productTemplates') {
        return staleTplsPromise;
      }
      return Promise.resolve({ empty: true, docs: [] });
    };

    const { rerender } = render(
      <ShopDataProvider>
        <ProviderHarness />
      </ShopDataProvider>
    );

    await waitFor(() => {
      expect(testState.snapshotSubs.length).toBe(26);
    });

    let pendingCall!: Promise<ExpenseCategory[]>;
    let pendingTplCall!: Promise<ProductTemplate[]>;
    await act(async () => {
      pendingCall = latestCtx!.ensureExpenseCategoriesLoaded!();
      pendingTplCall = latestCtx!.ensureProductTemplatesLoaded!();
    });
    expect(latestCtx?.expenseCategoriesLoading).toBe(true);
    expect(latestCtx?.productTemplatesLoading).toBe(true);

    // Switch shop before promise resolves
    testState.authValue = {
      user: { uid: 'owner_lazy_2' },
      sessionRole: 'owner',
      shopId: 'shop_lazy_2',
      initializingShop: false,
      shopReady: true,
      staffProfile: null,
    };
    rerender(
      <ShopDataProvider>
        <ProviderHarness />
      </ShopDataProvider>
    );

    await act(async () => {
      resolveStaleCats({
        empty: false,
        docs: [
          {
            id: 'stale_cat',
            data: () => ({ ownerUid: 'shop_lazy_1', name: 'Stale Cat', isDefault: false }),
          },
        ],
      });
      resolveStaleTpls({
        empty: false,
        docs: [
          {
            id: 'stale_tpl',
            data: () => ({ ownerUid: 'shop_lazy_1', name: 'Stale Template', categoryId: 'c1', baseUnit: 'piece' }),
          },
        ],
      });
      await Promise.all([pendingCall, pendingTplCall]);
    });

    expect(latestCtx?.expenseCategories).toEqual([]);
    expect(latestCtx?.expenseCategoriesLoaded).toBe(false);
    expect(latestCtx?.expenseCategoriesLoading).toBe(false);
    expect(latestCtx?.productTemplates).toEqual([]);
    expect(latestCtx?.productTemplatesLoaded).toBe(false);
    expect(latestCtx?.productTemplatesLoading).toBe(false);
  });
});
