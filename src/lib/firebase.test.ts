import { describe, expect, it, vi } from 'vitest';

const getDocFromServerMock = vi.hoisted(() => vi.fn(async () => ({ exists: () => false })));

vi.mock('firebase/app', () => ({
  getApp: () => ({ name: '[DEFAULT]' }),
  getApps: () => [],
  initializeApp: () => ({ name: '[DEFAULT]' }),
}));

vi.mock('firebase/auth', () => ({
  getAuth: () => ({ currentUser: null }),
  GoogleAuthProvider: class {
    addScope() {}
    setCustomParameters() {}
  },
}));

vi.mock('firebase/firestore', () => ({
  doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
  getDocFromServer: getDocFromServerMock,
  getFirestore: () => ({ type: 'firestore' }),
  initializeFirestore: () => ({ type: 'firestore' }),
  persistentLocalCache: () => ({}),
  persistentMultipleTabManager: () => ({}),
}));

describe('firebase initialization (P0-3)', () => {
  it('does NOT run getDocFromServer("test/connection") automatically on module import', async () => {
    const mod = await import('./firebase');
    expect(getDocFromServerMock).not.toHaveBeenCalled();

    // Still exported as an explicit manual debug helper
    expect(typeof mod.testConnection).toBe('function');
    await mod.testConnection();
    expect(getDocFromServerMock).toHaveBeenCalledTimes(1);
  });
});
