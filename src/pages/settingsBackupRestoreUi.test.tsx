import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupRestoreExecutionResult, BackupRestorePlan } from '../services/backupRestoreService';
import type { SessionRole } from '../types/shop';
import { SettingsPage } from './SettingsPage';

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T | PromiseLike<T>) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T = void>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const uiMock = vi.hoisted(() => ({
  sessionRole: 'owner' as SessionRole | null,
  uid: 'owner_1',
  shopId: 'owner_1',
  toastCalls: [] as Array<{ title?: string; message?: string; tone?: string }>,
  prepareBackupRestorePlan: vi.fn<(raw: string, opts: unknown) => Promise<BackupRestorePlan>>(),
  executeBackupRestorePlan: vi.fn<
    (plan: BackupRestorePlan, opts: unknown) => Promise<BackupRestoreExecutionResult>
  >(),
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' } },
  db: {},
  OperationType: { CREATE: 'create', UPDATE: 'update', DELETE: 'delete', LIST: 'list', GET: 'get', WRITE: 'write' },
  handleFirestoreError: (err: unknown) => {
    throw err instanceof Error ? err : new Error(String(err));
  },
}));

const stableUser = { uid: 'owner_1', email: 'owner@caremart.pk', displayName: 'Owner' };
const stableStaffUser = { uid: 'staff_1', email: 'staff@caremart.pk', displayName: 'Staff' };

const stableShopData = {
  settings: {
    id: 'general',
    ownerUid: 'owner_1',
    shopName: 'CareMart',
    ownerName: 'Owner',
    phone: '0300-0000000',
    address: 'Lahore',
    currency: 'PKR',
    timezone: 'Asia/Karachi',
    dateFormat: 'DD-MM-YYYY',
    language: 'English',
    expiryAlertDays: 30,
    autoBackupEnabled: true,
    lastBackupAt: '2026-04-01',
  },
  categories: [],
  brands: [],
  productTemplates: [],
  suppliers: [],
  expenseCategories: [],
  products: [],
  sales: [],
  saleItems: [],
  purchases: [],
  purchaseItems: [],
  expenses: [],
  stockMovements: [],
  stockAdjustments: [],
  inventoryBatches: [],
  staffMembers: [],
  adminMembers: [],
  websiteOrders: [],
  loadingWebsiteOrders: false,
  auditLogs: [],
  backups: [],
  backupsHasMore: false,
  backupsLastDoc: null,
};

vi.mock('../contexts/AuthContext', () => ({
  useAuth: () => ({
    user: uiMock.uid === 'staff_1' ? stableStaffUser : stableUser,
    shopId: uiMock.shopId,
    sessionRole: uiMock.sessionRole,
  }),
}));

vi.mock('../contexts/ThemeContext', () => ({
  useTheme: () => ({ isDark: false, toggleTheme: vi.fn() }),
}));

vi.mock('../contexts/ToastContext', () => ({
  useToast: () => ({
    showToast: (payload: { title?: string; message?: string; tone?: string }) => {
      uiMock.toastCalls.push(payload);
    },
    dismissToast: vi.fn(),
  }),
}));

vi.mock('../contexts/GoogleSheetsSyncContext', () => ({
  useGoogleSheetsSync: () => null,
}));

vi.mock('../contexts/ShopDataContext', () => ({
  useShopData: () => stableShopData,
}));

vi.mock('../services/discordNotificationService', () => ({
  fetchDiscordCapabilities: vi.fn(async () => ({ configured: false })),
  getDiscordQueueStats: vi.fn(() => ({ pending: 0, completed: 0, failed: 0 })),
  removeDiscordWebhookVault: vi.fn(),
  retryFailedDiscordNotifications: vi.fn(),
  saveDiscordWebhookVault: vi.fn(),
  sendDiscordTestAlert: vi.fn(),
  subscribeDiscordQueue: vi.fn(() => () => {}),
}));

vi.mock('../services/historyPaginationService', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/historyPaginationService')>();
  return {
    ...actual,
    fetchBackupsCount: vi.fn(async () => 0),
    fetchBackupsPage: vi.fn(async () => ({ items: [], lastDoc: null, hasMore: false })),
  };
});

vi.mock('../services/backupRestoreService', () => ({
  prepareBackupRestorePlan: (raw: string, opts: unknown) =>
    uiMock.prepareBackupRestorePlan(raw, opts),
  executeBackupRestorePlan: (plan: BackupRestorePlan, opts: unknown) =>
    uiMock.executeBackupRestorePlan(plan, opts),
}));

function makeReadyPlan(overrides?: Partial<BackupRestorePlan>): BackupRestorePlan {
  return {
    schemaVersion: 2,
    sourceShopId: 'owner_1',
    targetShopId: 'owner_1',
    exportedAt: '2026-04-01T10:00:00Z',
    canProceed: true,
    blockingReason: null,
    collections: [
      {
        collection: 'products',
        label: 'Products',
        totalInFile: 2,
        toRestore: 2,
        skippedCount: 0,
        blockedByRulesCount: 0,
        reasons: [],
      },
      {
        collection: 'sales',
        label: 'Sales',
        totalInFile: 2,
        toRestore: 1,
        skippedCount: 1,
        blockedByRulesCount: 1,
        reasons: ['Blocked by firestore.rules create policy (cancelled sales cannot be created directly).'],
      },
    ],
    conflicts: [],
    skippedItems: [
      {
        collection: 'sales',
        id: 'sale_cancelled',
        reason: 'Blocked by firestore.rules create policy (cancelled sales cannot be created directly).',
        blockedByRules: true,
      },
    ],
    warnings: [],
    totalInFile: 4,
    totalToRestore: 3,
    totalSkipped: 1,
    totalBlockedByRules: 1,
    fifoStats: {
      activeBatchesToRestore: 1,
      exhaustedBatchesToRestore: 1,
      skippedCancelledBatches: 0,
      saleItemsWithBatchAllocations: 1,
    },
    operations: [],
    restoredProductIds: ['prod_1', 'prod_2'],
    ...overrides,
  };
}

describe('SettingsPage Backup Restore UI & Auto-Backup Labeling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    uiMock.sessionRole = 'owner';
    uiMock.uid = 'owner_1';
    uiMock.shopId = 'owner_1';
    uiMock.toastCalls = [];
  });

  afterEach(() => {
    cleanup();
  });

  it('clearly labels autoBackupEnabled as a daily snapshot metadata record/reminder without claiming cloud file backup', () => {
    render(<SettingsPage />);
    expect(screen.getByText('Daily Backup Snapshot Record')).toBeTruthy();
    expect(
      screen.getByText(/Records a daily snapshot count & reminder in Data Backups/i)
    ).toBeTruthy();
    expect(screen.queryByText('Auto Daily Backup')).toBeNull();
  });

  it('enforces owner-only access on Restore UI (blocks sales_staff)', () => {
    uiMock.sessionRole = 'sales_staff';
    uiMock.uid = 'staff_1';
    render(<SettingsPage />);
    expect(screen.queryByRole('button', { name: /Restore JSON/i })).toBeNull();
    expect(screen.getByText(/Restore: Owner Only/i)).toBeTruthy();
  });

  it('displays pre-restore summary, requires confirmation before writing, blocks conflicting restores, and guards Confirm & Restore with duplicate-click lock', async () => {
    uiMock.prepareBackupRestorePlan.mockResolvedValueOnce(makeReadyPlan());
    const execDeferred = createDeferred<BackupRestoreExecutionResult>();
    uiMock.executeBackupRestorePlan.mockReturnValueOnce(execDeferred.promise);

    render(<SettingsPage />);

    // Open Restore modal
    fireEvent.click(screen.getByRole('button', { name: /Restore JSON/i }));
    expect(screen.getByText('Restore Shop Backup (Owner Only)')).toBeTruthy();

    // Selecting a JSON file only inspects/plans — must NOT write until confirmed
    const fileInput = screen.getByLabelText(/Select JSON Backup File/i) as HTMLInputElement;
    const file = new File(['{"schemaVersion":2}'], 'backup.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    await waitFor(() => {
      expect(uiMock.prepareBackupRestorePlan).toHaveBeenCalledTimes(1);
    });
    expect(uiMock.executeBackupRestorePlan).not.toHaveBeenCalled();

    // Pre-restore summary & FIFO details displayed
    expect(await screen.findByText(/1 active \+ 1 exhausted inventory batches/i)).toBeTruthy();
    expect(screen.getByText('Products')).toBeTruthy();
    expect(screen.getByText('Sales')).toBeTruthy();

    // Rapid multiple clicks on Confirm & Restore must trigger executeBackupRestorePlan ONLY ONCE
    const confirmBtn = screen.getByRole('button', {
      name: /Confirm & Restore/i,
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);

    expect(uiMock.executeBackupRestorePlan).toHaveBeenCalledTimes(1);
    expect(confirmBtn.disabled).toBe(true);
    expect(confirmBtn.textContent).toContain('Restoring...');

    await act(async () => {
      execDeferred.resolve({
        success: true,
        verified: true,
        totalPlanned: 3,
        totalWritten: 3,
        succeededCollections: { products: 2, sales: 1 },
        failedCollections: {},
        chunks: [],
        failedError: null,
        warnings: [],
      });
    });

    expect(
      await screen.findByText(/Restore Completed & Verified \(3 records written\)/i)
    ).toBeTruthy();
  });

  it('disables Confirm & Restore when pre-restore check finds conflicting existing document IDs', async () => {
    uiMock.prepareBackupRestorePlan.mockResolvedValueOnce(
      makeReadyPlan({
        canProceed: false,
        conflicts: [{ collection: 'products', id: 'prod_1' }],
        blockingReason:
          'Non-destructive restore stopped: 1 conflicting document ID(s) already exist in Firestore (products: prod_1).',
      })
    );

    render(<SettingsPage />);
    fireEvent.click(screen.getByRole('button', { name: /Restore JSON/i }));

    const fileInput = screen.getByLabelText(/Select JSON Backup File/i);
    const file = new File(['{}'], 'conflict.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    expect(await screen.findByText(/Restore Blocked/i)).toBeTruthy();
    expect(screen.getByText(/products: prod_1/i)).toBeTruthy();
    const confirmBtn = screen.getByRole('button', {
      name: /Confirm & Restore/i,
    }) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(true);
  });

  it('reports chunk failure clearly with succeeded and failed collections in the Restore modal', async () => {
    uiMock.prepareBackupRestorePlan.mockResolvedValueOnce(makeReadyPlan());
    uiMock.executeBackupRestorePlan.mockResolvedValueOnce({
      success: false,
      verified: false,
      totalPlanned: 3,
      totalWritten: 2,
      succeededCollections: { products: 2 },
      failedCollections: { sales: 1 },
      chunks: [
        {
          chunkIndex: 1,
          collection: 'products',
          opCount: 2,
          docIds: ['prod_1', 'prod_2'],
          status: 'succeeded',
        },
        {
          chunkIndex: 2,
          collection: 'sales',
          opCount: 1,
          docIds: ['sale_1'],
          status: 'failed',
          error: 'Simulated quota/network failure',
        },
      ],
      failedError: 'Chunk 2/2 (sales) failed: Simulated quota/network failure',
      warnings: [],
    });

    render(<SettingsPage />);
    fireEvent.click(screen.getByRole('button', { name: /Restore JSON/i }));

    const fileInput = screen.getByLabelText(/Select JSON Backup File/i);
    const file = new File(['{"schemaVersion":2}'], 'partial.json', { type: 'application/json' });
    fireEvent.change(fileInput, { target: { files: [file] } });

    const confirmBtn = (await screen.findByRole('button', {
      name: /Confirm & Restore/i,
    })) as HTMLButtonElement;
    fireEvent.click(confirmBtn);

    expect(await screen.findByText(/Restore Stopped \/ Partially Applied/i)).toBeTruthy();
    expect(
      screen.getByText(/Chunk 2\/2 \(sales\) failed: Simulated quota\/network failure/i)
    ).toBeTruthy();
    expect(screen.getByText(/Succeeded: products \(2\)/i)).toBeTruthy();
    expect(screen.getByText(/Failed: sales \(1\)/i)).toBeTruthy();
  });
});
