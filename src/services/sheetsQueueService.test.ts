import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GoogleSheetsIntegration, SheetsSyncJob } from '../types/shop';

const fsMock = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  getDocCalls: 0,
  setDocCalls: 0,
  updateDocCalls: 0,
  deleteDocCalls: 0,
  reset() {
    this.docs.clear();
    this.getDocCalls = 0;
    this.setDocCalls = 0;
    this.updateDocCalls = 0;
    this.deleteDocCalls = 0;
  },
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
  doc: (parentOrDb: unknown, ...segments: string[]) => {
    if (
      parentOrDb &&
      typeof parentOrDb === 'object' &&
      'path' in parentOrDb &&
      typeof (parentOrDb as { path: unknown }).path === 'string'
    ) {
      const parentPath = (parentOrDb as { path: string }).path;
      const fullPath = segments.length > 0 ? `${parentPath}/${segments.join('/')}` : `${parentPath}/auto_id_1`;
      return {
        __type: 'doc',
        path: fullPath,
        id: fullPath.split('/').pop() || 'auto_id_1',
      };
    }
    return {
      __type: 'doc',
      path: segments.join('/'),
      id: segments[segments.length - 1] || '',
    };
  },
  serverTimestamp: () => ({ __ts: true }),
  getDoc: async (ref: { path: string }) => {
    fsMock.getDocCalls += 1;
    const data = fsMock.docs.get(ref.path);
    return {
      id: ref.path.split('/').pop() || '',
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  },
  setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
    fsMock.setDocCalls += 1;
    fsMock.docs.set(ref.path, structuredClone(data));
  },
  updateDoc: async (ref: { path: string }, patch: Record<string, unknown>) => {
    fsMock.updateDocCalls += 1;
    const existing = fsMock.docs.get(ref.path);
    if (!existing) {
      const err = new Error('No document to update');
      (err as { code?: string }).code = 'not-found';
      throw err;
    }
    fsMock.docs.set(ref.path, { ...existing, ...structuredClone(patch) });
  },
  deleteDoc: async (ref: { path: string }) => {
    fsMock.deleteDocCalls += 1;
    fsMock.docs.delete(ref.path);
  },
}));

import { deleteSyncJob, enqueueOrUpdateSyncJob, ensureIntegrationDoc } from './sheetsQueueService';

const UID = 'shop_sheets_1';
const INT_PATH = `shops/${UID}/integrations/googleSheets`;

function makeIntegration(overrides: Partial<GoogleSheetsIntegration> = {}): GoogleSheetsIntegration {
  return {
    id: 'googleSheets',
    ownerUid: UID,
    spreadsheetId: 'sheet_abc_123',
    spreadsheetUrl: 'https://docs.google.com/spreadsheets/d/sheet_abc_123',
    spreadsheetTitle: 'CareMart Shop Manager – Business Records',
    autoSyncEnabled: true,
    connectionState: 'connected',
    lastSyncAt: '2026-04-01T10:00:00.000Z',
    lastSyncStatus: 'synced',
    lastError: '',
    syncedRecordCount: 42,
    ...overrides,
  };
}

describe('Google Sheets sync Firestore read/write optimization', () => {
  beforeEach(() => {
    fsMock.reset();
  });

  it('ensureIntegrationDoc skips getDoc and skips no-op updateDoc when live knownIntegration matches', async () => {
    const live = makeIntegration({
      connectionState: 'error',
      lastSyncStatus: 'error',
      lastError: 'Google authorization expired.',
    });
    fsMock.docs.set(INT_PATH, live as unknown as Record<string, unknown>);

    // Repeated identical error status update -> 0 reads, 0 writes
    await ensureIntegrationDoc(
      UID,
      {
        connectionState: 'error',
        lastSyncStatus: 'error',
        lastError: 'Google authorization expired.',
      },
      { knownIntegration: live }
    );
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.updateDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(0);

    // Changed field with knownIntegration -> 0 getDoc reads, 1 updateDoc write
    await ensureIntegrationDoc(
      UID,
      {
        connectionState: 'connected',
        lastSyncStatus: 'synced',
        lastError: '',
        lastSyncAt: '2026-04-01T10:05:00.000Z',
        syncedRecordCount: 45,
      },
      { knownIntegration: live }
    );
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.updateDocCalls).toBe(1);
    expect(fsMock.docs.get(INT_PATH)?.syncedRecordCount).toBe(45);
  });

  it('ensureIntegrationDoc creates directly when knownIntegration is null and recovers from updateDoc not-found races', async () => {
    await ensureIntegrationDoc(
      UID,
      { autoSyncEnabled: false },
      { knownIntegration: null }
    );
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(1);
    expect(fsMock.docs.get(INT_PATH)?.autoSyncEnabled).toBe(false);

    // Simulate race where doc was removed remotely despite stale knownIntegration reference
    fsMock.docs.clear();
    fsMock.getDocCalls = 0;
    fsMock.setDocCalls = 0;
    fsMock.updateDocCalls = 0;

    await ensureIntegrationDoc(
      UID,
      { connectionState: 'connected', lastError: '' },
      { knownIntegration: makeIntegration({ connectionState: 'error', lastError: 'old' }) }
    );
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.updateDocCalls).toBe(1);
    expect(fsMock.setDocCalls).toBe(1);
    expect(fsMock.docs.get(INT_PATH)?.connectionState).toBe('connected');
  });

  it('ensureIntegrationDoc avoids redundant write even on cold fallback path when remote already matches', async () => {
    const existing = makeIntegration({ autoSyncEnabled: true });
    fsMock.docs.set(INT_PATH, existing as unknown as Record<string, unknown>);

    await ensureIntegrationDoc(UID, { autoSyncEnabled: true });
    expect(fsMock.getDocCalls).toBe(1);
    expect(fsMock.updateDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(0);
  });

  it('enqueueOrUpdateSyncJob eliminates redundant getDoc reads and identical retry writes', async () => {
    const jobId = 'pending_batch';
    const jobPath = `shops/${UID}/sheetsSyncQueue/${jobId}`;
    const existingJob: SheetsSyncJob = {
      id: jobId,
      ownerUid: UID,
      jobType: 'incremental',
      targetSheets: ['Sales', 'Inventory'],
      recordCount: 12,
      status: 'pending',
      retryCount: 0,
      lastError: 'Device is offline.',
      summary: '2 worksheet(s) queued for synchronization',
    };
    fsMock.docs.set(jobPath, existingJob as unknown as Record<string, unknown>);

    // Identical retry enqueue with knownExisting -> 0 reads, 0 writes
    await enqueueOrUpdateSyncJob(
      UID,
      {
        id: jobId,
        jobType: 'incremental',
        targetSheets: ['Sales', 'Inventory'],
        recordCount: 12,
        status: 'pending',
        retryCount: 0,
        lastError: 'Device is offline.',
        summary: '2 worksheet(s) queued for synchronization',
      },
      { knownExisting: existingJob }
    );
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.updateDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(0);

    // Real retry count / error change -> 0 getDoc reads, 1 updateDoc write
    await enqueueOrUpdateSyncJob(
      UID,
      {
        id: jobId,
        jobType: 'incremental',
        targetSheets: ['Sales', 'Inventory'],
        recordCount: 12,
        status: 'failed',
        retryCount: 1,
        lastError: 'Rate limited',
        summary: '2 worksheet(s) queued for synchronization',
      },
      { knownExisting: existingJob }
    );
    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.updateDocCalls).toBe(1);
    expect(fsMock.docs.get(jobPath)?.status).toBe('failed');
    expect(fsMock.docs.get(jobPath)?.retryCount).toBe(1);

    await deleteSyncJob(UID, jobId);
    expect(fsMock.deleteDocCalls).toBe(1);
    expect(fsMock.docs.has(jobPath)).toBe(false);
  });

  it('enqueueOrUpdateSyncJob creates new job directly without getDoc when knownExisting is null', async () => {
    const jobId = 'pending_batch';
    await enqueueOrUpdateSyncJob(
      UID,
      {
        id: jobId,
        jobType: 'full',
        targetSheets: ['Daily Summary'],
        recordCount: 3,
        status: 'pending',
        retryCount: 0,
        lastError: 'Token needed',
        summary: '1 worksheet(s) queued for synchronization',
      },
      { knownExisting: null }
    );

    expect(fsMock.getDocCalls).toBe(0);
    expect(fsMock.setDocCalls).toBe(1);
    expect(fsMock.docs.get(`shops/${UID}/sheetsSyncQueue/${jobId}`)?.jobType).toBe('full');
  });
});
