import { describe, expect, it, vi } from 'vitest';

const getDocFromServerMock = vi.hoisted(() => vi.fn(async () => ({ exists: () => false })));
const initializeFirestoreMock = vi.hoisted(() =>
  vi.fn((_app: unknown, _settings?: Record<string, unknown>, _dbId?: string) => ({
    type: 'firestore',
  }))
);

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
  initializeFirestore: initializeFirestoreMock,
  persistentLocalCache: () => ({}),
  persistentMultipleTabManager: () => ({}),
}));

describe('firebase initialization (P0-3 & long-polling transport)', () => {
  it('initializes Firestore with experimentalForceLongPolling and does NOT auto-run getDocFromServer("test/connection") on import', async () => {
    const mod = await import('./firebase');
    expect(initializeFirestoreMock).toHaveBeenCalledTimes(1);
    const settings = initializeFirestoreMock.mock.calls[0]?.[1];
    expect(settings?.experimentalForceLongPolling).toBe(true);
    expect(settings?.experimentalAutoDetectLongPolling).toBeUndefined();
    expect(getDocFromServerMock).not.toHaveBeenCalled();

    // Still exported as an explicit manual debug helper
    expect(typeof mod.testConnection).toBe('function');
    await mod.testConnection();
    expect(getDocFromServerMock).toHaveBeenCalledTimes(1);
  });
});
