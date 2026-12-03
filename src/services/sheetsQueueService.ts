import {
  collection,
  deleteDoc,
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import { isNetworkOrOfflineError } from './offlineSyncService';
import type { GoogleSheetsIntegration, SheetsSyncJob } from '../types/shop';

const INTEGRATION_DOC_ID = 'googleSheets';

function clip(val: string, maxLen: number): string {
  return val.trim().slice(0, maxLen);
}

function isNotFoundFirestoreError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return false;
  const code = 'code' in err ? String((err as { code?: unknown }).code || '') : '';
  const msg = 'message' in err ? String((err as { message?: unknown }).message || '') : '';
  return code === 'not-found' || code.endsWith('/not-found') || msg.toLowerCase().includes('no document to update');
}

function sameStringArray(a: readonly string[] | undefined, b: readonly string[]): boolean {
  if (!Array.isArray(a) || a.length !== b.length) return false;
  for (let i = 0; i < b.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

export interface IntegrationDocPatch {
  spreadsheetId: string;
  spreadsheetUrl: string;
  spreadsheetTitle: string;
  autoSyncEnabled: boolean;
  connectionState: GoogleSheetsIntegration['connectionState'];
  lastSyncAt: string;
  lastSyncStatus: GoogleSheetsIntegration['lastSyncStatus'];
  lastError: string;
  syncedRecordCount: number;
}

function normalizeIntegrationPatch(
  initial?: Partial<IntegrationDocPatch>
): Partial<IntegrationDocPatch> {
  const patch: Partial<IntegrationDocPatch> = {};
  if (!initial) return patch;
  if (initial.spreadsheetId !== undefined) {
    patch.spreadsheetId = clip(initial.spreadsheetId, 180);
  }
  if (initial.spreadsheetUrl !== undefined) {
    patch.spreadsheetUrl = clip(initial.spreadsheetUrl, 350);
  }
  if (initial.spreadsheetTitle !== undefined) {
    patch.spreadsheetTitle = clip(initial.spreadsheetTitle, 180);
  }
  if (initial.autoSyncEnabled !== undefined) {
    patch.autoSyncEnabled = initial.autoSyncEnabled;
  }
  if (initial.connectionState !== undefined) {
    patch.connectionState = initial.connectionState;
  }
  if (initial.lastSyncAt !== undefined) {
    patch.lastSyncAt = clip(initial.lastSyncAt, 64);
  }
  if (initial.lastSyncStatus !== undefined) {
    patch.lastSyncStatus = initial.lastSyncStatus;
  }
  if (initial.lastError !== undefined) {
    patch.lastError = clip(initial.lastError, 500);
  }
  if (initial.syncedRecordCount !== undefined) {
    patch.syncedRecordCount = Math.max(0, initial.syncedRecordCount);
  }
  return patch;
}

function integrationMatchesPatch(
  existing: Partial<GoogleSheetsIntegration> | Record<string, unknown>,
  patch: Partial<IntegrationDocPatch>
): boolean {
  const entries = Object.entries(patch) as Array<[keyof IntegrationDocPatch, unknown]>;
  for (const [key, nextVal] of entries) {
    if (existing[key] !== nextVal) {
      return false;
    }
  }
  return true;
}

function buildNewIntegrationPayload(
  uid: string,
  initial?: Partial<IntegrationDocPatch>
): Record<string, unknown> {
  return {
    ownerUid: uid,
    spreadsheetId: clip(initial?.spreadsheetId ?? '', 180),
    spreadsheetUrl: clip(initial?.spreadsheetUrl ?? '', 350),
    spreadsheetTitle: clip(
      initial?.spreadsheetTitle ?? 'CareMart Shop Manager – Business Records',
      180
    ),
    autoSyncEnabled: initial?.autoSyncEnabled ?? true,
    connectionState: initial?.connectionState ?? 'disconnected',
    lastSyncAt: clip(initial?.lastSyncAt ?? '', 64),
    lastSyncStatus: initial?.lastSyncStatus ?? 'idle',
    lastError: clip(initial?.lastError ?? '', 500),
    syncedRecordCount: Math.max(0, initial?.syncedRecordCount ?? 0),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

export async function ensureIntegrationDoc(
  uid: string,
  initial?: Partial<IntegrationDocPatch>,
  options?: { knownIntegration?: GoogleSheetsIntegration | null }
): Promise<void> {
  const path = `shops/${uid}/integrations/${INTEGRATION_DOC_ID}`;
  const ref = doc(db, 'shops', uid, 'integrations', INTEGRATION_DOC_ID);
  const normalizedPatch = normalizeIntegrationPatch(initial);

  const createIntegrationDoc = async () => {
    try {
      await setDoc(ref, buildNewIntegrationPayload(uid, initial));
    } catch (err) {
      if (isNetworkOrOfflineError(err)) return;
      handleFirestoreError(err, OperationType.CREATE, path);
    }
  };

  // Fast path: live onSnapshot already tells us whether integrations/googleSheets exists and its current fields
  if (options && 'knownIntegration' in options && options.knownIntegration !== undefined) {
    if (options.knownIntegration === null) {
      await createIntegrationDoc();
      return;
    }

    if (
      Object.keys(normalizedPatch).length === 0 ||
      integrationMatchesPatch(options.knownIntegration, normalizedPatch)
    ) {
      return;
    }

    try {
      await updateDoc(ref, {
        ...normalizedPatch,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      if (isNetworkOrOfflineError(err)) return;
      if (isNotFoundFirestoreError(err)) {
        await createIntegrationDoc();
        return;
      }
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
    return;
  }

  let snap;
  try {
    snap = await getDoc(ref);
  } catch (err) {
    if (isNetworkOrOfflineError(err)) return;
    handleFirestoreError(err, OperationType.GET, path);
  }

  if (!snap.exists()) {
    await createIntegrationDoc();
    return;
  }

  if (Object.keys(normalizedPatch).length > 0) {
    const existingData = snap.data() as Record<string, unknown> | undefined;
    if (existingData && integrationMatchesPatch(existingData, normalizedPatch)) {
      return;
    }
    try {
      await updateDoc(ref, {
        ...normalizedPatch,
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      if (isNetworkOrOfflineError(err)) return;
      handleFirestoreError(err, OperationType.UPDATE, path);
    }
  }
}

export async function enqueueOrUpdateSyncJob(
  uid: string,
  job: {
    id?: string;
    jobType: SheetsSyncJob['jobType'];
    targetSheets: string[];
    recordCount: number;
    status: SheetsSyncJob['status'];
    retryCount: number;
    lastError: string;
    summary: string;
  },
  options?: { knownExisting?: SheetsSyncJob | null }
): Promise<string> {
  const safeSheets = job.targetSheets.slice(0, 20);
  if (safeSheets.length === 0) {
    safeSheets.push('Daily Summary');
  }
  const normalizedPayload = {
    jobType: job.jobType,
    targetSheets: safeSheets,
    recordCount: Math.max(0, Math.round(job.recordCount)),
    status: job.status,
    retryCount: Math.max(0, Math.round(job.retryCount)),
    lastError: clip(job.lastError, 500),
    summary: clip(job.summary, 300),
  };

  const syncJobMatchesExisting = (existing: Partial<SheetsSyncJob> | Record<string, unknown>) =>
    existing.jobType === normalizedPayload.jobType &&
    existing.recordCount === normalizedPayload.recordCount &&
    existing.status === normalizedPayload.status &&
    existing.retryCount === normalizedPayload.retryCount &&
    existing.lastError === normalizedPayload.lastError &&
    existing.summary === normalizedPayload.summary &&
    sameStringArray(existing.targetSheets as string[] | undefined, normalizedPayload.targetSheets);

  const createSyncJobDoc = async (targetRef: ReturnType<typeof doc>, writePath: string) => {
    try {
      await setDoc(targetRef, {
        ownerUid: uid,
        ...normalizedPayload,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      if (isNetworkOrOfflineError(err)) return targetRef.id;
      handleFirestoreError(err, OperationType.CREATE, writePath);
    }
    return targetRef.id;
  };

  if (job.id) {
    const path = `shops/${uid}/sheetsSyncQueue/${job.id}`;
    const ref = doc(db, 'shops', uid, 'sheetsSyncQueue', job.id);

    // Fast path: use live-subscribed queueJobs state to avoid redundant getDoc and duplicate writes
    if (options && 'knownExisting' in options && options.knownExisting !== undefined) {
      if (options.knownExisting === null) {
        return createSyncJobDoc(ref, path);
      }

      if (syncJobMatchesExisting(options.knownExisting)) {
        return job.id;
      }

      try {
        await updateDoc(ref, {
          targetSheets: normalizedPayload.targetSheets,
          recordCount: normalizedPayload.recordCount,
          status: normalizedPayload.status,
          retryCount: normalizedPayload.retryCount,
          lastError: normalizedPayload.lastError,
          summary: normalizedPayload.summary,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        if (isNetworkOrOfflineError(err)) return job.id;
        if (isNotFoundFirestoreError(err)) {
          return createSyncJobDoc(ref, path);
        }
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
      return job.id;
    }

    let snap;
    try {
      snap = await getDoc(ref);
    } catch (err) {
      if (isNetworkOrOfflineError(err)) return job.id;
      handleFirestoreError(err, OperationType.GET, path);
    }
    if (snap.exists()) {
      const existingData = snap.data() as Record<string, unknown> | undefined;
      if (existingData && syncJobMatchesExisting(existingData)) {
        return job.id;
      }
      try {
        await updateDoc(ref, {
          targetSheets: normalizedPayload.targetSheets,
          recordCount: normalizedPayload.recordCount,
          status: normalizedPayload.status,
          retryCount: normalizedPayload.retryCount,
          lastError: normalizedPayload.lastError,
          summary: normalizedPayload.summary,
          updatedAt: serverTimestamp(),
        });
      } catch (err) {
        if (isNetworkOrOfflineError(err)) return job.id;
        handleFirestoreError(err, OperationType.UPDATE, path);
      }
      return job.id;
    }
  }

  const colRef = collection(db, 'shops', uid, 'sheetsSyncQueue');
  const newRef = job.id ? doc(colRef, job.id) : doc(colRef);
  const writePath = `shops/${uid}/sheetsSyncQueue/${newRef.id}`;
  return createSyncJobDoc(newRef, writePath);
}

export async function deleteSyncJob(uid: string, jobId: string): Promise<void> {
  const path = `shops/${uid}/sheetsSyncQueue/${jobId}`;
  try {
    await deleteDoc(doc(db, 'shops', uid, 'sheetsSyncQueue', jobId));
  } catch (err) {
    if (isNetworkOrOfflineError(err)) return;
    handleFirestoreError(err, OperationType.DELETE, path);
  }
}
