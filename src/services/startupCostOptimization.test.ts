import type { User } from 'firebase/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ShopSettings, StaffMember } from '../types/shop';

const fsMock = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  getDocCalls: 0,
  setDocCalls: 0,
  batchCommitCalls: 0,
  resetCounts() {
    this.getDocCalls = 0;
    this.setDocCalls = 0;
    this.batchCommitCalls = 0;
  },
}));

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
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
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
  where: () => ({}),
  limit: () => ({}),
  query: () => ({}),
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
  getDocs: async () => ({ empty: true, docs: [] }),
  setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
    fsMock.setDocCalls += 1;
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
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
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
        for (const op of ops) op();
      },
    };
  },
}));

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
    resetShopInitializationCache();
    resetStorefrontMetaSyncCache();
    resetStaffLookupIndexCache();
  });

  it('ensureShopInitialized uses a 24-hour TTL, re-verifies after expiry, and preserves bypass flags', async () => {
    expect(SHOP_INIT_CACHE_TTL_MS).toBe(24 * 60 * 60 * 1000);

    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-04-01T00:00:00.000Z'));

    fsMock.docs.set('appState/ownerSetup', { ownerUid: UID, initialized: true });
    fsMock.docs.set(`admins/${UID}`, { uid: UID, role: 'owner' });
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
