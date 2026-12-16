import { describe, expect, it, vi } from 'vitest';

const disableNetworkMock = vi.hoisted(() => vi.fn(async () => undefined));
const enableNetworkMock = vi.hoisted(() => vi.fn(async () => undefined));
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
  disableNetwork: disableNetworkMock,
  doc: (_db: unknown, ...segments: string[]) => ({ path: segments.join('/') }),
  enableNetwork: enableNetworkMock,
  getDocFromServer: getDocFromServerMock,
  getFirestore: () => ({ type: 'firestore' }),
  initializeFirestore: initializeFirestoreMock,
  persistentLocalCache: () => ({}),
  persistentMultipleTabManager: () => ({}),
}));

describe('firebase initialization (P0-3, auto-detect long-polling transport & offline lifecycle)', () => {
  it('initializes Firestore with experimentalAutoDetectLongPolling and does NOT auto-run getDocFromServer("test/connection") on import', async () => {
    const mod = await import('./firebase');
    expect(initializeFirestoreMock).toHaveBeenCalledTimes(1);
    const settings = initializeFirestoreMock.mock.calls[0]?.[1];
    expect(settings?.experimentalAutoDetectLongPolling).toBe(true);
    expect(settings?.experimentalForceLongPolling).toBeUndefined();
    expect(settings?.localCache).toBeDefined();
    expect(getDocFromServerMock).not.toHaveBeenCalled();

    // Still exported as an explicit manual debug helper
    expect(typeof mod.testConnection).toBe('function');
    await mod.testConnection();
    expect(getDocFromServerMock).toHaveBeenCalledTimes(1);
  });

  it('downgrades only the transient Firestore offline-fallback notice to console.warn while preserving real console.error logs', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const errSpy = vi.fn();
    const originalErr = console.error;
    delete (globalThis as Record<string, unknown>).__caremartFirestoreOfflineConsoleGuard;
    console.error = errSpy;

    try {
      const mod = await import('./firebase');
      mod.installFirestoreTransientOfflineNoticeGuard();

      console.error(
        '[2026-12-03T08:48:48.242Z]  @firebase/firestore:',
        'Firestore (13.4.0): Could not reach Cloud Firestore backend. Backend didn\'t respond within 10 seconds.\nThis typically indicates that your device does not have a healthy Internet connection at the moment. The client will operate in offline mode until it is able to successfully connect to the backend.'
      );
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(errSpy).not.toHaveBeenCalled();

      // Real permission / application errors must still go to console.error
      console.error('Firestore Error: {"error":"Missing or insufficient permissions."}');
      expect(errSpy).toHaveBeenCalledTimes(1);
    } finally {
      console.error = originalErr;
      warnSpy.mockRestore();
    }
  });

  it('syncs Firestore network state with browser offline and online events', async () => {
    await import('./firebase');
    disableNetworkMock.mockClear();
    enableNetworkMock.mockClear();

    window.dispatchEvent(new Event('offline'));
    expect(disableNetworkMock).toHaveBeenCalledTimes(1);

    window.dispatchEvent(new Event('online'));
    expect(enableNetworkMock).toHaveBeenCalledTimes(1);
  });
});
