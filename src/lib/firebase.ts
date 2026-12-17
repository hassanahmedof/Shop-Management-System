import { getApp, getApps, initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider } from 'firebase/auth';
import {
  disableNetwork,
  doc,
  enableNetwork,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
} from 'firebase/firestore';
import {
  isNetworkConnectionError,
  isPermissionDeniedError,
  isQuotaExhaustedError,
  NETWORK_ERROR_USER_MESSAGE,
  PERMISSION_DENIED_USER_MESSAGE,
  QUOTA_EXHAUSTED_USER_MESSAGE,
} from '../utils/userErrorMessage';

interface FirebaseWebConfig {
  projectId: string;
  appId: string;
  apiKey: string;
  authDomain: string;
  firestoreDatabaseId?: string;
  storageBucket?: string;
  messagingSenderId?: string;
  measurementId?: string;
}

const localFirebaseModules = import.meta.glob<
  FirebaseWebConfig & { default?: FirebaseWebConfig }
>('../../firebase-applet-config.json', { eager: true });

function cleanEnvValue(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/^["']+|["']+$/g, '').trim();
}

function resolveFirebaseConfig(): FirebaseWebConfig {
  const firstMod = Object.values(localFirebaseModules)[0];
  const fileConfig = firstMod ? firstMod.default ?? firstMod : undefined;

  const projectId =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_PROJECT_ID) ||
    cleanEnvValue(fileConfig?.projectId) ||
    '';
  const apiKey =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_API_KEY) ||
    cleanEnvValue(fileConfig?.apiKey) ||
    '';
  const authDomain =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_AUTH_DOMAIN) ||
    cleanEnvValue(fileConfig?.authDomain) ||
    (projectId ? `${projectId}.firebaseapp.com` : '');
  const appId =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_APP_ID) ||
    cleanEnvValue(fileConfig?.appId) ||
    '';
  const firestoreDatabaseId =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_DATABASE_ID) ||
    cleanEnvValue(fileConfig?.firestoreDatabaseId) ||
    '(default)';
  const storageBucket =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_STORAGE_BUCKET) ||
    cleanEnvValue(fileConfig?.storageBucket) ||
    undefined;
  const messagingSenderId =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID) ||
    cleanEnvValue(fileConfig?.messagingSenderId) ||
    undefined;
  const measurementId =
    cleanEnvValue(import.meta.env.VITE_FIREBASE_MEASUREMENT_ID) ||
    cleanEnvValue(fileConfig?.measurementId) ||
    undefined;

  return {
    projectId,
    appId,
    apiKey,
    authDomain,
    firestoreDatabaseId,
    ...(storageBucket ? { storageBucket } : {}),
    ...(messagingSenderId ? { messagingSenderId } : {}),
    ...(measurementId ? { measurementId } : {}),
  };
}

const FIRESTORE_OFFLINE_GUARD_KEY = '__caremartFirestoreOfflineConsoleGuard';
const FIRESTORE_NETWORK_LIFECYCLE_KEY = '__caremartFirestoreNetworkLifecycle';

export function isTransientFirestoreOfflineNotice(args: unknown[]): boolean {
  const text = args
    .map((arg) => (typeof arg === 'string' ? arg : arg instanceof Error ? arg.message : ''))
    .filter(Boolean)
    .join(' ');
  return (
    text.includes('@firebase/firestore') &&
    text.includes('Could not reach Cloud Firestore backend') &&
    text.includes('The client will operate in offline mode until it is able to successfully connect to the backend')
  );
}

export function installFirestoreTransientOfflineNoticeGuard(): void {
  if (typeof window === 'undefined' || typeof console === 'undefined') return;
  const g = globalThis as Record<string, unknown>;
  if (g[FIRESTORE_OFFLINE_GUARD_KEY]) return;
  g[FIRESTORE_OFFLINE_GUARD_KEY] = true;

  const originalError = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    if (isTransientFirestoreOfflineNotice(args)) {
      console.warn(...args);
      return;
    }
    originalError(...args);
  };
}

installFirestoreTransientOfflineNoticeGuard();

const firebaseConfig = resolveFirebaseConfig();

const app = getApps().some((a) => a.name === '[DEFAULT]') ? getApp() : initializeApp(firebaseConfig);
const firestoreDatabaseId = firebaseConfig.firestoreDatabaseId || '(default)';

function initDb() {
  try {
    return initializeFirestore(
      app,
      {
        experimentalAutoDetectLongPolling: true,
        localCache: persistentLocalCache({
          tabManager: persistentMultipleTabManager(),
        }),
      },
      firestoreDatabaseId
    );
  } catch {
    try {
      return initializeFirestore(
        app,
        { experimentalAutoDetectLongPolling: true },
        firestoreDatabaseId
      );
    } catch {
      return getFirestore(app, firestoreDatabaseId);
    }
  }
}

export const db = initDb();
export const auth = getAuth(app);

function setupFirestoreNetworkLifecycle(): void {
  if (typeof window === 'undefined' || typeof navigator === 'undefined') return;
  if (typeof disableNetwork !== 'function' || typeof enableNetwork !== 'function') return;

  const g = globalThis as Record<string, unknown>;
  if (g[FIRESTORE_NETWORK_LIFECYCLE_KEY]) return;
  g[FIRESTORE_NETWORK_LIFECYCLE_KEY] = true;

  let disabledByBrowserOffline = false;

  const syncOffline = () => {
    disabledByBrowserOffline = true;
    void Promise.resolve(disableNetwork(db)).catch(() => undefined);
  };

  const syncOnline = () => {
    disabledByBrowserOffline = false;
    void Promise.resolve(enableNetwork(db)).catch(() => undefined);
  };

  if (navigator.onLine === false) {
    syncOffline();
  }

  window.addEventListener('offline', syncOffline);
  window.addEventListener('online', syncOnline);
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && navigator.onLine !== false && disabledByBrowserOffline) {
        syncOnline();
      }
    });
  }
}

setupFirestoreNetworkLifecycle();

// Primary Owner sign-in provider: keep standard identity scopes ONLY so accounts in
// Google's Advanced Protection Program are not blocked at login by sensitive Workspace scopes.
export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: 'select_account' });

// Optional browser OAuth provider specifically for requesting Google Sheets access when desired.
export const googleSheetsAuthProvider = new GoogleAuthProvider();
googleSheetsAuthProvider.addScope('https://www.googleapis.com/auth/spreadsheets');
googleSheetsAuthProvider.setCustomParameters({ prompt: 'consent select_account' });

export function getStaffProvisionAuth() {
  const existing = getApps().find((a) => a.name === 'StaffProvisioner');
  const secondaryApp = existing || initializeApp(firebaseConfig, 'StaffProvisioner');
  return getAuth(secondaryApp);
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

function toSafeFirestoreUserErrorMessage(error: unknown, fallbackMessage?: string): string {
  if (isQuotaExhaustedError(error) || (fallbackMessage && isQuotaExhaustedError(fallbackMessage))) {
    return QUOTA_EXHAUSTED_USER_MESSAGE;
  }
  if (isPermissionDeniedError(error) || (fallbackMessage && isPermissionDeniedError(fallbackMessage))) {
    return PERMISSION_DENIED_USER_MESSAGE;
  }
  if (isNetworkConnectionError(error) || (fallbackMessage && isNetworkConnectionError(fallbackMessage))) {
    return NETWORK_ERROR_USER_MESSAGE;
  }

  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code?: unknown }).code || '').toLowerCase()
      : '';
  const msg = `${error instanceof Error ? error.message : typeof error === 'string' ? error : ''} ${fallbackMessage || ''}`.toLowerCase();

  if (code.includes('resource-exhausted') || msg.includes('quota exceeded') || msg.includes('429')) {
    return QUOTA_EXHAUSTED_USER_MESSAGE;
  }
  if (code.includes('permission-denied') || msg.includes('missing or insufficient permissions') || code.includes('403')) {
    return PERMISSION_DENIED_USER_MESSAGE;
  }
  if (
    code.includes('unavailable') ||
    code.includes('aborted') ||
    msg.includes('unavailable') ||
    msg.includes('aborted') ||
    msg.includes('network') ||
    msg.includes('connection')
  ) {
    return NETWORK_ERROR_USER_MESSAGE;
  }

  return 'Firestore operation failed. Please try again.';
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const rawErrorMessage =
    error instanceof Error
      ? error.message
      : typeof error === 'string'
        ? error
        : typeof error === 'object' && error !== null && 'message' in error && (error as { message?: unknown }).message
          ? String((error as { message?: unknown }).message)
          : String(error);

  const errInfo: FirestoreErrorInfo = {
    error: rawErrorMessage,
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error: ', JSON.stringify(errInfo));
  throw new Error(toSafeFirestoreUserErrorMessage(error, errInfo.error));
}

// Explicit manual debug helper only (not auto-run on module load)
export async function testConnection(): Promise<void> {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration. Firestore client is offline.');
    }
  }
}
