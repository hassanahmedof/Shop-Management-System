import { act, render, waitFor } from '@testing-library/react';
import type { User } from 'firebase/auth';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  authCallback: null as ((user: User | null) => Promise<void> | void) | null,
  onSnapshotCalls: [] as Array<{
    path: string;
    onNext: (snap: { exists: () => boolean; data: () => Record<string, unknown> }) => void;
    unsub: ReturnType<typeof vi.fn>;
  }>,
  currentUser: null as User | null,
  signOutMock: vi.fn(async () => undefined),
  fetchMock: vi.fn(),
}));

vi.mock('../lib/firebase', () => ({
  auth: {
    get currentUser() {
      return state.currentUser;
    },
  },
  db: { __mockDb: true },
  googleAuthProvider: {},
  googleSheetsAuthProvider: {},
}));

vi.mock('firebase/auth', () => ({
  createUserWithEmailAndPassword: vi.fn(),
  GoogleAuthProvider: { credentialFromResult: vi.fn() },
  onAuthStateChanged: vi.fn((_auth: unknown, cb: (user: User | null) => void) => {
    state.authCallback = cb;
    return vi.fn();
  }),
  reauthenticateWithPopup: vi.fn(),
  sendPasswordResetEmail: vi.fn(),
  signInWithEmailAndPassword: vi.fn(),
  signInWithPopup: vi.fn(),
  signOut: () => state.signOutMock(),
  updateProfile: vi.fn(),
}));

vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, ...segments: string[]) => ({
    __type: 'doc',
    path: segments.join('/'),
  }),
  getDoc: vi.fn(),
  onSnapshot: vi.fn(
    (
      ref: { path: string },
      onNext: (snap: { exists: () => boolean; data: () => Record<string, unknown> }) => void
    ) => {
      const unsub = vi.fn();
      state.onSnapshotCalls.push({ path: ref.path, onNext, unsub });
      return unsub;
    }
  ),
}));

vi.mock('../services/shopInitService', () => ({
  ensureShopInitialized: vi.fn(async () => undefined),
  recordOwnerLoginAudit: vi.fn(async () => undefined),
}));

vi.mock('../services/staffService', () => ({
  lookupStaffLogin: vi.fn(),
  recordStaffLoginAudit: vi.fn(async () => undefined),
}));

vi.mock('../services/adminService', () => ({
  lookupAdminLogin: vi.fn(),
}));

vi.mock('../services/offlineSyncService', () => ({
  clearCachedStaffSession: vi.fn(),
  isNetworkOrOfflineError: () => false,
  loadCachedStaffSession: () => null,
  saveCachedStaffSession: vi.fn(),
}));

import { AuthProvider, useAuth } from './AuthContext';

let latestAuth: ReturnType<typeof useAuth> | null = null;

function Harness() {
  latestAuth = useAuth();
  return (
    <div data-testid="state">
      {latestAuth.sessionRole || 'none'}|{latestAuth.shopId || 'none'}|{latestAuth.authError || 'ok'}
    </div>
  );
}

describe('AuthContext adminAuthMap listener stability & revocation', () => {
  beforeEach(() => {
    latestAuth = null;
    state.authCallback = null;
    state.onSnapshotCalls = [];
    state.currentUser = null;
    state.signOutMock.mockClear();
    state.fetchMock.mockReset();
    state.fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/owner-setup-status') {
        return { ok: true, status: 200, json: async () => ({ setupCompleted: true }) };
      }
      if (url === '/api/auth/verify-owner') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            authorized: true,
            role: 'owner',
            shopId: 'primary_owner_uid',
            email: 'admin1@caremart.pk',
            ownerProof: 'proof_hash',
          }),
        };
      }
      if (url === '/api/auth/logout') {
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      }
      return { ok: false, status: 404, json: async () => ({}) };
    });
    vi.stubGlobal('fetch', state.fetchMock);
  });

  it('subscribes to adminAuthMap/{uid} once without resubscribing across unrelated state updates, and revokes immediately when deactivated or deleted', async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>
    );

    const addedAdminUser = {
      uid: 'added_admin_uid',
      email: 'admin1@caremart.pk',
      providerData: [{ providerId: 'password' }],
      getIdToken: async () => 'id_token_admin',
    } as unknown as User;
    state.currentUser = addedAdminUser;

    await act(async () => {
      await state.authCallback?.(addedAdminUser);
    });

    await waitFor(() => {
      expect(latestAuth?.sessionRole).toBe('owner');
      expect(latestAuth?.shopId).toBe('primary_owner_uid');
    });

    const initialSubscriptions = state.onSnapshotCalls.filter(
      (c) => c.path === 'adminAuthMap/added_admin_uid'
    );
    expect(initialSubscriptions).toHaveLength(1);
    expect(initialSubscriptions[0].unsub).not.toHaveBeenCalled();

    // Trigger unrelated AuthProvider re-renders (setup status refresh + clearAuthError)
    await act(async () => {
      await latestAuth?.refreshOwnerSetupStatus();
      latestAuth?.clearAuthError();
    });

    const afterRerenderSubscriptions = state.onSnapshotCalls.filter(
      (c) => c.path === 'adminAuthMap/added_admin_uid'
    );
    expect(afterRerenderSubscriptions).toHaveLength(1);
    expect(initialSubscriptions[0].unsub).not.toHaveBeenCalled();

    // Active snapshot keeps access intact
    await act(async () => {
      initialSubscriptions[0].onNext({
        exists: () => true,
        data: () => ({ isActive: true, shopId: 'primary_owner_uid' }),
      });
    });
    expect(state.signOutMock).not.toHaveBeenCalled();
    expect(latestAuth?.sessionRole).toBe('owner');

    // Immediate revocation when adminAuthMap becomes inactive
    await act(async () => {
      initialSubscriptions[0].onNext({
        exists: () => true,
        data: () => ({ isActive: false, shopId: 'primary_owner_uid' }),
      });
    });

    await waitFor(() => {
      expect(state.signOutMock).toHaveBeenCalledTimes(1);
      expect(latestAuth?.sessionRole).toBeNull();
      expect(latestAuth?.shopReady).toBe(false);
      expect(latestAuth?.authError).toMatch(/deactivated/i);
    });
  });

  it('revokes added admin access immediately when adminAuthMap/{uid} document is deleted and skips listener for primary owner', async () => {
    render(
      <AuthProvider>
        <Harness />
      </AuthProvider>
    );

    // 1. Primary owner (uid === shopId) must not open adminAuthMap listener
    state.fetchMock.mockImplementation(async (url: string) => {
      if (url === '/api/auth/verify-owner') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            authorized: true,
            role: 'owner',
            shopId: 'primary_owner_uid',
            email: 'owner@caremart.pk',
            ownerProof: 'proof_hash',
          }),
        };
      }
      return { ok: true, status: 200, json: async () => ({ setupCompleted: true }) };
    });

    const primaryOwner = {
      uid: 'primary_owner_uid',
      email: 'owner@caremart.pk',
      providerData: [{ providerId: 'password' }],
      getIdToken: async () => 'id_token_owner',
    } as unknown as User;
    state.currentUser = primaryOwner;

    await act(async () => {
      await state.authCallback?.(primaryOwner);
    });

    await waitFor(() => expect(latestAuth?.shopReady).toBe(true));
    expect(state.onSnapshotCalls.filter((c) => c.path.startsWith('adminAuthMap/'))).toHaveLength(0);

    // 2. Added admin with deleted adminAuthMap doc is revoked immediately
    const addedAdmin = {
      uid: 'added_admin_2',
      email: 'admin2@caremart.pk',
      providerData: [{ providerId: 'password' }],
      getIdToken: async () => 'id_token_admin_2',
    } as unknown as User;
    state.currentUser = addedAdmin;

    await act(async () => {
      await state.authCallback?.(addedAdmin);
    });

    await waitFor(() => {
      expect(state.onSnapshotCalls.filter((c) => c.path === 'adminAuthMap/added_admin_2')).toHaveLength(1);
    });
    const sub = state.onSnapshotCalls.find((c) => c.path === 'adminAuthMap/added_admin_2')!;
    await act(async () => {
      sub.onNext({
        exists: () => false,
        data: () => ({}),
      });
    });

    await waitFor(() => {
      expect(state.signOutMock).toHaveBeenCalledTimes(1);
      expect(latestAuth?.authError).toMatch(/revoked|password was reset/i);
    });
  });
});
