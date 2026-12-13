import type { User } from 'firebase/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShopSettings, StaffMember } from '../types/shop';

const fsMock = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  getDocCalls: 0,
  getDocsCalls: 0,
  setDocCalls: 0,
  batchCommitCalls: 0,
  failOnWritePathPrefix: '' as string,
  enforceExistingDocSetRule: true,
  errorReports: [] as Array<{ message: string; code: string; operationType: string; path: string | null }>,
  resetCounts() {
    this.getDocCalls = 0;
    this.getDocsCalls = 0;
    this.setDocCalls = 0;
    this.batchCommitCalls = 0;
    this.failOnWritePathPrefix = '';
    this.errorReports = [];
  },
}));

function makePermissionDeniedError(message = 'Missing or insufficient permissions.'): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = 'permission-denied';
  return err;
}

function checkSimulatedSetRule(path: string, data: Record<string, unknown>): void {
  if (fsMock.failOnWritePathPrefix && path.startsWith(fsMock.failOnWritePathPrefix)) {
    throw makePermissionDeniedError('Missing or insufficient permissions.');
  }
  if (!fsMock.enforceExistingDocSetRule) return;
  const existing = fsMock.docs.get(path);
  if (!existing) return;

  // Simulate firestore.rules allow update constraints when set() hits an existing document
  if (
    path.includes('/categories/') ||
    path.includes('/expenseCategories/') ||
    path.includes('/brands/') ||
    path.includes('/productTemplates/')
  ) {
    if ('createdAt' in data || String(existing.ownerUid || '') !== String(data.ownerUid || '')) {
      throw makePermissionDeniedError('Missing or insufficient permissions.');
    }
  }
  if (path.endsWith('/settings/general') && 'createdAt' in data) {
    throw makePermissionDeniedError('Missing or insufficient permissions.');
  }
}

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_uid_1', email: 'owner@caremart.pk', getIdToken: async () => 'tok' } },
  db: { __mockDb: true },
  getStaffProvisionAuth: () => ({}),
  OperationType: {
    CREATE: 'create',
    UPDATE: 'update',
    DELETE: 'delete',
    LIST: 'list',
    GET: 'get',
    WRITE: 'write',
  },
  handleFirestoreError: (err: unknown, operationType: string, path: string | null) => {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    const message = err instanceof Error ? err.message : String(err);
    fsMock.errorReports.push({ message, code, operationType, path });
    const wrapped = new Error(
      JSON.stringify({ error: message, operationType, path })
    ) as Error & { code?: string };
    if (code) wrapped.code = code;
    throw wrapped;
  },
}));

vi.mock('./backgroundTaskQueue', () => ({
  enqueueSheetsBackgroundTask: vi.fn(),
}));

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(),
}));

vi.mock('./upsellCooccurrenceService', () => ({
  enqueueSaleCooccurrenceUpdate: vi.fn(),
  enqueueCooccurrenceMutationReconcile: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  collection: (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  }),
  doc: (_parentOrDb: unknown, ...segments: string[]) => ({
    __type: 'doc',
    path: segments.join('/'),
    id: segments[segments.length - 1] || '',
  }),
  where: (field: string, op: string, value: unknown) => ({ __type: 'where', field, op, value }),
  limit: (n: number) => ({ __type: 'limit', n }),
  query: (
    colRef: { __type: 'collection'; path: string },
    ...constraints: Array<{ __type?: string; field?: string; op?: string; value?: unknown }>
  ) => ({
    __type: 'query',
    colRef,
    constraints,
  }),
  serverTimestamp: () => ({ __ts: true }),
  deleteField: () => ({}),
  getDoc: async (ref: { path: string }) => {
    fsMock.getDocCalls += 1;
    const data = fsMock.docs.get(ref.path);
    return {
      id: ref.path.split('/').pop() || '',
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  },
  getDocs: async (target: {
    __type?: string;
    path?: string;
    colRef?: { path: string };
    constraints?: Array<{ __type?: string; field?: string; op?: string; value?: unknown }>;
  }) => {
    fsMock.getDocsCalls += 1;
    const colPath = target?.colRef?.path || target?.path || '';
    const prefix = colPath ? `${colPath}/` : '';
    const whereFilters = (target?.constraints || []).filter((c) => c?.__type === 'where');
    const matchedDocs: Array<{
      id: string;
      exists: () => boolean;
      data: () => Record<string, unknown>;
    }> = [];

    if (prefix) {
      for (const [docPath, rawData] of fsMock.docs.entries()) {
        if (!docPath.startsWith(prefix)) continue;
        const remainder = docPath.slice(prefix.length);
        if (!remainder || remainder.includes('/')) continue;
        const passes = whereFilters.every((f) => {
          if (f.op === '==' && f.field) {
            return rawData[f.field] === f.value;
          }
          return true;
        });
        if (!passes) continue;
        matchedDocs.push({
          id: remainder,
          exists: () => true,
          data: () => structuredClone(rawData),
        });
      }
    }

    return {
      empty: matchedDocs.length === 0,
      docs: matchedDocs,
    };
  },
  setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
    fsMock.setDocCalls += 1;
    checkSimulatedSetRule(ref.path, data);
    fsMock.docs.set(ref.path, structuredClone(data));
  },
  updateDoc: async (ref: { path: string }, patch: Record<string, unknown>) => {
    const cur = fsMock.docs.get(ref.path) || {};
    fsMock.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
  },
  deleteDoc: async (ref: { path: string }) => {
    fsMock.docs.delete(ref.path);
  },
  runTransaction: async () => undefined,
  writeBatch: () => {
    const ops: Array<() => void> = [];
    const stagedSetChecks: Array<{ path: string; data: Record<string, unknown> }> = [];
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        stagedSetChecks.push({ path: ref.path, data });
        ops.push(() => fsMock.docs.set(ref.path, structuredClone(data)));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        ops.push(() => {
          const cur = fsMock.docs.get(ref.path) || {};
          fsMock.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
        });
      },
      delete: (ref: { path: string }) => {
        ops.push(() => fsMock.docs.delete(ref.path));
      },
      commit: async () => {
        fsMock.batchCommitCalls += 1;
        for (const item of stagedSetChecks) {
          checkSimulatedSetRule(item.path, item.data);
        }
        for (const op of ops) op();
      },
    };
  },
}));

import { db } from '../lib/firebase';
import {
  ensureShopInitialized,
  resetShopInitializationCache,
  SHOP_INIT_CACHE_TTL_MS,
} from './shopService';
import { ensureUsernameStaffLookupIndexes, resetStaffLookupIndexCache } from './staffService';
import { resetStorefrontMetaSyncCache, syncStorefrontMeta } from './websiteOrderService';

const UID = 'owner_uid_1';

function makeStaff(id: string, usernameLower: string): StaffMember {
  return {
    id,
    ownerUid: UID,
    shopId: UID,
    shopCode: 'caremart',
    name: `Staff ${id}`,
    phone: '03001234567',
    username: usernameLower,
    usernameLower,
    authUid: `auth_${id}`,
    role: 'sales_staff',
    isActive: true,
    loginVersion: 1,
    permissions: {
      canAddSales: true,
      canViewStock: true,
      canViewOwnSales: true,
    },
  };
}

describe('P0-4 startup Firestore read reduction', () => {
  beforeEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    fsMock.docs.clear();
    fsMock.resetCounts();
    fsMock.enforceExistingDocSetRule = true;
    resetShopInitializationCache();
    resetStorefrontMetaSyncCache();
    resetStaffLookupIndexCache();
  });

  it('ensureShopInitialized uses a 24-hour TTL, re-verifies after expiry, and preserves bypass flags', async () => {
    expect(SHOP_INIT_CACHE_TTL_MS).toBe(24 * 60 * 60 * 1000);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:00.000Z'));

    fsMock.docs.set('appState/ownerSetup', { ownerUid: UID, initialized: true });
    fsMock.docs.set(`admins/${UID}`, { uid: UID, email: 'owner@caremart.pk', role: 'owner' });
    fsMock.docs.set(`users/${UID}`, { uid: UID, role: 'owner' });
    fsMock.docs.set(`shops/${UID}`, { ownerUid: UID, shopName: 'CareMart' });
    fsMock.docs.set(`shops/${UID}/settings/general`, { ownerUid: UID, shopName: 'CareMart' });

    const fakeUser = {
      uid: UID,
      email: 'owner@caremart.pk',
      displayName: 'Owner',
    } as unknown as User;

    // Cold/first verification -> 5 getDoc reads
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
    expect(fsMock.getDocCalls).toBe(5);
    expect(fsMock.batchCommitCalls).toBe(0);

    // Warm reload just under 24 hours -> 0 getDoc reads
    vi.advanceTimersByTime(24 * 60 * 60 * 1000 - 1000);
    fsMock.resetCounts();
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(0);

    // Explicit forceVerify, shopName, and ownerName still bypass cache even within TTL
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk', { forceVerify: true });
    expect(fsMock.getDocCalls).toBe(5);

    fsMock.resetCounts();
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk', { shopName: 'CareMart' });
    expect(fsMock.getDocCalls).toBe(5);

    fsMock.resetCounts();
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk', { ownerName: 'Owner' });
    expect(fsMock.getDocCalls).toBe(5);

    // Cache hit again before 24h from latest verification, then expires after full 24h
    fsMock.resetCounts();
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
    expect(fsMock.getDocCalls).toBe(0);

    vi.advanceTimersByTime(24 * 60 * 60 * 1000);
    fsMock.resetCounts();
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
    expect(fsMock.getDocCalls).toBe(5);

    // Freshly refreshed cache hits 0 reads again immediately afterward
    fsMock.resetCounts();
    await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
    expect(fsMock.getDocCalls).toBe(0);

    // Changing Firebase databaseId or projectId invalidates cached verification immediately
    const dbMutable = db as unknown as {
      app?: { options?: { projectId?: string } };
      _databaseId?: { projectId?: string; database?: string };
    };
    const origApp = dbMutable.app;
    const origDbId = dbMutable._databaseId;
    try {
      dbMutable.app = { options: { projectId: 'gen-lang-client-new' } };
      dbMutable._databaseId = { projectId: 'gen-lang-client-new', database: 'ai-studio-reprovisioned' };
      fsMock.resetCounts();
      await ensureShopInitialized(fakeUser, 'proof_1', 'owner@caremart.pk');
      expect(fsMock.getDocCalls).toBe(5);
    } finally {
      dbMutable.app = origApp;
      dbMutable._databaseId = origDbId;
    }

    vi.useRealTimers();
  });

  it('syncStorefrontMeta skips getDoc on warm reloads and writes directly only on settings change', async () => {
    const baseSettings: Pick<ShopSettings, 'shopName' | 'phone' | 'address' | 'currency'> = {
      shopName: 'CareMart Store',
      phone: '03001234567',
      address: 'Lahore',
      currency: 'PKR',
    };
    fsMock.docs.set(`shops/${UID}/storefront/meta`, {
      ownerUid: UID,
      ...baseSettings,
    });

    // Fresh browser -> 1 getDoc check, matches remote -> 0 setDoc writes
    await syncStorefrontMeta(UID, baseSettings);
    expect(fsMock.getDocCalls).toBe(1);
    expect(fsMock.setDocCalls).toBe(0);

    // Subsequent reloads with identical settings -> 0 reads, 0 writes
    fsMock.resetCounts();
    await syncStorefrontMeta(UID, baseSettings);
    await syncStorefrontMeta(UID, baseSettings);
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(0);

    // Settings actually change -> writes directly without extra getDoc
    await syncStorefrontMeta(UID, { ...baseSettings, phone: '03219999999' });
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(1);
    expect(fsMock.docs.get(`shops/${UID}/storefront/meta`)?.phone).toBe('03219999999');
  });

  it('ensureUsernameStaffLookupIndexes skips unchanged staff on reloads and checks only new staff', async () => {
    const staff1 = makeStaff('st_1', 'ali');
    const staff2 = makeStaff('st_2', 'sara');
    fsMock.docs.set('staffLookup/u_ali', { ownerUid: UID, staffId: 'st_1', isActive: true });
    fsMock.docs.set('staffLookup/u_sara', { ownerUid: UID, staffId: 'st_2', isActive: true });

    // Cold run -> reads 2 docs
    await ensureUsernameStaffLookupIndexes(UID, [staff1, staff2]);
    expect(fsMock.getDocCalls).toBe(2);
    expect(fsMock.setDocCalls).toBe(0);

    // Warm reload -> 0 reads
    fsMock.resetCounts();
    await ensureUsernameStaffLookupIndexes(UID, [staff1, staff2]);
    expect(fsMock.getDocCalls).toBe(0);

    // Add 1 new staff member missing index -> checks ONLY 1 doc (not all 3) and backfills it
    const staff3 = makeStaff('st_3', 'zain');
    await ensureUsernameStaffLookupIndexes(UID, [staff1, staff2, staff3]);
    expect(fsMock.getDocCalls).toBe(1);
    expect(fsMock.setDocCalls).toBe(1);
    expect(fsMock.docs.has('staffLookup/u_zain')).toBe(true);
  });
});

describe('Shop initialization after browser site data clear & permission-denied regressions', () => {
  const fakeOwnerUser = {
    uid: UID,
    email: 'owner@caremart.pk',
    displayName: 'Hassan Owner',
  } as unknown as User;

  function seedBaseOwnerDocs(overrides?: {
    withSettings?: boolean;
    withStorefront?: boolean;
  }) {
    fsMock.docs.set('appState/ownerSetup', { ownerUid: UID, initialized: true });
    fsMock.docs.set(`admins/${UID}`, {
      uid: UID,
      email: 'owner@caremart.pk',
      role: 'owner',
    });
    fsMock.docs.set(`users/${UID}`, {
      uid: UID,
      email: 'owner@caremart.pk',
      displayName: 'Hassan Owner',
      role: 'owner',
    });
    fsMock.docs.set(`shops/${UID}`, {
      ownerUid: UID,
      shopName: 'Custom CareMart Lahore',
    });
    if (overrides?.withStorefront) {
      fsMock.docs.set(`shops/${UID}/storefront/meta`, {
        ownerUid: UID,
        shopName: 'Custom CareMart Lahore',
        phone: '03001112233',
        address: 'Model Town, Lahore',
        currency: 'PKR',
        updatedAt: { __customTs: 111 },
      });
    }
    if (overrides?.withSettings) {
      fsMock.docs.set(`shops/${UID}/settings/general`, {
        ownerUid: UID,
        shopName: 'Custom CareMart Lahore',
        ownerName: 'Hassan Owner',
        phone: '03001112233',
        address: 'Model Town, Lahore',
        currency: 'PKR',
        createdAt: { __customTs: 100 },
      });
    }
  }

  beforeEach(() => {
    vi.useRealTimers();
    localStorage.clear();
    fsMock.docs.clear();
    fsMock.resetCounts();
    fsMock.enforceExistingDocSetRule = true;
    resetShopInitializationCache();
  });

  it('1-3. clearing localStorage when settings/general is missing preserves existing expenseCategories, categories, and storefront/meta without permission-denied', async () => {
    seedBaseOwnerDocs({ withStorefront: true, withSettings: false });
    const existingCreatedAt = { __origTs: 999 };

    fsMock.docs.set(`shops/${UID}/expenseCategories/exp_rent`, {
      ownerUid: UID,
      name: 'Shop Rent (Main Branch)',
      isDefault: true,
      createdAt: existingCreatedAt,
      updatedAt: existingCreatedAt,
    });
    fsMock.docs.set(`shops/${UID}/categories/cat_baby_care`, {
      ownerUid: UID,
      name: 'Baby & Infant Care (Custom)',
      description: 'Preserved custom description',
      createdAt: existingCreatedAt,
      updatedAt: existingCreatedAt,
    });

    // Simulate clearing site data before logging back in
    localStorage.clear();

    await ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk');

    // Existing customized docs & timestamps were NOT overwritten (no permission-denied on allow update)
    expect(fsMock.docs.get(`shops/${UID}/expenseCategories/exp_rent`)).toMatchObject({
      name: 'Shop Rent (Main Branch)',
      createdAt: existingCreatedAt,
    });
    expect(fsMock.docs.get(`shops/${UID}/categories/cat_baby_care`)).toMatchObject({
      name: 'Baby & Infant Care (Custom)',
      description: 'Preserved custom description',
      createdAt: existingCreatedAt,
    });
    expect(fsMock.docs.get(`shops/${UID}/storefront/meta`)).toMatchObject({
      shopName: 'Custom CareMart Lahore',
      phone: '03001112233',
      address: 'Model Town, Lahore',
    });

    // Missing defaults & settings/general were created cleanly
    expect(fsMock.docs.has(`shops/${UID}/expenseCategories/exp_electricity`)).toBe(true);
    expect(fsMock.docs.has(`shops/${UID}/categories/cat_diapers`)).toBe(true);
    expect(fsMock.docs.has(`shops/${UID}/settings/general`)).toBe(true);
  });

  it('4. clearing localStorage for an initialized shop preserves existing settings/general and completes with zero writes', async () => {
    seedBaseOwnerDocs({ withStorefront: true, withSettings: true });
    localStorage.clear();

    await ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk');

    expect(fsMock.getDocCalls).toBe(5);
    expect(fsMock.setDocCalls).toBe(0);
    expect(fsMock.batchCommitCalls).toBe(0);
    expect(fsMock.docs.get(`shops/${UID}/settings/general`)).toMatchObject({
      shopName: 'Custom CareMart Lahore',
      phone: '03001112233',
    });
  });

  it('5. partial seed state creates only genuinely missing default documents across collections', async () => {
    seedBaseOwnerDocs({ withStorefront: false, withSettings: false });
    const brandTs = { __origBrandTs: 42 };
    fsMock.docs.set(`shops/${UID}/brands/brand_pampers`, {
      ownerUid: UID,
      name: 'Pampers Custom Label',
      categoryIds: ['cat_diapers'],
      isActive: true,
      createdAt: brandTs,
      updatedAt: brandTs,
    });

    await ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk');

    expect(fsMock.docs.get(`shops/${UID}/brands/brand_pampers`)).toMatchObject({
      name: 'Pampers Custom Label',
      createdAt: brandTs,
    });
    expect(fsMock.docs.has(`shops/${UID}/brands/brand_huggies`)).toBe(true);
    expect(fsMock.docs.has(`shops/${UID}/storefront/meta`)).toBe(true);
    expect(fsMock.docs.has(`shops/${UID}/settings/general`)).toBe(true);
  });

  it('6. invalid or mismatched primary owner authorization fails safely without bypassing or overwriting admins/{uid}', async () => {
    fsMock.docs.set('appState/ownerSetup', { ownerUid: UID, initialized: true });
    fsMock.docs.set(`admins/${UID}`, {
      uid: UID,
      email: 'other-owner@caremart.pk',
      role: 'owner',
    });

    await expect(
      ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk')
    ).rejects.toThrow(/Owner authorization record/i);

    // Did not overwrite admins/{uid}, did not create shop/settings, and did not cache verification
    expect(fsMock.docs.get(`admins/${UID}`)?.email).toBe('other-owner@caremart.pk');
    expect(fsMock.docs.has(`shops/${UID}/settings/general`)).toBe(false);
    expect(localStorage.getItem(`cm_shop_init_verified_v1_${UID}_${UID}`)).toBeNull();

    // Also test wrong role on admins/{uid}
    fsMock.docs.set(`admins/${UID}`, {
      uid: UID,
      email: 'owner@caremart.pk',
      role: 'staff',
    });
    await expect(
      ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk')
    ).rejects.toThrow(/Owner authorization record/i);
    expect(localStorage.getItem(`cm_shop_init_verified_v1_${UID}_${UID}`)).toBeNull();
  });

  it('7. missing or wrong ownerUid on existing shops/{uid}, settings/general, or storefront/meta fails cleanly without auto-repairing', async () => {
    seedBaseOwnerDocs({ withStorefront: false, withSettings: false });
    fsMock.docs.set(`shops/${UID}`, {
      ownerUid: 'wrong_uid_999',
      shopName: 'Foreign Shop',
    });

    await expect(
      ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk')
    ).rejects.toThrow(/shops\/owner_uid_1.*mismatched ownerUid/i);
    expect(fsMock.docs.get(`shops/${UID}`)?.ownerUid).toBe('wrong_uid_999');
    expect(localStorage.getItem(`cm_shop_init_verified_v1_${UID}_${UID}`)).toBeNull();

    // Valid shop, wrong ownerUid on existing storefront/meta
    seedBaseOwnerDocs({ withStorefront: false, withSettings: false });
    fsMock.docs.set(`shops/${UID}/storefront/meta`, {
      ownerUid: 'wrong_uid_999',
      shopName: 'Foreign Storefront',
    });

    await expect(
      ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk')
    ).rejects.toThrow(/storefront\/meta.*mismatched ownerUid/i);
    expect(fsMock.docs.get(`shops/${UID}/storefront/meta`)?.ownerUid).toBe('wrong_uid_999');
    expect(fsMock.docs.has(`shops/${UID}/settings/general`)).toBe(false);
    expect(localStorage.getItem(`cm_shop_init_verified_v1_${UID}_${UID}`)).toBeNull();
  });

  it('8. failed subcollection batch reports accurate target path and error code, never blames settings/general, omits ownerProof, and never marks cache verified', async () => {
    seedBaseOwnerDocs({ withStorefront: true, withSettings: false });
    fsMock.failOnWritePathPrefix = `shops/${UID}/expenseCategories`;
    const secretProof = 'super_secret_owner_proof_token_987654';

    await expect(
      ensureShopInitialized(fakeOwnerUser, secretProof, 'owner@caremart.pk')
    ).rejects.toMatchObject({
      code: 'permission-denied',
    });

    expect(fsMock.errorReports).toHaveLength(1);
    expect(fsMock.errorReports[0]).toMatchObject({
      operationType: 'create',
      code: 'permission-denied',
      path: `shops/${UID}/expenseCategories`,
    });
    expect(fsMock.errorReports[0].path).not.toContain('settings/general');
    expect(fsMock.errorReports[0].message).toContain('permission-denied');
    expect(fsMock.errorReports[0].message).toContain('Missing or insufficient permissions.');
    expect(fsMock.errorReports[0].message).not.toContain(secretProof);
    expect(localStorage.getItem(`cm_shop_init_verified_v1_${UID}_${UID}`)).toBeNull();
  });

  it('9. repeated ensureShopInitialized runs remain idempotent and gracefully handle unavailable localStorage', async () => {
    seedBaseOwnerDocs({ withStorefront: false, withSettings: false });

    await ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk');
    const customUpdatedTs = { __updatedAfterEdit: 777 };
    const existingRent = fsMock.docs.get(`shops/${UID}/expenseCategories/exp_rent`)!;
    fsMock.docs.set(`shops/${UID}/expenseCategories/exp_rent`, {
      ...existingRent,
      name: 'Renamed Rent Expense',
      updatedAt: customUpdatedTs,
    });

    // Clear cache and force re-run
    localStorage.clear();
    await ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk', {
      forceVerify: true,
    });
    expect(fsMock.docs.get(`shops/${UID}/expenseCategories/exp_rent`)).toMatchObject({
      name: 'Renamed Rent Expense',
      updatedAt: customUpdatedTs,
    });

    // Simulate unavailable localStorage throwing SecurityError
    const getItemSpy = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError: storage disabled');
    });
    const setItemSpy = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('SecurityError: storage disabled');
    });
    try {
      await expect(
        ensureShopInitialized(fakeOwnerUser, 'proof_secret_abc123', 'owner@caremart.pk')
      ).resolves.toBeUndefined();
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});

