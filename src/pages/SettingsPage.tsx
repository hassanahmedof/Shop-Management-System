import {
  AlertCircle,
  Bell,
  CheckCircle2,
  Copy,
  Download,
  Edit3,
  ExternalLink,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Info,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  Moon,
  Plus,
  RefreshCw,
  Save,
  Send,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Upload,
  Wrench,
  X,
} from 'lucide-react';
import type { QueryDocumentSnapshot } from 'firebase/firestore';
import { useEffect, useMemo, useRef, useState } from 'react';
import { BrandManagerSection } from '../components/BrandManagerSection';
import { CatalogTemplateManagerSection } from '../components/CatalogTemplateManagerSection';
import { CompactSection } from '../components/CompactSection';
import { SupplierEditModal } from '../components/SupplierEditModal';
import type { BackupRecord, SessionRole, Supplier } from '../types/shop';
import { useAuth } from '../contexts/AuthContext';
import { useGoogleSheetsSync } from '../contexts/GoogleSheetsSyncContext';
import { useShopData } from '../contexts/ShopDataContext';
import { useTheme } from '../contexts/ThemeContext';
import { useToast } from '../contexts/ToastContext';
import {
  fetchDiscordCapabilities,
  getDiscordQueueStats,
  removeDiscordWebhookVault,
  retryFailedDiscordNotifications,
  saveDiscordWebhookVault,
  sendDiscordTestAlert,
  subscribeDiscordQueue,
  type DiscordCapabilitiesClient,
} from '../services/discordNotificationService';
import {
  createCategory,
  deleteCategory,
} from '../services/categoryBrandService';
import {
  createExpenseCategory,
  deleteExpenseCategory,
} from '../services/expensesService';
import {
  recordBackupSnapshot,
  updateShopSettings,
} from '../services/shopInitService';
import {
  fetchBackupsCount,
  fetchBackupsPage,
  invalidateStockAdjustmentsCache,
  mergeByIdKeepingPrimary,
} from '../services/historyPaginationService';
import {
  clearCompletenessCache,
  clearExpenseCategoryBreakdownCache,
  invalidateRangeCache,
} from '../services/ledgerQueryService';
import {
  createSupplier,
  deleteSupplier,
} from '../services/supplierService';
import {
  formatDateDDMMYYYY,
  formatDateTimeKarachi,
  formatNumber,
  getKarachiDateIso,
} from '../utils/formatters';
import { buildPaginatedManualBackupPayload } from '../utils/sheetsWorkbookExport';
import {
  executeBackupRestorePlan,
  prepareBackupRestorePlan,
  type BackupRestoreExecutionResult,
  type BackupRestorePlan,
} from '../services/backupRestoreService';
import {
  getStorefrontCatalogEnabled,
  loadCatalogProjectionRetries,
  rebuildAllCatalogProjections,
  setStorefrontCatalogEnabled,
  type RebuildCatalogProgress,
} from '../services/catalogProjectionService';

export function SettingsPage() {
  const { user, shopId, sessionRole } = useAuth();
  const activeShopId = shopId || user?.uid || '';
  const isOwnerAccess =
    sessionRole === 'owner' ||
    (sessionRole === undefined && Boolean(user && activeShopId && user.uid === activeShopId));
  const resolvedRestoreRole: SessionRole | null =
    sessionRole !== undefined ? sessionRole : isOwnerAccess ? 'owner' : null;
  const { showToast } = useToast();
  const { isDark, toggleTheme } = useTheme();
  const {
    settings,
    categories,
    brands,
    productTemplates,
    suppliers,
    customers = [],
    customerPayments = [],
    customerCredits = [],
    salesReturns = [],
    expenseCategories,
    products,
    inventoryBatches,
    sales,
    saleItems,
    purchases,
    purchaseItems,
    purchaseReturns,
    supplierCredits,
    ownerWithdrawals,
    expenses,
    stockMovements,
    stockAdjustments,
    auditLogs,
    auditLogsLoading,
    auditLogsLoaded,
    auditLogsError,
    ensureAuditLogsLoaded,
    backups,
    backupsHasMore,
    backupsLastDoc,
    backupsLoading,
    backupsLoaded,
    backupsError,
    ensureBackupsLoaded,
    expenseCategoriesLoading,
    expenseCategoriesError,
    ensureExpenseCategoriesLoaded,
    productTemplatesLoading,
    productTemplatesError,
    ensureProductTemplatesLoaded,
  } = useShopData();

  const [backupsSectionOpen, setBackupsSectionOpen] = useState(false);
  const [auditLogsSectionOpen, setAuditLogsSectionOpen] = useState(false);
  const [catalogTemplatesSectionOpen, setCatalogTemplatesSectionOpen] = useState(false);
  const [olderBackups, setOlderBackups] = useState<BackupRecord[]>([]);
  const [olderBackupsCursor, setOlderBackupsCursor] = useState<QueryDocumentSnapshot | null>(null);
  const [olderBackupsHasMore, setOlderBackupsHasMore] = useState<boolean | null>(null);
  const [loadingOlderBackups, setLoadingOlderBackups] = useState(false);
  const [backupsTotalCount, setBackupsTotalCount] = useState<number | null>(null);

  useEffect(() => {
    void ensureExpenseCategoriesLoaded?.();
  }, [ensureExpenseCategoriesLoaded]);

  useEffect(() => {
    if (!catalogTemplatesSectionOpen) return;
    void ensureProductTemplatesLoaded?.();
  }, [catalogTemplatesSectionOpen, ensureProductTemplatesLoaded]);

  useEffect(() => {
    setOlderBackups([]);
    setOlderBackupsCursor(null);
    setOlderBackupsHasMore(null);
    setBackupsTotalCount(null);
  }, [activeShopId]);

  useEffect(() => {
    if (!backupsSectionOpen) return;
    void ensureBackupsLoaded?.();
  }, [backupsSectionOpen, ensureBackupsLoaded]);

  useEffect(() => {
    if (!backupsSectionOpen || !activeShopId || backupsTotalCount !== null) return;
    let active = true;
    void fetchBackupsCount(activeShopId).then((cnt) => {
      if (active && cnt !== null) setBackupsTotalCount(cnt);
    });
    return () => {
      active = false;
    };
  }, [backupsSectionOpen, activeShopId, backupsTotalCount]);

  useEffect(() => {
    if (!auditLogsSectionOpen) return;
    void ensureAuditLogsLoaded?.();
  }, [auditLogsSectionOpen, ensureAuditLogsLoaded]);

  const displayedBackups = useMemo(
    () => mergeByIdKeepingPrimary(backups, olderBackups),
    [backups, olderBackups]
  );
  const canLoadMoreBackups = olderBackupsHasMore ?? Boolean(backupsHasMore);

  const handleRefreshBackups = async () => {
    if (!activeShopId) return;
    setOlderBackups([]);
    setOlderBackupsCursor(null);
    setOlderBackupsHasMore(null);
    void fetchBackupsCount(activeShopId).then((cnt) => {
      if (cnt !== null) setBackupsTotalCount(cnt);
    });
    await ensureBackupsLoaded?.(true);
  };

  const handleLoadOlderBackups = async () => {
    if (!activeShopId || loadingOlderBackups || !canLoadMoreBackups) return;
    setLoadingOlderBackups(true);
    try {
      const oldest = displayedBackups[displayedBackups.length - 1];
      const page = await fetchBackupsPage(activeShopId, {
        pageSize: 50,
        afterDoc: olderBackupsCursor ?? backupsLastDoc ?? null,
        afterValue: oldest?.createdAt,
      });
      setOlderBackups((prev) => mergeByIdKeepingPrimary(prev, page.items));
      setOlderBackupsCursor(page.lastDoc);
      setOlderBackupsHasMore(page.hasMore);
    } catch (err) {
      showToast({
        title: 'Failed to Load Backups',
        message: err instanceof Error ? err.message : 'Unable to fetch older backup snapshots.',
        tone: 'error',
      });
    } finally {
      setLoadingOlderBackups(false);
    }
  };

  const [shopName, setShopName] = useState('');
  const [ownerName, setOwnerName] = useState('');
  const [phone, setPhone] = useState('');
  const [address, setAddress] = useState('');
  const [expiryAlertDays, setExpiryAlertDays] = useState('30');
  const [autoBackupEnabled, setAutoBackupEnabled] = useState(true);
  const [saving, setSaving] = useState(false);
  const [savedMsg, setSavedMsg] = useState<string | null>(null);

  // Catalog Manager states
  const [newCategory, setNewCategory] = useState('');
  const [newSupplierName, setNewSupplierName] = useState('');
  const [newSupplierPhone, setNewSupplierPhone] = useState('');
  const [newSupplierEmail, setNewSupplierEmail] = useState('');
  const [newSupplierAddress, setNewSupplierAddress] = useState('');
  const [newSupplierNotes, setNewSupplierNotes] = useState('');
  const [editingSupplier, setEditingSupplier] = useState<Supplier | null>(null);
  const [newExpCategory, setNewExpCategory] = useState('');

  // Google Sheets sync controls state
  const sheetsSync = useGoogleSheetsSync();
  const [showResolveModal, setShowResolveModal] = useState(false);
  const [sheetsActionBusy, setSheetsActionBusy] = useState(false);
  const [sheetsActionFeedback, setSheetsActionFeedback] = useState<{
    tone: 'success' | 'error' | 'info';
    message: string;
  } | null>(null);
  const [confirmAction, setConfirmAction] = useState<
    'full_sync' | 'retry_failed' | 'link_sheet' | 'remove_sa' | null
  >(null);
  const [spreadsheetInput, setSpreadsheetInput] = useState('');
  const [copiedServiceEmail, setCopiedServiceEmail] = useState(false);
  const [checkingServerConfig, setCheckingServerConfig] = useState(false);

  // Admin Service Account (Write-Only Server-Encrypted Vault) inside Resolve Issues modal
  const [serviceAccountJsonInput, setServiceAccountJsonInput] = useState('');
  const [maskServiceAccountInput, setMaskServiceAccountInput] = useState(true);
  const [savingServiceAccount, setSavingServiceAccount] = useState(false);
  const [removingServiceAccount, setRemovingServiceAccount] = useState(false);
  const [serviceAccountFeedback, setServiceAccountFeedback] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);
  const saFileInputRef = useRef<HTMLInputElement | null>(null);
  const [discordQueueStats, setDiscordQueueStats] = useState(() =>
    getDiscordQueueStats(activeShopId || undefined)
  );
  const [retryingDiscord, setRetryingDiscord] = useState(false);
  const [discordCaps, setDiscordCaps] = useState<DiscordCapabilitiesClient | null>(null);
  const [loadingDiscordCaps, setLoadingDiscordCaps] = useState(false);
  const [testingDiscord, setTestingDiscord] = useState(false);
  const [showDiscordConfig, setShowDiscordConfig] = useState(false);
  const [discordWebhookInput, setDiscordWebhookInput] = useState('');
  const [maskDiscordWebhook, setMaskDiscordWebhook] = useState(true);
  const [savingDiscordWebhook, setSavingDiscordWebhook] = useState(false);
  const [removingDiscordWebhook, setRemovingDiscordWebhook] = useState(false);
  const [discordFeedback, setDiscordFeedback] = useState<{
    tone: 'success' | 'error';
    message: string;
  } | null>(null);
  const [exportingBackup, setExportingBackup] = useState(false);
  const [backupProgressText, setBackupProgressText] = useState<string | null>(null);
  const [showRestoreModal, setShowRestoreModal] = useState(false);
  const [restoreFileName, setRestoreFileName] = useState<string | null>(null);
  const [analyzingRestore, setAnalyzingRestore] = useState(false);
  const [restoreParseError, setRestoreParseError] = useState<string | null>(null);
  const [restorePlan, setRestorePlan] = useState<BackupRestorePlan | null>(null);
  const [restoringBackup, setRestoringBackup] = useState(false);
  const [restoreProgressText, setRestoreProgressText] = useState<string | null>(null);
  const [restoreExecutionResult, setRestoreExecutionResult] =
    useState<BackupRestoreExecutionResult | null>(null);
  const restoreFileInputRef = useRef<HTMLInputElement | null>(null);
  const [exportingWorkbook, setExportingWorkbook] = useState(false);
  const [workbookProgressText, setWorkbookProgressText] = useState<string | null>(null);
  const [togglingAutoSync, setTogglingAutoSync] = useState(false);
  const [addingCategory, setAddingCategory] = useState(false);
  const [deletingCategoryId, setDeletingCategoryId] = useState<string | null>(null);
  const [addingSupplier, setAddingSupplier] = useState(false);
  const [deletingSupplierId, setDeletingSupplierId] = useState<string | null>(null);
  const [addingExpCategory, setAddingExpCategory] = useState(false);
  const [deletingExpCategoryId, setDeletingExpCategoryId] = useState<string | null>(null);

  const savingLockRef = useRef(false);
  const exportingBackupLockRef = useRef(false);
  const restoringBackupLockRef = useRef(false);
  const sheetsActionLockRef = useRef(false);
  const sheetsSyncCancelledRef = useRef(false);
  const checkingServerConfigLockRef = useRef(false);
  const exportingWorkbookLockRef = useRef(false);
  const togglingAutoSyncLockRef = useRef(false);
  const savingServiceAccountLockRef = useRef(false);
  const loadingDiscordCapsLockRef = useRef(false);
  const retryingDiscordLockRef = useRef(false);
  const testingDiscordLockRef = useRef(false);
  const savingDiscordWebhookLockRef = useRef(false);
  const removingDiscordWebhookLockRef = useRef(false);
  const addingCategoryLockRef = useRef(false);
  const deletingCategoryIdRef = useRef<string | null>(null);
  const addingSupplierLockRef = useRef(false);
  const deletingSupplierIdRef = useRef<string | null>(null);
  const addingExpCategoryLockRef = useRef(false);
  const deletingExpCategoryIdRef = useRef<string | null>(null);
  const [storefrontCatalogOptIn, setStorefrontCatalogOptIn] = useState<boolean>(() =>
    getStorefrontCatalogEnabled(activeShopId)
  );
  const [rebuildingProjections, setRebuildingProjections] = useState(false);
  const [rebuildProgress, setRebuildProgress] = useState<RebuildCatalogProgress | null>(null);
  const [pendingProjectionRetries, setPendingProjectionRetries] = useState<number>(() =>
    loadCatalogProjectionRetries(activeShopId).length
  );
  const rebuildingProjectionsLockRef = useRef(false);

  useEffect(() => {
    setStorefrontCatalogOptIn(getStorefrontCatalogEnabled(activeShopId));
    setPendingProjectionRetries(loadCatalogProjectionRetries(activeShopId).length);
  }, [activeShopId]);

  const loadDiscordCapabilities = async () => {
    if (!user || loadingDiscordCapsLockRef.current) return;
    loadingDiscordCapsLockRef.current = true;
    setLoadingDiscordCaps(true);
    try {
      const caps = await fetchDiscordCapabilities();
      setDiscordCaps(caps);
    } catch {
      // Non-fatal UI check
    } finally {
      loadingDiscordCapsLockRef.current = false;
      setLoadingDiscordCaps(false);
    }
  };

  const handleRetryDiscord = async () => {
    if (retryingDiscordLockRef.current) return;
    retryingDiscordLockRef.current = true;
    setRetryingDiscord(true);
    try {
      await retryFailedDiscordNotifications(activeShopId || undefined);
    } finally {
      retryingDiscordLockRef.current = false;
      setRetryingDiscord(false);
    }
  };

  useEffect(() => {
    const syncStats = () => setDiscordQueueStats(getDiscordQueueStats(activeShopId || undefined));
    syncStats();
    return subscribeDiscordQueue(syncStats);
  }, [activeShopId]);

  useEffect(() => {
    if (user) {
      void loadDiscordCapabilities();
    }
  }, [user]);

  useEffect(() => {
    if (settings) {
      setShopName(settings.shopName);
      setOwnerName(settings.ownerName);
      setPhone(settings.phone);
      setAddress(settings.address);
      setExpiryAlertDays(String(settings.expiryAlertDays));
      setAutoBackupEnabled(settings.autoBackupEnabled);
    }
  }, [settings]);

  const handleSaveSettings = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || savingLockRef.current) return;
    savingLockRef.current = true;
    setSaving(true);
    setSavedMsg(null);
    try {
      await updateShopSettings(activeShopId, {
        shopName: shopName.trim() || 'CareMart Shop Manager',
        ownerName: ownerName.trim(),
        phone: phone.trim(),
        address: address.trim(),
        expiryAlertDays: Number(expiryAlertDays) || 30,
        autoBackupEnabled,
      });
      setSavedMsg('Shop settings updated.');
      showToast({
        title: 'Settings Saved',
        message: 'General shop settings updated.',
        tone: 'success',
        durationMs: 3500,
      });
    } finally {
      savingLockRef.current = false;
      setSaving(false);
    }
  };

  const handleManualBackupExport = async () => {
    if (!activeShopId || exportingBackupLockRef.current) return;
    exportingBackupLockRef.current = true;
    setExportingBackup(true);
    setBackupProgressText('Preparing...');
    try {
      const ensuredExpenseCategories =
        (await ensureExpenseCategoriesLoaded?.()) ?? expenseCategories;
      const ensuredProductTemplates =
        (await ensureProductTemplatesLoaded?.()) ?? productTemplates;
      const { payload, recordCount, totalDocuments } = await buildPaginatedManualBackupPayload(
        activeShopId,
        {
          settings,
          categories,
          brands,
          productTemplates: ensuredProductTemplates,
          suppliers,
          customers,
          customerPayments,
          customerCredits,
          salesReturns,
          products,
          expenseCategories: ensuredExpenseCategories,
          inventoryBatches,
          purchaseReturns,
          supplierCredits,
          ownerWithdrawals,
          baseLedger: {
            sales,
            saleItems,
            purchases,
            purchaseItems,
            expenses,
            stockMovements,
            stockAdjustments,
          },
        },
        {
          onProgress: (p) => {
            setBackupProgressText(`Exporting (${p.step}/${p.totalSteps})...`);
          },
        }
      );

      const json = JSON.stringify(payload, null, 2);
      const blob = new Blob([json], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = `shop_backup_${getKarachiDateIso()}.json`;
      a.click();
      URL.revokeObjectURL(url);

      await recordBackupSnapshot(activeShopId, 'manual', recordCount, 'Manual JSON backup downloaded');
      setBackupsTotalCount((prev) => (prev !== null ? prev + 1 : null));
      if (backupsSectionOpen || backupsLoaded) {
        setOlderBackups([]);
        setOlderBackupsCursor(null);
        setOlderBackupsHasMore(null);
        void ensureBackupsLoaded?.(true);
      }
      showToast({
        title: 'Backup Exported',
        message: `Downloaded complete JSON snapshot (${formatNumber(totalDocuments)} total records, ${formatNumber(recordCount)} core records).`,
        tone: 'success',
        durationMs: 3500,
      });
    } catch (err) {
      showToast({
        title: 'Backup Export Failed',
        message: err instanceof Error ? err.message : 'Unable to record backup snapshot.',
        tone: 'error',
        durationMs: 4000,
      });
    } finally {
      exportingBackupLockRef.current = false;
      setExportingBackup(false);
      setBackupProgressText(null);
    }
  };

  const resetRestoreState = () => {
    setRestoreFileName(null);
    setRestoreParseError(null);
    setRestorePlan(null);
    setRestoreExecutionResult(null);
    setRestoreProgressText(null);
    if (restoreFileInputRef.current) {
      restoreFileInputRef.current.value = '';
    }
  };

  const handleOpenRestoreModal = () => {
    if (!isOwnerAccess) {
      showToast({
        title: 'Owner Only',
        message: 'Only the shop owner can restore backups.',
        tone: 'error',
        durationMs: 4000,
      });
      return;
    }
    resetRestoreState();
    setShowRestoreModal(true);
  };

  const handleRestoreFileSelected = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    if (!isOwnerAccess || !activeShopId || !user?.uid) {
      setRestoreParseError('Only the authenticated shop owner can restore backups.');
      return;
    }
    if (file.size > 50 * 1024 * 1024) {
      setRestoreParseError('Selected backup file exceeds the 50 MB size limit.');
      return;
    }
    setAnalyzingRestore(true);
    setRestoreFileName(file.name);
    setRestoreParseError(null);
    setRestorePlan(null);
    setRestoreExecutionResult(null);

    try {
      const text =
        typeof file.text === 'function'
          ? await file.text()
          : await new Promise<string>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
              reader.onerror = () => reject(new Error('Unable to read the selected backup file.'));
              reader.readAsText(file);
            });

      const plan = await prepareBackupRestorePlan(text, {
        shopId: activeShopId,
        actorUid: user.uid,
        sessionRole: resolvedRestoreRole,
      });
      setRestorePlan(plan);
    } catch (err) {
      setRestoreParseError(
        err instanceof Error ? err.message : 'Unable to validate backup file.'
      );
    } finally {
      setAnalyzingRestore(false);
    }
  };

  const handleConfirmRestore = async () => {
    if (
      !isOwnerAccess ||
      !activeShopId ||
      !user?.uid ||
      !restorePlan ||
      !restorePlan.canProceed ||
      restoringBackupLockRef.current
    ) {
      return;
    }

    restoringBackupLockRef.current = true;
    setRestoringBackup(true);
    setRestoreProgressText('Starting non-destructive restore...');
    setRestoreExecutionResult(null);

    try {
      const result = await executeBackupRestorePlan(restorePlan, {
        shopId: activeShopId,
        actorUid: user.uid,
        sessionRole: resolvedRestoreRole,
        onProgress: (p) => {
          if (p.phase === 'verifying') {
            setRestoreProgressText('Verifying restored records in Firestore...');
          } else if (p.phase === 'finalizing') {
            setRestoreProgressText(
              `Finalizing FIFO batches (${p.chunkIndex}/${p.totalChunks})...`
            );
          } else if (p.totalChunks > 0) {
            setRestoreProgressText(
              `Restoring ${p.collection} (batch ${p.chunkIndex}/${p.totalChunks})...`
            );
          }
        },
      });
      setRestoreExecutionResult(result);

      if (result.totalWritten > 0) {
        clearCompletenessCache(activeShopId);
        clearExpenseCategoryBreakdownCache(activeShopId);
        invalidateRangeCache(activeShopId);
        invalidateStockAdjustmentsCache(activeShopId);
        void ensureExpenseCategoriesLoaded?.(true);
      }

      if (result.success && result.verified) {
        showToast({
          title: 'Backup Restored',
          message: `Verified restoration of ${formatNumber(result.totalWritten)} records cleanly.`,
          tone: 'success',
          durationMs: 4500,
        });
      } else {
        showToast({
          title: 'Restore Incomplete',
          message: result.failedError || 'Some restore chunks failed. Review details in modal.',
          tone: 'error',
          durationMs: 5000,
        });
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Restore failed unexpectedly.';
      setRestoreExecutionResult({
        success: false,
        verified: false,
        totalPlanned: restorePlan.totalToRestore,
        totalWritten: 0,
        succeededCollections: {},
        failedCollections: {},
        chunks: [],
        failedError: message,
        warnings: restorePlan.warnings,
      });
      showToast({
        title: 'Restore Failed',
        message,
        tone: 'error',
        durationMs: 5000,
      });
    } finally {
      restoringBackupLockRef.current = false;
      setRestoringBackup(false);
      setRestoreProgressText(null);
    }
  };

  const handleConnectSheets = async () => {
    if (!sheetsSync || sheetsActionLockRef.current) return;
    sheetsActionLockRef.current = true;
    setSheetsActionBusy(true);
    setSheetsActionFeedback(null);
    try {
      await sheetsSync.connectAndInitializeSheets();
      setSheetsActionFeedback({
        tone: 'success',
        message:
          'Google Sheets synchronized with "CareMart Shop Manager – Business Records" (16 worksheets).',
      });
    } catch (err) {
      setSheetsActionFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Unable to initialize Google Sheets.',
      });
    } finally {
      sheetsActionLockRef.current = false;
      setSheetsActionBusy(false);
    }
  };

  const handleCancelSheetsSync = () => {
    if (!sheetsSync) return;
    sheetsSyncCancelledRef.current = true;
    sheetsSync.cancelSync();
    setSheetsActionFeedback({
      tone: 'info',
      message: 'Sync cancelled',
    });
  };

  const handleConfirmedSheetsAction = async () => {
    if (!sheetsSync || !confirmAction || sheetsActionLockRef.current) return;
    sheetsActionLockRef.current = true;
    sheetsSyncCancelledRef.current = false;
    const action = confirmAction;
    setConfirmAction(null);
    setSheetsActionBusy(true);
    setSheetsActionFeedback(null);
    try {
      if (action === 'retry_failed') {
        await sheetsSync.retryQueuedJobs();
        if (!sheetsSyncCancelledRef.current) {
          setSheetsActionFeedback({
            tone: 'success',
            message: 'Queued records successfully synchronized to Google Sheets.',
          });
        }
      } else if (action === 'link_sheet') {
        await sheetsSync.linkSpreadsheet(spreadsheetInput);
        setSpreadsheetInput('');
        setSheetsActionFeedback({
          tone: 'success',
          message:
            'Linked Google Spreadsheet initialized with all 16 tabs and synchronized with Firebase records.',
        });
      } else if (action === 'remove_sa') {
        setRemovingServiceAccount(true);
        setServiceAccountFeedback(null);
        try {
          await sheetsSync.removeServiceAccount();
          setServiceAccountFeedback({
            tone: 'success',
            message:
              'Saved Google Service Account credentials have been permanently removed from the server vault.',
          });
        } finally {
          setRemovingServiceAccount(false);
        }
      } else {
        await sheetsSync.syncNow();
        if (!sheetsSyncCancelledRef.current) {
          setSheetsActionFeedback({
            tone: 'success',
            message: 'All 16 worksheets in Google Sheets synchronized with Firebase records.',
          });
        }
      }
    } catch (err) {
      if (sheetsSyncCancelledRef.current) {
        return;
      }
      if (action === 'remove_sa') {
        setServiceAccountFeedback({
          tone: 'error',
          message:
            err instanceof Error
              ? err.message
              : 'Failed to remove saved Google Service Account credentials.',
        });
      } else {
        setSheetsActionFeedback({
          tone: 'error',
          message: err instanceof Error ? err.message : 'Google Sheets synchronization failed.',
        });
      }
    } finally {
      sheetsActionLockRef.current = false;
      setSheetsActionBusy(false);
    }
  };

  const handleRefreshServerCapabilities = async () => {
    if (!sheetsSync || checkingServerConfigLockRef.current) return;
    checkingServerConfigLockRef.current = true;
    setCheckingServerConfig(true);
    try {
      await sheetsSync.refreshCapabilities();
      setSheetsActionFeedback({
        tone: 'success',
        message: 'Checked server Google Sheets configuration.',
      });
    } finally {
      checkingServerConfigLockRef.current = false;
      setCheckingServerConfig(false);
    }
  };

  const handleExportAllTabsWorkbook = async () => {
    if (!sheetsSync || exportingWorkbookLockRef.current) return;
    exportingWorkbookLockRef.current = true;
    setExportingWorkbook(true);
    setWorkbookProgressText('Preparing...');
    try {
      const { filename, totalRows, tabCount } = await sheetsSync.exportWorkbook({
        onProgress: (p) => {
          setWorkbookProgressText(`Exporting (${p.step}/${p.totalSteps})...`);
        },
      });
      setSheetsActionFeedback({
        tone: 'success',
        message: `Exported ${totalRows} business record rows across ${tabCount} worksheets to ${filename}.`,
      });
    } catch (err) {
      setSheetsActionFeedback({
        tone: 'error',
        message: err instanceof Error ? err.message : 'Unable to export Excel workbook.',
      });
    } finally {
      exportingWorkbookLockRef.current = false;
      setExportingWorkbook(false);
      setWorkbookProgressText(null);
    }
  };

  const handleCopyServiceEmail = async () => {
    const email = sheetsSync?.serviceAccountEmail;
    if (!email || typeof navigator === 'undefined' || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(email);
      setCopiedServiceEmail(true);
      window.setTimeout(() => setCopiedServiceEmail(false), 2000);
    } catch {
      // Clipboard write may be restricted in some contexts; input remains selectable
    }
  };

  const validateServiceAccountClientInput = (raw: string): string | null => {
    const trimmed = raw.trim();
    if (!trimmed) {
      return 'Paste a Google Service Account JSON string or upload a .json key file.';
    }
    if (trimmed.length > 32_768) {
      return 'Service Account JSON payload exceeds the 32 KB size limit.';
    }
    let parsed: {
      type?: unknown;
      client_email?: unknown;
      private_key?: unknown;
    };
    try {
      parsed = JSON.parse(trimmed) as typeof parsed;
    } catch {
      return 'Invalid JSON syntax. Paste the complete JSON object downloaded from Google Cloud IAM & Admin.';
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return 'Service Account JSON must be a valid JSON object.';
    }
    if (parsed.type !== undefined && parsed.type !== 'service_account') {
      return `Expected "type": "service_account", received "${String(parsed.type)}". Make sure you downloaded a Service Account key (not an OAuth Client ID file).`;
    }
    if (typeof parsed.client_email !== 'string' || !parsed.client_email.includes('@')) {
      return 'Missing valid "client_email" field in Service Account JSON.';
    }
    if (
      typeof parsed.private_key !== 'string' ||
      !parsed.private_key.includes('BEGIN') ||
      !parsed.private_key.includes('PRIVATE KEY')
    ) {
      return 'Missing valid PEM "private_key" field in Service Account JSON.';
    }
    return null;
  };

  const handleSaveServiceAccount = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!sheetsSync || savingServiceAccountLockRef.current) return;
    const validationErr = validateServiceAccountClientInput(serviceAccountJsonInput);
    if (validationErr) {
      setServiceAccountFeedback({ tone: 'error', message: validationErr });
      return;
    }

    savingServiceAccountLockRef.current = true;
    setSavingServiceAccount(true);
    setServiceAccountFeedback(null);
    setSheetsActionFeedback(null);
    try {
      const result = await sheetsSync.saveServiceAccountJson(serviceAccountJsonInput);
      // Immediately purge secret JSON from component state after encrypted server storage
      setServiceAccountJsonInput('');
      if (saFileInputRef.current) {
        saFileInputRef.current.value = '';
      }
      setServiceAccountFeedback({
        tone: 'success',
        message: `Verified with Google & encrypted on server (${result.serviceAccountEmail || 'Service Account active'}). Share your target Google Sheet as Editor with that email and click Sync or Link Spreadsheet above.`,
      });
    } catch (err) {
      setServiceAccountFeedback({
        tone: 'error',
        message:
          err instanceof Error
            ? err.message
            : 'Unable to verify or store Google Service Account JSON.',
      });
    } finally {
      savingServiceAccountLockRef.current = false;
      setSavingServiceAccount(false);
    }
  };

  const handleServiceAccountFileUpload = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (file.size > 32_768) {
      setServiceAccountFeedback({
        tone: 'error',
        message: 'Selected file exceeds the 32 KB limit for a Service Account JSON key.',
      });
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const text = typeof reader.result === 'string' ? reader.result : '';
      setServiceAccountJsonInput(text);
      const validationErr = validateServiceAccountClientInput(text);
      if (validationErr) {
        setServiceAccountFeedback({ tone: 'error', message: validationErr });
      } else {
        setServiceAccountFeedback({
          tone: 'success',
          message: `Loaded "${file.name}" into secure write-only input. Click "Verify & Save Service Account" to encrypt and activate on the server.`,
        });
      }
    };
    reader.onerror = () => {
      setServiceAccountFeedback({
        tone: 'error',
        message: 'Could not read the selected JSON file.',
      });
    };
    reader.readAsText(file);
  };

  const formatLastSync = (isoStr?: string) => {
    if (!isoStr) return 'Not synced yet';
    try {
      const dt = new Date(isoStr);
      if (Number.isNaN(dt.getTime())) return isoStr;
      return new Intl.DateTimeFormat('en-GB', {
        timeZone: 'Asia/Karachi',
        day: '2-digit',
        month: '2-digit',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: false,
      })
        .format(dt)
        .replace(/\//g, '-');
    } catch {
      return isoStr;
    }
  };

  return (
    <div className="space-y-4">
      {/* Appearance / Dark Mode Toggle */}
      <section className="cm-surface border rounded-xl p-3.5 sm:p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-9 h-9 rounded-lg bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] text-[var(--cm-accent-text)] flex items-center justify-center shrink-0">
              {isDark ? <Moon className="w-4 h-4" /> : <Sun className="w-4 h-4" />}
            </div>
            <div className="min-w-0">
              <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
                Appearance &amp; Dark Mode
              </h2>
              <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
                High-contrast dark interface for low-light retail counters. Saved automatically on this device.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={isDark}
            aria-label="Toggle dark mode"
            onClick={() => {
              toggleTheme();
              showToast({
                title: isDark ? 'Light Mode Enabled' : 'Dark Mode Enabled',
                message: isDark
                  ? 'Switched to crisp daylight contrast.'
                  : 'Switched to high-contrast dark retail mode.',
                tone: 'info',
                durationMs: 2500,
              });
            }}
            className="inline-flex items-center gap-2.5 px-3 py-2 min-h-[40px] rounded-lg border border-[var(--cm-border-strong)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] text-xs font-semibold text-[var(--cm-text-primary)] transition-colors cursor-pointer shrink-0"
          >
            <span className="hidden sm:inline">{isDark ? 'Dark Mode' : 'Light Mode'}</span>
            <span
              className={`relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors ${
                isDark ? 'bg-[var(--cm-accent)]' : 'bg-[var(--cm-border-strong)]'
              }`}
            >
              <span
                className={`inline-block h-3.5 w-3.5 transform rounded-full bg-white shadow transition-transform ${
                  isDark ? 'translate-x-4.5' : 'translate-x-1'
                }`}
              />
            </span>
          </button>
        </div>
      </section>

      {/* General Settings */}
      <CompactSection
        title="General Settings"
        subtitle="Regional defaults configured for Pakistan retail operations"
        collapsible
        defaultOpen
        bodyClassName="p-3.5 sm:p-4 space-y-3.5"
      >
        {savedMsg && (
          <div className="p-2.5 bg-[var(--cm-success-soft)] border border-[var(--cm-success-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-success)]">
            {savedMsg}
          </div>
        )}

        <form onSubmit={handleSaveSettings} className="space-y-3">
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
            <div className="sm:col-span-2">
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Shop Name
              </label>
              <input
                type="text"
                required
                value={shopName}
                onChange={(e) => setShopName(e.target.value)}
                className="cm-input w-full px-3 py-2 min-h-[40px] sm:min-h-0 text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Owner Name
              </label>
              <input
                type="text"
                value={ownerName}
                onChange={(e) => setOwnerName(e.target.value)}
                className="cm-input w-full px-3 py-2 min-h-[40px] sm:min-h-0 text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Phone
              </label>
              <input
                type="text"
                value={phone}
                onChange={(e) => setPhone(e.target.value)}
                className="cm-input w-full px-3 py-2 min-h-[40px] sm:min-h-0 text-sm border rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div className="sm:col-span-2">
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Shop Address
              </label>
              <input
                type="text"
                value={address}
                onChange={(e) => setAddress(e.target.value)}
                className="cm-input w-full px-3 py-2 min-h-[40px] sm:min-h-0 text-sm border rounded-lg focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div>
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Expiry Alert (Days)
              </label>
              <input
                type="number"
                min={1}
                max={365}
                value={expiryAlertDays}
                onChange={(e) => setExpiryAlertDays(e.target.value)}
                className="cm-input w-full px-3 py-2 min-h-[40px] sm:min-h-0 text-sm border rounded-lg font-mono-num focus:outline-none focus:border-[var(--cm-accent)]"
              />
            </div>

            <div className="flex items-start sm:items-end pb-1">
              <div>
                <label className="inline-flex items-center gap-2 text-xs sm:text-sm text-[var(--cm-text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoBackupEnabled}
                    onChange={(e) => setAutoBackupEnabled(e.target.checked)}
                    className="rounded border-[var(--cm-border-strong)] accent-[var(--cm-accent)]"
                  />
                  <span>Daily Backup Snapshot Record</span>
                </label>
                <p className="text-[11px] text-[var(--cm-text-muted)] mt-0.5">
                  Records a daily snapshot count &amp; reminder in Data Backups (does not upload files; use Export JSON/Excel for downloadable backups).
                </p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-4 gap-2.5 pt-2.5 border-t border-[var(--cm-border)] text-xs">
            <div>
              <span className="text-[var(--cm-text-muted)] block">Currency</span>
              <span className="font-semibold text-[var(--cm-text-primary)]">PKR</span>
            </div>
            <div>
              <span className="text-[var(--cm-text-muted)] block">Timezone</span>
              <span className="font-semibold text-[var(--cm-text-primary)]">Asia/Karachi</span>
            </div>
            <div>
              <span className="text-[var(--cm-text-muted)] block">Date Format</span>
              <span className="font-semibold font-mono-num text-[var(--cm-text-primary)]">DD-MM-YYYY</span>
            </div>
            <div>
              <span className="text-[var(--cm-text-muted)] block">Language</span>
              <span className="font-semibold text-[var(--cm-text-primary)]">English</span>
            </div>
          </div>

          <div className="flex justify-end">
            <button
              type="submit"
              disabled={saving}
              className="w-full sm:w-auto inline-flex items-center justify-center gap-1.5 px-4 py-2 min-h-[40px] sm:min-h-[36px] text-xs sm:text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
            >
              <Save className="w-4 h-4" />
              {saving ? 'Saving...' : 'Save Settings'}
            </button>
          </div>
        </form>
      </CompactSection>

      {/* Consolidated Google Sheets Integration Card */}
      {sheetsSync && (() => {
        const isActive = Boolean(
          sheetsSync.sheetsAuthorized && sheetsSync.integration?.spreadsheetId
        );
        const hasSyncFailure = Boolean(
          sheetsSync.consecutiveFailures >= 3 ||
            sheetsSync.failedCount > 0 ||
            (sheetsSync.integration?.lastSyncStatus === 'error' && Boolean(sheetsSync.lastError))
        );

        return (
          <section className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
              <div className="flex items-start gap-2.5">
                <div className="w-9 h-9 rounded-lg bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] text-[var(--cm-accent-text)] flex items-center justify-center shrink-0">
                  <FileSpreadsheet className="w-4 h-4" />
                </div>
                <div>
                  <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
                    Google Sheets Integration
                  </h2>
                  <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
                    Automatic secondary backup across 16 structured tabs.
                  </p>
                </div>
              </div>

              <button
                type="button"
                onClick={() => {
                  setSheetsActionFeedback(null);
                  setServiceAccountFeedback(null);
                  setShowResolveModal(true);
                }}
                className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold text-[var(--cm-text-primary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] border border-[var(--cm-border)] rounded-lg transition-colors cursor-pointer shrink-0"
              >
                <Wrench className="w-3.5 h-3.5 text-[var(--cm-accent-text)]" />
                Resolve / Manage
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="p-2.5 sm:p-3 cm-subtle border rounded-lg flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--cm-text-muted)]">Sync Status</span>
                <span
                  className={`inline-flex items-center gap-1.5 text-xs sm:text-sm font-semibold ${
                    sheetsSync.isSyncing
                      ? 'text-[var(--cm-accent-text)]'
                      : isActive
                      ? 'text-[var(--cm-success)]'
                      : 'text-[var(--cm-text-muted)]'
                  }`}
                >
                  <span
                    className={`w-2 h-2 rounded-full ${
                      sheetsSync.isSyncing
                        ? 'bg-[var(--cm-accent)] animate-pulse'
                        : isActive
                        ? 'bg-[var(--cm-success)]'
                        : 'bg-[var(--cm-text-muted)]'
                    }`}
                  />
                  {sheetsSync.isSyncing ? 'Syncing...' : isActive ? 'Active' : 'Inactive'}
                </span>
              </div>

              <div className="p-2.5 sm:p-3 cm-subtle border rounded-lg flex items-center justify-between">
                <span className="text-xs font-medium text-[var(--cm-text-muted)]">Last Sync</span>
                <span className="text-xs sm:text-sm font-semibold font-mono-num tabular-nums text-[var(--cm-text-primary)]">
                  {formatLastSync(sheetsSync.integration?.lastSyncAt)}
                </span>
              </div>
            </div>

            {/* Background Sync & Notification Queue Summary */}
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
              <div className="p-2.5 sm:p-3 cm-subtle border rounded-lg flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--cm-text-muted)]">
                  Sheets Background Queue
                </span>
                <div className="flex items-center gap-2.5 text-[11px] font-semibold font-mono-num tabular-nums">
                  <span className="text-[var(--cm-accent-text)]">
                    Pending {sheetsSync.pendingCount}
                  </span>
                  <span className="text-[var(--cm-success)]">
                    Done {sheetsSync.completedCount}
                  </span>
                  <span className={sheetsSync.failedCount > 0 ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-text-muted)]'}>
                    Failed {sheetsSync.failedCount}
                  </span>
                </div>
              </div>

              <div className="p-2.5 sm:p-3 cm-subtle border rounded-lg flex items-center justify-between gap-2">
                <span className="text-xs font-medium text-[var(--cm-text-muted)]">
                  Discord Alert Queue
                </span>
                <div className="flex items-center gap-2.5 text-[11px] font-semibold font-mono-num tabular-nums">
                  <span className="text-[var(--cm-accent-text)]">
                    Pending {discordQueueStats.pending}
                  </span>
                  <span className="text-[var(--cm-success)]">
                    Done {discordQueueStats.completed}
                  </span>
                  <span className={discordQueueStats.failed > 0 ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-text-muted)]'}>
                    Failed {discordQueueStats.failed}
                  </span>
                  {discordQueueStats.failed > 0 && (
                    <button
                      type="button"
                      disabled={retryingDiscord}
                      onClick={() => void handleRetryDiscord()}
                      className="px-2 py-0.5 text-[11px] font-semibold text-[var(--cm-warning)] bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] rounded cursor-pointer disabled:opacity-50"
                    >
                      {retryingDiscord ? 'Retrying...' : 'Retry'}
                    </button>
                  )}
                </div>
              </div>
            </div>

            {hasSyncFailure && (
              <div
                role="alert"
                className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs text-[var(--cm-danger)] flex items-start justify-between gap-2.5"
              >
                <div className="flex items-start gap-2">
                  <ShieldAlert className="w-4 h-4 text-[var(--cm-danger)] shrink-0 mt-0.5" />
                  <div className="space-y-0.5">
                    <div className="font-semibold text-xs sm:text-sm">Sync Failed</div>
                    <p className="leading-relaxed">
                      {sheetsSync.lastError ||
                        'Google Sheets synchronization failed. Click "Resolve / Manage" to review setup instructions.'}
                    </p>
                  </div>
                </div>
              </div>
            )}
          </section>
        );
      })()}

      {/* Discord Notifications Card */}
      <section className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
          <div className="flex items-start gap-2.5">
            <div className="w-9 h-9 rounded-lg bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] text-[var(--cm-accent-text)] flex items-center justify-center shrink-0">
              <Bell className="w-4 h-4" />
            </div>
            <div>
              <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
                Discord Notifications
              </h2>
              <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
                Automatic background alerts for Sales, Purchases, Expenses, and Low Inventory.
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={testingDiscord || !discordCaps?.configured}
              onClick={async () => {
                if (testingDiscordLockRef.current) return;
                testingDiscordLockRef.current = true;
                setTestingDiscord(true);
                setDiscordFeedback(null);
                try {
                  const res = await sendDiscordTestAlert();
                  if (res.sent) {
                    setDiscordFeedback({
                      tone: 'success',
                      message: res.messageId
                        ? `Test alert delivered to Discord (HTTP ${res.statusCode || 200}).`
                        : 'Test alert delivered to Discord.',
                    });
                  } else {
                    setDiscordFeedback({
                      tone: 'error',
                      message:
                        res.error ||
                        res.reason ||
                        'Discord test alert failed. Check webhook configuration.',
                    });
                  }
                } catch (err) {
                  setDiscordFeedback({
                    tone: 'error',
                    message: err instanceof Error ? err.message : 'Unable to send test alert.',
                  });
                } finally {
                  testingDiscordLockRef.current = false;
                  setTestingDiscord(false);
                }
              }}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg transition-colors cursor-pointer shrink-0"
            >
              <Send className="w-3.5 h-3.5" />
              {testingDiscord ? 'Sending...' : 'Send Test Alert'}
            </button>

            <button
              type="button"
              onClick={() => {
                setShowDiscordConfig((prev) => !prev);
                setDiscordFeedback(null);
              }}
              className="inline-flex items-center justify-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold text-[var(--cm-text-primary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] border border-[var(--cm-border)] rounded-lg transition-colors cursor-pointer shrink-0"
            >
              <Wrench className="w-3.5 h-3.5 text-[var(--cm-accent-text)]" />
              {showDiscordConfig ? 'Hide Setup' : 'Configure / Diagnose'}
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
          <div className="p-2.5 sm:p-3 cm-subtle border rounded-lg flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--cm-text-muted)]">Webhook Status</span>
            <span
              className={`inline-flex items-center gap-1.5 text-xs sm:text-sm font-semibold ${
                discordCaps?.configured
                  ? 'text-[var(--cm-success)]'
                  : discordCaps?.status === 'invalid_format'
                  ? 'text-[var(--cm-danger)]'
                  : 'text-[var(--cm-warning)]'
              }`}
            >
              <span
                className={`w-2 h-2 rounded-full ${
                  loadingDiscordCaps
                    ? 'bg-[var(--cm-accent)] animate-pulse'
                    : discordCaps?.configured
                    ? 'bg-[var(--cm-success)]'
                    : discordCaps?.status === 'invalid_format'
                    ? 'bg-[var(--cm-danger)]'
                    : 'bg-[var(--cm-warning)]'
                }`}
              />
              {loadingDiscordCaps
                ? 'Checking...'
                : discordCaps?.configured
                ? `Active (${discordCaps.source === 'vault' ? 'Server Vault' : 'AI Studio Secret'})`
                : discordCaps?.status === 'invalid_format'
                ? 'Invalid Format'
                : 'Not Configured'}
            </span>
          </div>

          <div className="p-2.5 sm:p-3 cm-subtle border rounded-lg flex items-center justify-between gap-2">
            <span className="text-xs font-medium text-[var(--cm-text-muted)]">Delivery Queue</span>
            <div className="flex items-center gap-2.5 text-[11px] font-semibold font-mono-num tabular-nums">
              <span className="text-[var(--cm-accent-text)]">
                Pending {discordQueueStats.pending}
              </span>
              <span className="text-[var(--cm-success)]">
                Done {discordQueueStats.completed}
              </span>
              <span className={discordQueueStats.failed > 0 ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-text-muted)]'}>
                Failed {discordQueueStats.failed}
              </span>
              {discordQueueStats.failed > 0 && (
                <button
                  type="button"
                  disabled={retryingDiscord}
                  onClick={() => void handleRetryDiscord()}
                  className="px-2 py-0.5 text-[11px] font-semibold text-[var(--cm-warning)] bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] rounded cursor-pointer disabled:opacity-50"
                >
                  {retryingDiscord ? 'Retrying...' : 'Retry'}
                </button>
              )}
            </div>
          </div>
        </div>

        {discordFeedback && (
          <div
            role="status"
            className={`p-3 rounded-lg text-xs border flex items-start gap-2 ${
              discordFeedback.tone === 'success'
                ? 'bg-[var(--cm-success-soft)] border-[var(--cm-success-border)] text-[var(--cm-success)]'
                : 'bg-[var(--cm-danger-soft)] border-[var(--cm-danger-border)] text-[var(--cm-danger)]'
            }`}
          >
            {discordFeedback.tone === 'success' ? (
              <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
            ) : (
              <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
            )}
            <span>{discordFeedback.message}</span>
          </div>
        )}

        {(discordCaps?.diagnostic || (discordQueueStats.failed > 0 && discordQueueStats.latestError)) && (
          <div
            role="alert"
            className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs text-[var(--cm-danger)] flex items-start gap-2"
          >
            <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
            <div className="space-y-0.5">
              <div className="font-semibold">Discord Delivery Issue</div>
              <p className="leading-relaxed">
                {discordCaps?.diagnostic || discordQueueStats.latestError}
              </p>
            </div>
          </div>
        )}

        {showDiscordConfig && (
          <div className="p-3.5 cm-subtle border rounded-xl space-y-3 text-xs">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="font-semibold text-[var(--cm-text-primary)]">
                Discord Webhook Configuration (Server-Side Only)
              </span>
              <button
                type="button"
                disabled={loadingDiscordCaps}
                onClick={() => void loadDiscordCapabilities()}
                className="inline-flex items-center gap-1 px-2.5 py-1 cm-surface border hover:bg-[var(--cm-bg-hover)] text-[var(--cm-text-secondary)] font-semibold rounded-lg text-xs cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`w-3 h-3 ${loadingDiscordCaps ? 'animate-spin' : ''}`} />
                Re-check Server Secret
              </button>
            </div>

            <p className="text-[var(--cm-text-secondary)] leading-relaxed">
              Add{' '}
              <code className="px-1.5 py-0.5 cm-input border rounded font-mono-num">
                DISCORD_WEBHOOK_URL
              </code>{' '}
              in AI Studio Secrets (recommended), or paste your Discord channel webhook URL below to verify and store it encrypted on the server.
            </p>

            <form
              onSubmit={async (e) => {
                e.preventDefault();
                if (!discordWebhookInput.trim() || savingDiscordWebhookLockRef.current) return;
                savingDiscordWebhookLockRef.current = true;
                setSavingDiscordWebhook(true);
                setDiscordFeedback(null);
                try {
                  const caps = await saveDiscordWebhookVault(
                    discordWebhookInput.trim(),
                    activeShopId || undefined
                  );
                  setDiscordCaps(caps);
                  setDiscordWebhookInput('');
                  setDiscordFeedback({
                    tone: 'success',
                    message:
                      'Discord webhook verified and saved securely. Pending/failed alerts are now replaying.',
                  });
                } catch (err) {
                  setDiscordFeedback({
                    tone: 'error',
                    message:
                      err instanceof Error ? err.message : 'Unable to verify Discord webhook URL.',
                  });
                } finally {
                  savingDiscordWebhookLockRef.current = false;
                  setSavingDiscordWebhook(false);
                }
              }}
              className="space-y-2"
            >
              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  type={maskDiscordWebhook ? 'password' : 'text'}
                  autoComplete="off"
                  spellCheck={false}
                  value={discordWebhookInput}
                  onChange={(e) => setDiscordWebhookInput(e.target.value)}
                  placeholder="https://discord.com/api/webhooks/..."
                  className="cm-input flex-1 px-3 py-2 text-xs border rounded-lg font-mono-num focus:border-[var(--cm-accent)] focus:outline-none"
                />
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    onClick={() => setMaskDiscordWebhook((prev) => !prev)}
                    className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-semibold text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                  >
                    {maskDiscordWebhook ? <Eye className="w-3.5 h-3.5" /> : <EyeOff className="w-3.5 h-3.5" />}
                    {maskDiscordWebhook ? 'Show' : 'Mask'}
                  </button>
                  <button
                    type="submit"
                    disabled={savingDiscordWebhook || !discordWebhookInput.trim()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {savingDiscordWebhook ? 'Verifying...' : 'Verify & Save'}
                  </button>
                  {discordCaps?.source === 'vault' && (
                    <button
                      type="button"
                      disabled={removingDiscordWebhook || savingDiscordWebhook}
                      onClick={async () => {
                        if (removingDiscordWebhookLockRef.current) return;
                        removingDiscordWebhookLockRef.current = true;
                        setRemovingDiscordWebhook(true);
                        setDiscordFeedback(null);
                        try {
                          const caps = await removeDiscordWebhookVault();
                          setDiscordCaps(caps);
                          setDiscordFeedback({
                            tone: 'success',
                            message: 'Removed saved Discord webhook from server vault.',
                          });
                        } catch (err) {
                          setDiscordFeedback({
                            tone: 'error',
                            message:
                              err instanceof Error ? err.message : 'Unable to remove Discord webhook.',
                          });
                        } finally {
                          removingDiscordWebhookLockRef.current = false;
                          setRemovingDiscordWebhook(false);
                        }
                      }}
                      className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-semibold text-[var(--cm-danger)] cm-surface border border-[var(--cm-danger-border)] hover:bg-[var(--cm-danger-soft)] rounded-lg cursor-pointer disabled:opacity-50"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      {removingDiscordWebhook ? 'Removing...' : 'Remove'}
                    </button>
                  )}
                </div>
              </div>
            </form>
          </div>
        )}
      </section>

      {/* Admin Troubleshooting Guide & Integration Management Modal */}
      {showResolveModal && sheetsSync && (
        <div
          className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-end sm:items-center justify-center p-0 sm:p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sheets-resolve-title"
        >
          <div className="w-full max-w-2xl max-h-[92vh] overflow-y-auto cm-surface border rounded-t-2xl sm:rounded-xl p-4 sm:p-5 space-y-4 shadow-xl">
            <div className="flex items-start justify-between gap-3 border-b border-[var(--cm-border)] pb-4">
              <div>
                <h3 id="sheets-resolve-title" className="text-base font-semibold text-[var(--cm-text-primary)]">
                  Google Sheets Integration — Admin Troubleshooting Guide
                </h3>
                <p className="text-xs text-[var(--cm-text-muted)] mt-0.5">
                  Configure Google Service Account credentials via AI Studio Secrets or link a shared spreadsheet.
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowResolveModal(false)}
                className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] rounded-lg cursor-pointer"
                aria-label="Close modal"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {sheetsActionFeedback && (
              <div
                className={`p-3 rounded-lg text-xs sm:text-sm border flex items-start gap-2 ${
                  sheetsActionFeedback.tone === 'success'
                    ? 'bg-[var(--cm-success-soft)] border-[var(--cm-success-border)] text-[var(--cm-success)]'
                    : sheetsActionFeedback.tone === 'info'
                      ? 'bg-[var(--cm-info-soft)] border-[var(--cm-info-border)] text-[var(--cm-info)]'
                      : 'bg-[var(--cm-danger-soft)] border-[var(--cm-danger-border)] text-[var(--cm-danger)]'
                }`}
              >
                {sheetsActionFeedback.tone === 'success' ? (
                  <CheckCircle2 className="w-4 h-4 mt-0.5 shrink-0" />
                ) : sheetsActionFeedback.tone === 'info' ? (
                  <Info className="w-4 h-4 mt-0.5 shrink-0" />
                ) : (
                  <AlertCircle className="w-4 h-4 mt-0.5 shrink-0" />
                )}
                <span>{sheetsActionFeedback.message}</span>
              </div>
            )}

            {/* Step-by-Step AI Studio Secrets Guide */}
            <div className="p-4 cm-subtle border rounded-xl space-y-3 text-xs">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="font-semibold text-sm text-[var(--cm-text-primary)]">
                  How to Activate Sync (AI Studio Secrets)
                </span>
                <button
                  type="button"
                  disabled={checkingServerConfig}
                  onClick={() => void handleRefreshServerCapabilities()}
                  className="inline-flex items-center gap-1 px-2.5 py-1 cm-surface border hover:bg-[var(--cm-bg-hover)] text-[var(--cm-text-secondary)] font-semibold rounded-lg text-xs cursor-pointer disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${checkingServerConfig ? 'animate-spin' : ''}`} />
                  Re-check Server Secrets
                </button>
              </div>

              <ol className="list-decimal pl-4 space-y-2 leading-relaxed text-[var(--cm-text-secondary)]">
                <li>
                  In Google Cloud Console, enable the <span className="font-semibold text-[var(--cm-text-primary)]">Google Sheets API</span> and create a{' '}
                  <span className="font-semibold text-[var(--cm-text-primary)]">Service Account</span> JSON key (IAM &amp; Admin → Service Accounts → Keys → Create JSON Key).
                </li>
                <li>
                  Open <span className="font-semibold text-[var(--cm-text-primary)]">AI Studio → Settings → Secrets</span> and add:
                  <ul className="list-disc pl-4 mt-1 space-y-1">
                    <li>
                      <code className="px-1.5 py-0.5 cm-input border rounded font-mono-num">
                        GOOGLE_SERVICE_ACCOUNT_JSON
                      </code>{' '}
                      — paste the entire JSON key contents.
                    </li>
                    <li>
                      <code className="px-1.5 py-0.5 cm-input border rounded font-mono-num">
                        GOOGLE_SPREADSHEET_ID
                      </code>{' '}
                      — (recommended) paste the ID from your Google Sheet URL.
                    </li>
                  </ul>
                </li>
                <li>
                  Open your target Google Spreadsheet in Google Drive and share it as{' '}
                  <span className="font-semibold text-[var(--cm-text-primary)]">Editor</span> with your Service Account&apos;s{' '}
                  <code className="px-1 py-0.5 cm-input border rounded font-mono-num">
                    client_email
                  </code>
                  .
                </li>
              </ol>

              {sheetsSync.serviceAccountConfigured && sheetsSync.serviceAccountEmail && (
                <div className="pt-2 border-t border-[var(--cm-border)] space-y-1.5">
                  <div className="flex items-center gap-1.5 font-semibold text-[var(--cm-success)]">
                    <ShieldCheck className="w-4 h-4 shrink-0" />
                    Service Account Active ({sheetsSync.serviceAccountSource === 'vault' ? 'Server Vault' : 'AI Studio Secret'})
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    <code className="px-2.5 py-1 cm-input border rounded text-xs font-mono-num select-all">
                      {sheetsSync.serviceAccountEmail}
                    </code>
                    <button
                      type="button"
                      onClick={() => void handleCopyServiceEmail()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 cm-surface border hover:bg-[var(--cm-bg-hover)] text-[var(--cm-text-secondary)] font-semibold rounded text-xs cursor-pointer"
                    >
                      <Copy className="w-3 h-3" />
                      {copiedServiceEmail ? 'Copied' : 'Copy Email'}
                    </button>
                  </div>
                </div>
              )}

              {sheetsSync.serviceAccountStatus === 'invalid_format' && sheetsSync.serviceAccountDiagnostic && (
                <div className="p-2.5 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-[var(--cm-danger)]">
                  {sheetsSync.serviceAccountDiagnostic}
                </div>
              )}
            </div>

            {/* Link Spreadsheet & Sync Controls */}
            <div className="p-4 cm-surface border rounded-xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <label htmlFor="link-spreadsheet-input" className="text-xs font-semibold text-[var(--cm-text-primary)]">
                  Target Google Spreadsheet URL or ID
                </label>
                <label className="inline-flex items-center gap-2 text-xs text-[var(--cm-text-secondary)] cursor-pointer">
                  <input
                    type="checkbox"
                    disabled={togglingAutoSync}
                    checked={sheetsSync.integration?.autoSyncEnabled ?? true}
                    onChange={async (e) => {
                      if (togglingAutoSyncLockRef.current) return;
                      togglingAutoSyncLockRef.current = true;
                      setTogglingAutoSync(true);
                      try {
                        await sheetsSync.setAutoSyncEnabled(e.target.checked);
                      } finally {
                        togglingAutoSyncLockRef.current = false;
                        setTogglingAutoSync(false);
                      }
                    }}
                    className="rounded border-[var(--cm-border-strong)] accent-[var(--cm-accent)] disabled:opacity-50"
                  />
                  <span>Automatic Background Sync</span>
                </label>
              </div>

              <div className="flex flex-col sm:flex-row gap-2">
                <input
                  id="link-spreadsheet-input"
                  type="text"
                  value={spreadsheetInput}
                  onChange={(e) => setSpreadsheetInput(e.target.value)}
                  placeholder="https://docs.google.com/spreadsheets/d/... or Spreadsheet ID"
                  className="cm-input flex-1 px-3 py-2 text-xs sm:text-sm border rounded-lg focus:border-[var(--cm-accent)] focus:outline-none"
                />
                <button
                  type="button"
                  disabled={!spreadsheetInput.trim() || sheetsActionBusy || sheetsSync.isSyncing}
                  onClick={() => setConfirmAction('link_sheet')}
                  className="inline-flex items-center justify-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
                >
                  <Link2 className="w-3.5 h-3.5" />
                  Link &amp; Sync
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                {sheetsSync.serviceAccountConfigured && !sheetsSync.integration?.spreadsheetId && (
                  <button
                    type="button"
                    disabled={sheetsActionBusy || sheetsSync.isSyncing}
                    onClick={() => void handleConnectSheets()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <FileSpreadsheet className="w-3.5 h-3.5" />
                    {sheetsActionBusy ? 'Initializing...' : 'Initialize Business Spreadsheet'}
                  </button>
                )}

                {sheetsSync.integration?.spreadsheetId && (
                  <button
                    type="button"
                    disabled={sheetsActionBusy || sheetsSync.isSyncing || !sheetsSync.sheetsAuthorized}
                    onClick={() => setConfirmAction('full_sync')}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${sheetsSync.isSyncing ? 'animate-spin' : ''}`} />
                    {sheetsSync.isSyncing
                      ? sheetsSync.syncProgress
                        ? `${sheetsSync.syncProgress.phase}...`
                        : 'Syncing...'
                      : 'Sync Now'}
                  </button>
                )}

                {sheetsSync.isSyncing && (
                  <button
                    type="button"
                    onClick={handleCancelSheetsSync}
                    className="inline-flex items-center gap-1 px-2.5 py-2 text-xs font-semibold text-[var(--cm-text-secondary)] cm-surface border border-[var(--cm-border-strong)] hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                  >
                    <X className="w-3.5 h-3.5" />
                    Cancel
                  </button>
                )}

                {(sheetsSync.pendingCount > 0 || sheetsSync.failedCount > 0) && (
                  <button
                    type="button"
                    disabled={sheetsActionBusy || sheetsSync.isSyncing || !sheetsSync.sheetsAuthorized}
                    onClick={() => setConfirmAction('retry_failed')}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[var(--cm-warning)] bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <RefreshCw className="w-3.5 h-3.5" />
                    Retry Failed Sync ({sheetsSync.pendingCount + sheetsSync.failedCount})
                  </button>
                )}

                {discordQueueStats.failed > 0 && (
                  <button
                    type="button"
                    disabled={retryingDiscord}
                    onClick={() => void handleRetryDiscord()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-[var(--cm-warning)] bg-[var(--cm-warning-soft)] border border-[var(--cm-warning-border)] disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <RefreshCw className={`w-3.5 h-3.5 ${retryingDiscord ? 'animate-spin' : ''}`} />
                    {retryingDiscord ? 'Retrying Discord...' : `Retry Failed Discord (${discordQueueStats.failed})`}
                  </button>
                )}

                <button
                  type="button"
                  disabled={exportingWorkbook}
                  onClick={() => void handleExportAllTabsWorkbook()}
                  aria-label={exportingWorkbook ? workbookProgressText || 'Exporting Excel workbook' : 'Export 16-Tab Excel workbook'}
                  title={exportingWorkbook ? workbookProgressText || 'Exporting...' : 'Export 16-Tab Excel (.xlsx)'}
                  className="min-h-[36px] min-w-[36px] sm:min-w-0 flex items-center justify-center gap-1.5 px-2.5 sm:px-3.5 py-2 text-xs font-semibold text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <Download className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
                  <span className="hidden sm:inline">
                    {exportingWorkbook
                      ? workbookProgressText || 'Exporting...'
                      : 'Export 16-Tab Excel (.xlsx)'}
                  </span>
                </button>

                {sheetsSync.integration?.spreadsheetUrl && (
                  <a
                    href={sheetsSync.integration.spreadsheetUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-2 text-xs font-semibold text-[var(--cm-accent-text)] hover:underline"
                  >
                    Open Sheet
                    <ExternalLink className="w-3.5 h-3.5" />
                  </a>
                )}
              </div>
            </div>

            {/* Optional Direct Service Account Key Vault (Admin-Only Fallback to Env Secrets) */}
            <div className="p-4 cm-subtle border rounded-xl space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-[var(--cm-text-primary)]">
                  <KeyRound className="w-4 h-4 text-[var(--cm-text-secondary)]" />
                  <span>Direct Service Account Key Upload (Optional Vault)</span>
                </div>
                {sheetsSync.serviceAccountSource === 'vault' && (
                  <button
                    type="button"
                    disabled={removingServiceAccount || savingServiceAccount}
                    onClick={() => setConfirmAction('remove_sa')}
                    className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-[var(--cm-danger)] cm-surface border border-[var(--cm-danger-border)] hover:bg-[var(--cm-danger-soft)] rounded-lg cursor-pointer disabled:opacity-50"
                  >
                    <Trash2 className="w-3 h-3" />
                    Remove Vault Key
                  </button>
                )}
              </div>

              {serviceAccountFeedback && (
                <div
                  className={`p-2.5 rounded-lg text-xs border flex items-start gap-2 ${
                    serviceAccountFeedback.tone === 'success'
                      ? 'bg-[var(--cm-success-soft)] border-[var(--cm-success-border)] text-[var(--cm-success)]'
                      : 'bg-[var(--cm-danger-soft)] border-[var(--cm-danger-border)] text-[var(--cm-danger)]'
                  }`}
                >
                  {serviceAccountFeedback.tone === 'success' ? (
                    <CheckCircle2 className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  ) : (
                    <AlertCircle className="w-3.5 h-3.5 mt-0.5 shrink-0" />
                  )}
                  <span>{serviceAccountFeedback.message}</span>
                </div>
              )}

              <form onSubmit={(e) => void handleSaveServiceAccount(e)} className="space-y-2.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label htmlFor="service-account-json-input" className="text-[11px] font-medium text-[var(--cm-text-muted)]">
                    If you cannot access AI Studio Secrets, paste or upload your Service Account JSON key here (encrypted on server).
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      ref={saFileInputRef}
                      type="file"
                      accept=".json,application/json"
                      onChange={handleServiceAccountFileUpload}
                      className="hidden"
                      aria-label="Upload Service Account JSON key file"
                    />
                    <button
                      type="button"
                      disabled={savingServiceAccount}
                      onClick={() => saFileInputRef.current?.click()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                    >
                      <Upload className="w-3 h-3" />
                      Upload .json
                    </button>
                    <button
                      type="button"
                      onClick={() => setMaskServiceAccountInput((prev) => !prev)}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-semibold text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                    >
                      {maskServiceAccountInput ? <Eye className="w-3 h-3" /> : <EyeOff className="w-3 h-3" />}
                      {maskServiceAccountInput ? 'Show' : 'Mask'}
                    </button>
                  </div>
                </div>

                {maskServiceAccountInput ? (
                  <input
                    id="service-account-json-input"
                    type="password"
                    autoComplete="off"
                    spellCheck={false}
                    value={serviceAccountJsonInput}
                    onChange={(e) => setServiceAccountJsonInput(e.target.value)}
                    placeholder='Paste Service Account JSON: {"type":"service_account",...}'
                    className="cm-input w-full px-3 py-2 text-xs border rounded-lg font-mono-num focus:border-[var(--cm-accent)] focus:outline-none"
                  />
                ) : (
                  <textarea
                    id="service-account-json-input"
                    rows={4}
                    autoComplete="off"
                    spellCheck={false}
                    value={serviceAccountJsonInput}
                    onChange={(e) => setServiceAccountJsonInput(e.target.value)}
                    placeholder='{"type":"service_account","project_id":...}'
                    className="cm-input w-full px-3 py-2 text-xs border rounded-lg font-mono-num focus:border-[var(--cm-accent)] focus:outline-none"
                  />
                )}

                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={savingServiceAccount || !serviceAccountJsonInput.trim()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                  >
                    <Lock className="w-3.5 h-3.5" />
                    {savingServiceAccount ? 'Verifying & Encrypting...' : 'Verify & Save Key'}
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      )}

      {/* Confirmation Dialog for Manual Google Sheets Sync & Vault Actions */}
      {confirmAction && (
        <div
          className="fixed inset-0 z-[60] bg-[var(--cm-bg-overlay)] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sheets-confirm-title"
        >
          <div className="w-full max-w-md cm-surface border rounded-xl p-5 space-y-4 shadow-lg">
            <h3 id="sheets-confirm-title" className="text-base font-semibold text-[var(--cm-text-primary)]">
              {confirmAction === 'retry_failed'
                ? 'Confirm Retry of Queued Sync'
                : confirmAction === 'link_sheet'
                ? 'Confirm Linking Google Spreadsheet'
                : confirmAction === 'remove_sa'
                ? 'Remove Saved Google Service Account'
                : 'Confirm Full Google Sheets Synchronization'}
            </h3>
            <p className="text-sm text-[var(--cm-text-secondary)] leading-relaxed">
              {confirmAction === 'retry_failed'
                ? 'This will push pending and failed Firebase business records into your Google Spreadsheet.'
                : confirmAction === 'link_sheet'
                ? 'This will verify access to your Google Spreadsheet, ensure all 16 required tabs exist, and synchronize all live Firebase records.'
                : confirmAction === 'remove_sa'
                ? 'This will permanently delete your encrypted Google Service Account credentials from the server vault.'
                : 'This will synchronize all 16 worksheets with your live Firebase records.'}
            </p>
            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                type="button"
                onClick={() => setConfirmAction(null)}
                className="px-3.5 py-2 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={sheetsActionBusy}
                onClick={() => void handleConfirmedSheetsAction()}
                className={`px-3.5 py-2 text-xs font-semibold text-white disabled:opacity-50 rounded-lg cursor-pointer ${
                  confirmAction === 'remove_sa'
                    ? 'bg-[var(--cm-danger)]'
                    : 'bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)]'
                }`}
              >
                {sheetsActionBusy
                  ? 'Processing...'
                  : confirmAction === 'remove_sa'
                  ? 'Remove Credentials'
                  : 'Confirm & Sync'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Catalog & Reference Managers */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        {/* Product Categories */}
        <CompactSection
          title="Product Categories"
          summary={`${categories.length} items`}
          collapsible
          defaultOpen={false}
          bodyClassName="p-3.5 sm:p-4 space-y-2.5"
        >
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="New category..."
              value={newCategory}
              onChange={(e) => setNewCategory(e.target.value)}
              className="cm-input flex-1 min-w-0 px-3 py-1.5 min-h-[38px] sm:min-h-0 text-sm border rounded-lg"
            />
            <button
              type="button"
              disabled={addingCategory || !newCategory.trim()}
              onClick={async () => {
                if (!activeShopId || !newCategory.trim() || addingCategoryLockRef.current) return;
                addingCategoryLockRef.current = true;
                setAddingCategory(true);
                const val = newCategory.trim();
                try {
                  await createCategory(activeShopId, val, '');
                  setNewCategory('');
                  showToast({ title: 'Category Added', message: `"${val}" saved.`, tone: 'success', durationMs: 3000 });
                } catch (err) {
                  showToast({
                    title: 'Category Not Added',
                    message: err instanceof Error ? err.message : 'Could not add category.',
                    tone: 'warning',
                    durationMs: 5000,
                  });
                } finally {
                  addingCategoryLockRef.current = false;
                  setAddingCategory(false);
                }
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[38px] sm:min-h-0 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" /> {addingCategory ? 'Adding...' : 'Add'}
            </button>
          </div>
          <div className="divide-y divide-[var(--cm-border)] max-h-60 overflow-y-auto">
            {categories.map((c) => (
              <div key={c.id} className="py-2 flex items-start justify-between gap-2 text-xs sm:text-sm">
                <div className="min-w-0">
                  <div className="font-medium text-[var(--cm-text-primary)] truncate">{c.name}</div>
                  {c.description && (
                    <div className="text-[11px] text-[var(--cm-text-muted)] line-clamp-2 mt-0.5">
                      {c.description}
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  disabled={deletingCategoryId === c.id}
                  aria-label={deletingCategoryId === c.id ? `Deleting ${c.name}` : `Delete ${c.name}`}
                  onClick={async () => {
                    if (!activeShopId || deletingCategoryIdRef.current === c.id) return;
                    deletingCategoryIdRef.current = c.id;
                    setDeletingCategoryId(c.id);
                    try {
                      await deleteCategory(activeShopId, c.id);
                      showToast({ title: 'Category Deleted', message: `"${c.name}" removed.`, tone: 'info', durationMs: 3000 });
                    } catch (err) {
                      showToast({
                        title: 'Delete Failed',
                        message: err instanceof Error ? err.message : 'Could not delete category.',
                        tone: 'error',
                        durationMs: 4000,
                      });
                    } finally {
                      deletingCategoryIdRef.current = null;
                      setDeletingCategoryId(null);
                    }
                  }}
                  className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] disabled:opacity-50 cursor-pointer shrink-0"
                >
                  {deletingCategoryId === c.id ? (
                    <span className="text-[11px] font-medium">Deleting...</span>
                  ) : (
                    <Trash2 className="w-3.5 h-3.5" />
                  )}
                </button>
              </div>
            ))}
          </div>
        </CompactSection>

        {/* Brand Library & Management */}
        <BrandManagerSection
          shopId={activeShopId}
          brands={brands}
          categories={categories}
          products={products}
        />

        {/* Product Suggestion Catalog */}
        <div className="lg:col-span-2">
          <CatalogTemplateManagerSection
            shopId={activeShopId}
            productTemplates={productTemplates}
            categories={categories}
            brands={brands}
            products={products}
            open={catalogTemplatesSectionOpen}
            onToggle={() => setCatalogTemplatesSectionOpen((v) => !v)}
            loading={Boolean(productTemplatesLoading)}
            error={productTemplatesError ?? null}
            onRefreshTemplates={() => ensureProductTemplatesLoaded?.(true)}
          />
        </div>

        {/* Suppliers */}
        <CompactSection
          title="Suppliers"
          summary={`${suppliers.length} suppliers`}
          collapsible
          defaultOpen={false}
          bodyClassName="p-3.5 sm:p-4 space-y-2.5"
        >
          <div className="space-y-2">
            <div className="grid grid-cols-1 sm:grid-cols-[1fr_130px_auto] gap-2">
              <input
                type="text"
                placeholder="Supplier name..."
                value={newSupplierName}
                onChange={(e) => setNewSupplierName(e.target.value)}
                className="cm-input w-full px-3 py-1.5 min-h-[38px] sm:min-h-0 text-sm border rounded-lg"
              />
              <input
                type="text"
                placeholder="Phone"
                value={newSupplierPhone}
                onChange={(e) => setNewSupplierPhone(e.target.value)}
                className="cm-input w-full px-3 py-1.5 min-h-[38px] sm:min-h-0 text-sm border rounded-lg font-mono-num"
              />
              <button
                type="button"
                disabled={addingSupplier || !newSupplierName.trim()}
                onClick={async () => {
                  if (!activeShopId || !newSupplierName.trim() || addingSupplierLockRef.current) return;
                  addingSupplierLockRef.current = true;
                  setAddingSupplier(true);
                  const val = newSupplierName.trim();
                  try {
                    await createSupplier(activeShopId, {
                      name: val,
                      phone: newSupplierPhone.trim(),
                      address: newSupplierAddress.trim(),
                      email: newSupplierEmail.trim(),
                      notes: newSupplierNotes.trim(),
                    });
                    setNewSupplierName('');
                    setNewSupplierPhone('');
                    setNewSupplierEmail('');
                    setNewSupplierAddress('');
                    setNewSupplierNotes('');
                    showToast({ title: 'Supplier Added', message: `"${val}" saved.`, tone: 'success', durationMs: 3000 });
                  } catch (err) {
                    showToast({
                      title: 'Supplier Not Added',
                      message: err instanceof Error ? err.message : 'Could not add supplier.',
                      tone: 'warning',
                      durationMs: 5000,
                    });
                  } finally {
                    addingSupplierLockRef.current = false;
                    setAddingSupplier(false);
                  }
                }}
                className="inline-flex items-center justify-center gap-1 px-3 py-1.5 min-h-[38px] sm:min-h-0 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <Plus className="w-3.5 h-3.5" /> {addingSupplier ? 'Adding...' : 'Add'}
              </button>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
              <input
                type="email"
                placeholder="Email (optional)"
                value={newSupplierEmail}
                onChange={(e) => setNewSupplierEmail(e.target.value)}
                className="cm-input w-full px-3 py-1.5 min-h-[36px] sm:min-h-0 text-xs border rounded-lg"
              />
              <input
                type="text"
                placeholder="Address (optional)"
                value={newSupplierAddress}
                onChange={(e) => setNewSupplierAddress(e.target.value)}
                className="cm-input w-full px-3 py-1.5 min-h-[36px] sm:min-h-0 text-xs border rounded-lg"
              />
              <input
                type="text"
                placeholder="Notes (optional)"
                value={newSupplierNotes}
                onChange={(e) => setNewSupplierNotes(e.target.value)}
                className="cm-input w-full px-3 py-1.5 min-h-[36px] sm:min-h-0 text-xs border rounded-lg"
              />
            </div>
          </div>
          <div className="divide-y divide-[var(--cm-border)] max-h-64 overflow-y-auto">
            {suppliers.length === 0 ? (
              <div className="py-3 text-xs text-[var(--cm-text-muted)]">No suppliers added yet.</div>
            ) : (
              suppliers.map((s) => (
                <div key={s.id} className="py-2 flex items-start justify-between gap-2 text-xs sm:text-sm">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                      <span className="text-[var(--cm-text-primary)] font-medium truncate">{s.name}</span>
                      {s.phone && (
                        <span className="text-xs text-[var(--cm-text-muted)] font-mono-num">{s.phone}</span>
                      )}
                      {s.email && (
                        <span className="text-xs text-[var(--cm-text-secondary)] truncate">{s.email}</span>
                      )}
                    </div>
                    {(s.address || s.notes) && (
                      <div className="text-[11px] text-[var(--cm-text-muted)] truncate mt-0.5">
                        {[s.address, s.notes].filter(Boolean).join(' · ')}
                      </div>
                    )}
                  </div>
                  <div className="flex items-center gap-1 shrink-0">
                    <button
                      type="button"
                      aria-label={`Edit ${s.name}`}
                      title="Edit supplier"
                      onClick={() => setEditingSupplier(s)}
                      className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-accent-text)] cursor-pointer rounded-lg"
                    >
                      <Edit3 className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={deletingSupplierId === s.id}
                      aria-label={deletingSupplierId === s.id ? `Deleting ${s.name}` : `Delete ${s.name}`}
                      title={deletingSupplierId === s.id ? 'Deleting supplier...' : 'Delete supplier'}
                      onClick={async () => {
                        if (!activeShopId || deletingSupplierIdRef.current === s.id) return;
                        deletingSupplierIdRef.current = s.id;
                        setDeletingSupplierId(s.id);
                        const hasLinkedRecords =
                          products.some((p) => p.supplierId === s.id) ||
                          purchases.some((p) => p.supplierId === s.id);
                        try {
                          await deleteSupplier(
                            activeShopId,
                            s.id,
                            hasLinkedRecords ? { hasLinkedRecords: true } : undefined
                          );
                          showToast({
                            title: 'Supplier Deleted',
                            message: `"${s.name}" removed.`,
                            tone: 'info',
                            durationMs: 3000,
                          });
                        } catch (err) {
                          showToast({
                            title: 'Cannot Delete Supplier',
                            message:
                              err instanceof Error
                                ? err.message
                                : 'Supplier has existing records or balance.',
                            tone: 'warning',
                            durationMs: 5000,
                          });
                        } finally {
                          deletingSupplierIdRef.current = null;
                          setDeletingSupplierId(null);
                        }
                      }}
                      className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] disabled:opacity-50 cursor-pointer rounded-lg"
                    >
                      {deletingSupplierId === s.id ? (
                        <span className="text-[11px] font-medium">Deleting...</span>
                      ) : (
                        <Trash2 className="w-3.5 h-3.5" />
                      )}
                    </button>
                  </div>
                </div>
              ))
            )}
          </div>
          {editingSupplier && activeShopId && (
            <SupplierEditModal
              shopId={activeShopId}
              supplier={editingSupplier}
              existingSuppliers={suppliers}
              onClose={() => setEditingSupplier(null)}
            />
          )}
        </CompactSection>

        {/* Expense Categories */}
        <CompactSection
          title="Expense Categories"
          summary={`${expenseCategories.length} items`}
          collapsible
          defaultOpen={false}
          bodyClassName="p-3.5 sm:p-4 space-y-2.5"
        >
          <div className="flex gap-2">
            <input
              type="text"
              placeholder="Custom expense category..."
              value={newExpCategory}
              onChange={(e) => setNewExpCategory(e.target.value)}
              className="cm-input flex-1 min-w-0 px-3 py-1.5 min-h-[38px] sm:min-h-0 text-sm border rounded-lg"
            />
            <button
              type="button"
              disabled={addingExpCategory || !newExpCategory.trim()}
              onClick={async () => {
                if (!activeShopId || !newExpCategory.trim() || addingExpCategoryLockRef.current) return;
                addingExpCategoryLockRef.current = true;
                setAddingExpCategory(true);
                const val = newExpCategory.trim();
                try {
                  await createExpenseCategory(activeShopId, val);
                  await ensureExpenseCategoriesLoaded?.(true);
                  setNewExpCategory('');
                  showToast({ title: 'Expense Category Added', message: `"${val}" saved.`, tone: 'success', durationMs: 3000 });
                } catch (err) {
                  showToast({
                    title: 'Expense Category Not Added',
                    message: err instanceof Error ? err.message : 'Could not add expense category.',
                    tone: 'warning',
                    durationMs: 5000,
                  });
                } finally {
                  addingExpCategoryLockRef.current = false;
                  setAddingExpCategory(false);
                }
              }}
              className="inline-flex items-center gap-1 px-3 py-1.5 min-h-[38px] sm:min-h-0 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer shrink-0"
            >
              <Plus className="w-3.5 h-3.5" /> {addingExpCategory ? 'Adding...' : 'Add'}
            </button>
          </div>
          <div className="divide-y divide-[var(--cm-border)] max-h-48 overflow-y-auto">
            {expenseCategoriesLoading && expenseCategories.length === 0 ? (
              <div className="py-3 flex items-center gap-2 text-xs text-[var(--cm-text-muted)]">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[var(--cm-accent)]" />
                <span>Loading expense categories...</span>
              </div>
            ) : expenseCategoriesError && expenseCategories.length === 0 ? (
              <div className="py-2 flex items-center justify-between gap-2 text-xs text-[var(--cm-danger)]">
                <span>{expenseCategoriesError}</span>
                <button
                  type="button"
                  onClick={() => void ensureExpenseCategoriesLoaded?.(true)}
                  className="px-2 py-1 font-semibold text-[var(--cm-accent-text)] border border-[var(--cm-border)] rounded hover:bg-[var(--cm-bg-hover)] cursor-pointer shrink-0"
                >
                  Retry
                </button>
              </div>
            ) : expenseCategories.map((ec) => (
              <div key={ec.id} className="py-1.5 flex items-center justify-between text-xs sm:text-sm">
                <span className="text-[var(--cm-text-primary)] truncate">{ec.name}</span>
                {!ec.isDefault ? (
                  <button
                    type="button"
                    disabled={deletingExpCategoryId === ec.id}
                    aria-label={deletingExpCategoryId === ec.id ? `Deleting ${ec.name}` : `Delete ${ec.name}`}
                    onClick={async () => {
                      if (!activeShopId || deletingExpCategoryIdRef.current === ec.id) return;
                      deletingExpCategoryIdRef.current = ec.id;
                      setDeletingExpCategoryId(ec.id);
                      try {
                        await deleteExpenseCategory(activeShopId, ec.id);
                        await ensureExpenseCategoriesLoaded?.(true);
                        showToast({ title: 'Expense Category Deleted', message: `"${ec.name}" removed.`, tone: 'info', durationMs: 3000 });
                      } catch (err) {
                        showToast({
                          title: 'Delete Failed',
                          message: err instanceof Error ? err.message : 'Could not delete expense category.',
                          tone: 'error',
                          durationMs: 4000,
                        });
                      } finally {
                        deletingExpCategoryIdRef.current = null;
                        setDeletingExpCategoryId(null);
                      }
                    }}
                    className="p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] disabled:opacity-50 cursor-pointer shrink-0"
                  >
                    {deletingExpCategoryId === ec.id ? (
                      <span className="text-[11px] font-medium">Deleting...</span>
                    ) : (
                      <Trash2 className="w-3.5 h-3.5" />
                    )}
                  </button>
                ) : (
                  <span className="text-xs text-[var(--cm-text-muted)]">Default</span>
                )}
              </div>
            ))}
          </div>
        </CompactSection>
      </div>

      {/* Catalog Projections & Storefront Sync */}
      <section className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2.5">
          <div>
            <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
              Catalog Projections &amp; Storefront Sync
            </h2>
            <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
              Staff and public storefront catalogs update automatically on every product, sale, purchase, or staff change.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              role="switch"
              aria-checked={storefrontCatalogOptIn}
              aria-label="Toggle public storefront catalog sync"
              onClick={() => {
                if (!activeShopId) return;
                const next = !storefrontCatalogOptIn;
                setStorefrontCatalogEnabled(activeShopId, next);
                setStorefrontCatalogOptIn(next);
                showToast({
                  title: next ? 'Storefront Catalog Enabled' : 'Storefront Catalog Paused',
                  message: next
                    ? 'New catalog changes will write to storefrontCatalog. Click "Rebuild Catalog Projections" to sync existing products now.'
                    : 'Skipped storefrontCatalog writes on routine updates (staffCatalog continues syncing).',
                  tone: 'info',
                  durationMs: 4500,
                });
              }}
              className="inline-flex items-center gap-2 px-3 py-2 min-h-[38px] rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] text-xs font-semibold text-[var(--cm-text-primary)] cursor-pointer"
            >
              <span>Public Storefront Sync: {storefrontCatalogOptIn ? 'On' : 'Paused'}</span>
            </button>

            <button
              type="button"
              disabled={rebuildingProjections || !activeShopId}
              onClick={async () => {
                if (!activeShopId || rebuildingProjectionsLockRef.current) return;
                rebuildingProjectionsLockRef.current = true;
                setRebuildingProjections(true);
                setRebuildProgress({
                  processedProducts: 0,
                  totalProducts: products.length,
                  writtenOps: 0,
                  deletedOps: 0,
                });
                try {
                  const res = await rebuildAllCatalogProjections(activeShopId, {
                    syncStaff: true,
                    syncStorefront: storefrontCatalogOptIn,
                    onProgress: (p) => setRebuildProgress(p),
                  });
                  setPendingProjectionRetries(loadCatalogProjectionRetries(activeShopId).length);
                  showToast({
                    title: 'Catalog Projections Rebuilt',
                    message: `Synced ${formatNumber(res.processedProducts)} products (${formatNumber(res.writtenOps)} writes, ${formatNumber(res.deletedOps)} pruned).`,
                    tone: 'success',
                    durationMs: 4500,
                  });
                } catch (err) {
                  showToast({
                    title: 'Catalog Rebuild Failed',
                    message:
                      err instanceof Error ? err.message : 'Unable to rebuild catalog projections.',
                    tone: 'error',
                    durationMs: 5000,
                  });
                } finally {
                  rebuildingProjectionsLockRef.current = false;
                  setRebuildingProjections(false);
                }
              }}
              className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[38px] text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${rebuildingProjections ? 'animate-spin' : ''}`} />
              {rebuildingProjections ? 'Rebuilding...' : 'Rebuild Catalog Projections'}
            </button>
          </div>
        </div>

        {(rebuildingProjections && rebuildProgress) || pendingProjectionRetries > 0 ? (
          <div className="p-2.5 cm-subtle border rounded-lg text-xs flex flex-wrap items-center justify-between gap-2">
            {rebuildingProjections && rebuildProgress ? (
              <span className="font-mono-num text-[var(--cm-text-primary)]">
                Rebuilding catalog projections: {formatNumber(rebuildProgress.processedProducts)}
                {rebuildProgress.totalProducts !== null
                  ? ` / ${formatNumber(rebuildProgress.totalProducts)}`
                  : ''}{' '}
                products processed
              </span>
            ) : (
              <span className="text-[var(--cm-warning)] font-medium">
                {formatNumber(pendingProjectionRetries)} product projection(s) queued for automatic retry. Click &quot;Rebuild Catalog Projections&quot; to repair immediately.
              </span>
            )}
          </div>
        ) : null}
      </section>

      {/* Backups & Audit Logs */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
        <CompactSection
          title="Data Backups"
          subtitle={`Last: ${settings?.lastBackupAt ? formatDateDDMMYYYY(settings.lastBackupAt) : 'Not recorded'}`}
          summary={
            backupsTotalCount !== null || backupsLoaded || displayedBackups.length > 0
              ? `${formatNumber(backupsTotalCount ?? displayedBackups.length)} snapshots`
              : backupsLoading
              ? 'Loading...'
              : 'Expand to view'
          }
          collapsible
          open={backupsSectionOpen}
          onToggle={() => setBackupsSectionOpen((v) => !v)}
          actions={
            <div className="inline-flex items-center gap-1.5">
              {isOwnerAccess ? (
                <button
                  type="button"
                  disabled={restoringBackup || exportingBackup}
                  onClick={handleOpenRestoreModal}
                  className="inline-flex items-center gap-1 px-2.5 py-1.5 text-xs font-semibold text-[var(--cm-text-primary)] bg-[var(--cm-bg-surface)] border border-[var(--cm-border-strong)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  Restore JSON
                </button>
              ) : (
                <span className="text-[11px] font-medium text-[var(--cm-text-muted)] px-1.5">
                  Restore: Owner Only
                </span>
              )}
              <button
                type="button"
                disabled={exportingBackup || restoringBackup}
                onClick={() => void handleManualBackupExport()}
                aria-label={exportingBackup ? backupProgressText || 'Exporting JSON backup' : 'Export JSON backup'}
                title={exportingBackup ? backupProgressText || 'Exporting...' : 'Export JSON backup'}
                className="min-h-[36px] min-w-[36px] sm:min-w-0 flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
              >
                <Download className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
                <span className="hidden sm:inline">
                  {exportingBackup ? backupProgressText || 'Exporting...' : 'Export JSON'}
                </span>
              </button>
            </div>
          }
          bodyClassName="p-3.5 sm:p-4"
        >
          <div className="flex items-center justify-between gap-2 pb-2 mb-1 border-b border-[var(--cm-border)]">
            <span className="text-[11px] text-[var(--cm-text-muted)]">
              Recent backup snapshots
            </span>
            <button
              type="button"
              disabled={Boolean(backupsLoading)}
              onClick={() => void handleRefreshBackups()}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-md cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${backupsLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
          <div className="divide-y divide-[var(--cm-border)] max-h-52 overflow-y-auto">
            {backupsLoading && displayedBackups.length === 0 ? (
              <div className="py-4 flex items-center justify-center gap-2 text-xs text-[var(--cm-text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin text-[var(--cm-accent)]" />
                <span>Loading backup snapshots...</span>
              </div>
            ) : backupsError && displayedBackups.length === 0 ? (
              <div className="py-3 flex items-center justify-between gap-2 text-xs text-[var(--cm-danger)]">
                <span>{backupsError}</span>
                <button
                  type="button"
                  onClick={() => void handleRefreshBackups()}
                  className="px-2.5 py-1 font-semibold text-[var(--cm-accent-text)] border border-[var(--cm-border)] rounded hover:bg-[var(--cm-bg-hover)] cursor-pointer shrink-0"
                >
                  Retry
                </button>
              </div>
            ) : displayedBackups.length === 0 ? (
              <div className="py-3 text-xs text-[var(--cm-text-muted)]">No backup snapshots recorded yet.</div>
            ) : (
              displayedBackups.map((b) => (
                <div key={b.id} className="py-2 flex items-center justify-between gap-2 text-xs">
                  <div className="min-w-0 truncate">
                    <span className="font-semibold capitalize text-[var(--cm-text-primary)]">{b.backupType}</span>
                    <span className="text-[var(--cm-text-muted)]"> · {b.notes}</span>
                  </div>
                  <span className="font-mono-num text-[var(--cm-text-muted)] whitespace-nowrap shrink-0">
                    {formatDateTimeKarachi(b.createdAt)}
                  </span>
                </div>
              ))
            )}
          </div>
          {canLoadMoreBackups && (
            <div className="pt-2.5 mt-2 border-t border-[var(--cm-border)] flex items-center justify-between gap-2 text-xs">
              <span className="text-[var(--cm-text-muted)] font-mono-num">
                Showing {formatNumber(displayedBackups.length)}
                {backupsTotalCount !== null ? ` of ${formatNumber(backupsTotalCount)}` : ''} snapshots
              </span>
              <button
                type="button"
                disabled={loadingOlderBackups}
                onClick={() => void handleLoadOlderBackups()}
                className="px-2.5 py-1 text-xs font-semibold text-[var(--cm-accent-text)] bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {loadingOlderBackups ? 'Loading...' : 'Load Older Backups'}
              </button>
            </div>
          )}
        </CompactSection>

        <CompactSection
          title="Audit Logs"
          subtitle="Recent transaction & catalog changes"
          summary={
            auditLogsLoaded || auditLogs.length > 0
              ? `${Math.min(auditLogs.length, 30)} recent`
              : auditLogsLoading
              ? 'Loading...'
              : 'Expand to view'
          }
          collapsible
          open={auditLogsSectionOpen}
          onToggle={() => setAuditLogsSectionOpen((v) => !v)}
          bodyClassName="p-3.5 sm:p-4"
        >
          <div className="flex items-center justify-between gap-2 pb-2 mb-1 border-b border-[var(--cm-border)]">
            <span className="text-[11px] text-[var(--cm-text-muted)]">
              Recent activity trail
            </span>
            <button
              type="button"
              disabled={Boolean(auditLogsLoading)}
              onClick={() => void ensureAuditLogsLoaded?.(true)}
              className="inline-flex items-center gap-1 px-2 py-1 text-[11px] font-semibold text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-md cursor-pointer"
            >
              <RefreshCw className={`w-3 h-3 ${auditLogsLoading ? 'animate-spin' : ''}`} />
              Refresh
            </button>
          </div>
          <div className="divide-y divide-[var(--cm-border)] max-h-52 overflow-y-auto">
            {auditLogsLoading && auditLogs.length === 0 ? (
              <div className="py-4 flex items-center justify-center gap-2 text-xs text-[var(--cm-text-muted)]">
                <Loader2 className="w-4 h-4 animate-spin text-[var(--cm-accent)]" />
                <span>Loading audit logs...</span>
              </div>
            ) : auditLogsError && auditLogs.length === 0 ? (
              <div className="py-3 flex items-center justify-between gap-2 text-xs text-[var(--cm-danger)]">
                <span>{auditLogsError}</span>
                <button
                  type="button"
                  onClick={() => void ensureAuditLogsLoaded?.(true)}
                  className="px-2.5 py-1 font-semibold text-[var(--cm-accent-text)] border border-[var(--cm-border)] rounded hover:bg-[var(--cm-bg-hover)] cursor-pointer shrink-0"
                >
                  Retry
                </button>
              </div>
            ) : auditLogs.length === 0 ? (
              <div className="py-3 text-xs text-[var(--cm-text-muted)]">No audit entries yet.</div>
            ) : (
              auditLogs.slice(0, 30).map((log) => (
                <div key={log.id} className="py-2 space-y-0.5 text-xs">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-[var(--cm-text-primary)] truncate">{log.action}</span>
                    <span className="font-mono-num text-[var(--cm-text-muted)] whitespace-nowrap shrink-0">
                      {formatDateTimeKarachi(log.createdAt)}
                    </span>
                  </div>
                  <div className="text-[var(--cm-text-secondary)]">{log.summary}</div>
                </div>
              ))
            )}
          </div>
        </CompactSection>
      </div>

      {/* Non-Destructive JSON Backup Restore Modal (Owner Only) */}
      {showRestoreModal && isOwnerAccess && (
        <div
          className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-center justify-center p-4"
          role="dialog"
          aria-modal="true"
          aria-labelledby="restore-backup-modal-title"
        >
          <div className="w-full max-w-2xl cm-surface border rounded-xl shadow-xl overflow-hidden flex flex-col max-h-[90vh]">
            <div className="px-4 py-3.5 border-b border-[var(--cm-border)] flex items-center justify-between gap-3">
              <div className="flex items-center gap-2 min-w-0">
                <Upload className="w-4 h-4 text-[var(--cm-accent-text)] shrink-0" />
                <h3
                  id="restore-backup-modal-title"
                  className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)] truncate"
                >
                  Restore Shop Backup (Owner Only)
                </h3>
              </div>
              <button
                type="button"
                disabled={restoringBackup}
                onClick={() => {
                  if (restoringBackup) return;
                  setShowRestoreModal(false);
                  resetRestoreState();
                }}
                aria-label="Close restore modal"
                className="p-1.5 rounded-lg text-[var(--cm-text-muted)] hover:bg-[var(--cm-bg-hover)] disabled:opacity-40 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-4 overflow-y-auto space-y-3.5 text-xs">
              <div className="p-3 rounded-lg bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] text-[var(--cm-text-secondary)] space-y-1">
                <div className="font-semibold text-[var(--cm-text-primary)]">
                  Non-Destructive Restore Safeguards
                </div>
                <p>
                  Existing records are never overwritten or deleted. If any document ID in the backup already exists in Firestore, restore stops safely before writing. Credentials, staff/admin logins, and tokens are excluded.
                </p>
              </div>

              <div className="space-y-1.5">
                <label
                  htmlFor="restore-json-file-input"
                  className="block font-medium text-[var(--cm-text-primary)]"
                >
                  Select JSON Backup File (.json)
                </label>
                <input
                  id="restore-json-file-input"
                  ref={restoreFileInputRef}
                  type="file"
                  accept=".json,application/json"
                  disabled={analyzingRestore || restoringBackup}
                  onChange={(e) => void handleRestoreFileSelected(e)}
                  className="block w-full text-xs text-[var(--cm-text-secondary)] file:mr-3 file:py-1.5 file:px-3 file:rounded-lg file:border file:border-[var(--cm-border-strong)] file:bg-[var(--cm-bg-surface)] file:text-xs file:font-semibold file:text-[var(--cm-text-primary)] hover:file:bg-[var(--cm-bg-hover)]"
                />
                {restoreFileName && (
                  <div className="text-[11px] text-[var(--cm-text-muted)]">
                    Selected: <span className="font-mono-num">{restoreFileName}</span>
                  </div>
                )}
              </div>

              {analyzingRestore && (
                <div className="p-3 rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-[var(--cm-text-secondary)]">
                  Validating schema, ownership, references, and checking Firestore for existing IDs...
                </div>
              )}

              {restoreParseError && (
                <div className="p-3 rounded-lg border border-[var(--cm-danger)] bg-[var(--cm-danger-soft)] text-[var(--cm-danger)] flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <div>
                    <div className="font-semibold">Backup Rejected</div>
                    <p className="mt-0.5">{restoreParseError}</p>
                  </div>
                </div>
              )}

              {restorePlan && (
                <div className="space-y-3">
                  <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                    <div className="p-2.5 rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)]">
                      <div className="text-[11px] text-[var(--cm-text-muted)]">Schema Version</div>
                      <div className="font-semibold text-[var(--cm-text-primary)]">
                        v{restorePlan.schemaVersion}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)]">
                      <div className="text-[11px] text-[var(--cm-text-muted)]">In Backup</div>
                      <div className="font-semibold font-mono-num text-[var(--cm-text-primary)]">
                        {formatNumber(restorePlan.totalInFile)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)]">
                      <div className="text-[11px] text-[var(--cm-text-muted)]">Ready to Restore</div>
                      <div className="font-semibold font-mono-num text-[var(--cm-success)]">
                        {formatNumber(restorePlan.totalToRestore)}
                      </div>
                    </div>
                    <div className="p-2.5 rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)]">
                      <div className="text-[11px] text-[var(--cm-text-muted)]">Skipped / Blocked</div>
                      <div className="font-semibold font-mono-num text-[var(--cm-warning)]">
                        {formatNumber(restorePlan.totalSkipped)}
                      </div>
                    </div>
                  </div>

                  {(restorePlan.fifoStats.activeBatchesToRestore > 0 ||
                    restorePlan.fifoStats.exhaustedBatchesToRestore > 0 ||
                    restorePlan.fifoStats.saleItemsWithBatchAllocations > 0) && (
                    <div className="p-2.5 rounded-lg border border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-[11px] text-[var(--cm-text-secondary)]">
                      <span className="font-semibold text-[var(--cm-text-primary)]">
                        FIFO Cost Layer Preservation:
                      </span>{' '}
                      {formatNumber(restorePlan.fifoStats.activeBatchesToRestore)} active +{' '}
                      {formatNumber(restorePlan.fifoStats.exhaustedBatchesToRestore)} exhausted
                      inventory batches, and{' '}
                      {formatNumber(restorePlan.fifoStats.saleItemsWithBatchAllocations)} sale
                      item(s) with batch allocations will be preserved.
                    </div>
                  )}

                  {restorePlan.blockingReason && (
                    <div className="p-3 rounded-lg border border-[var(--cm-danger)] bg-[var(--cm-danger-soft)] text-[var(--cm-danger)] flex items-start gap-2">
                      <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                      <div>
                        <div className="font-semibold">Restore Blocked</div>
                        <p className="mt-0.5">{restorePlan.blockingReason}</p>
                      </div>
                    </div>
                  )}

                  {restorePlan.warnings.length > 0 && (
                    <div className="p-2.5 rounded-lg border border-[var(--cm-warning)] bg-[var(--cm-warning-soft)] text-[var(--cm-warning)] space-y-1">
                      {restorePlan.warnings.map((w, idx) => (
                        <div key={idx}>{w}</div>
                      ))}
                    </div>
                  )}

                  <div className="border border-[var(--cm-border)] rounded-lg overflow-hidden">
                    <div className="max-h-48 overflow-y-auto">
                      <table className="w-full text-left border-collapse text-xs">
                        <thead className="bg-[var(--cm-bg-subtle)] text-[var(--cm-text-muted)] border-b border-[var(--cm-border)]">
                          <tr>
                            <th className="py-1.5 px-2.5 font-medium">Collection</th>
                            <th className="py-1.5 px-2 font-medium text-right">File</th>
                            <th className="py-1.5 px-2 font-medium text-right">Restore</th>
                            <th className="py-1.5 px-2.5 font-medium text-right">Skipped</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-[var(--cm-border)]">
                          {restorePlan.collections.map((col) => (
                            <tr key={col.collection}>
                              <td className="py-1.5 px-2.5 text-[var(--cm-text-primary)]">
                                <div className="font-medium">{col.label}</div>
                                {col.reasons.length > 0 && (
                                  <div className="text-[10px] text-[var(--cm-text-muted)]">
                                    {col.reasons.join(' ')}
                                  </div>
                                )}
                              </td>
                              <td className="py-1.5 px-2 text-right font-mono-num">
                                {formatNumber(col.totalInFile)}
                              </td>
                              <td className="py-1.5 px-2 text-right font-mono-num text-[var(--cm-success)]">
                                {formatNumber(col.toRestore)}
                              </td>
                              <td className="py-1.5 px-2.5 text-right font-mono-num text-[var(--cm-text-muted)]">
                                {formatNumber(col.skippedCount)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                </div>
              )}

              {restoreProgressText && (
                <div className="p-2.5 rounded-lg border border-[var(--cm-accent-border)] bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)] font-medium">
                  {restoreProgressText}
                </div>
              )}

              {restoreExecutionResult && (
                <div
                  className={`p-3 rounded-lg border space-y-1.5 ${
                    restoreExecutionResult.success && restoreExecutionResult.verified
                      ? 'border-[var(--cm-success-border)] bg-[var(--cm-success-soft)] text-[var(--cm-success)]'
                      : 'border-[var(--cm-danger)] bg-[var(--cm-danger-soft)] text-[var(--cm-danger)]'
                  }`}
                >
                  <div className="font-semibold">
                    {restoreExecutionResult.success && restoreExecutionResult.verified
                      ? `Restore Completed & Verified (${formatNumber(restoreExecutionResult.totalWritten)} records written)`
                      : 'Restore Stopped / Partially Applied'}
                  </div>
                  {restoreExecutionResult.failedError && (
                    <p>{restoreExecutionResult.failedError}</p>
                  )}
                  {Object.keys(restoreExecutionResult.succeededCollections).length > 0 && (
                    <div className="text-[11px]">
                      Succeeded:{' '}
                      {Object.entries(restoreExecutionResult.succeededCollections)
                        .map(([col, cnt]) => `${col} (${cnt})`)
                        .join(', ')}
                    </div>
                  )}
                  {Object.keys(restoreExecutionResult.failedCollections).length > 0 && (
                    <div className="text-[11px]">
                      Failed:{' '}
                      {Object.entries(restoreExecutionResult.failedCollections)
                        .map(([col, cnt]) => `${col} (${cnt})`)
                        .join(', ')}
                    </div>
                  )}
                </div>
              )}
            </div>

            <div className="px-4 py-3 border-t border-[var(--cm-border)] flex items-center justify-end gap-2">
              <button
                type="button"
                disabled={restoringBackup}
                onClick={() => {
                  if (restoringBackup) return;
                  setShowRestoreModal(false);
                  resetRestoreState();
                }}
                className="px-3.5 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
              >
                {restoreExecutionResult?.success ? 'Done' : 'Cancel'}
              </button>
              {!restoreExecutionResult?.success && (
                <button
                  type="button"
                  disabled={!restorePlan?.canProceed || restoringBackup || analyzingRestore}
                  onClick={() => void handleConfirmRestore()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  <Upload className="w-3.5 h-3.5" />
                  {restoringBackup ? 'Restoring...' : 'Confirm & Restore'}
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
