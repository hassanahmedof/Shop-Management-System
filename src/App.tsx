import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Layout } from './components/Layout';
import { LoginScreen } from './components/LoginScreen';
import { AuthProvider, useAuth } from './contexts/AuthContext';
import { GoogleSheetsSyncProvider } from './contexts/GoogleSheetsSyncContext';
import { OfflineSyncProvider } from './contexts/OfflineSyncContext';
import { ShopDataProvider, useShopData } from './contexts/ShopDataContext';
import { ThemeProvider } from './contexts/ThemeContext';
import { ToastProvider, useToast } from './contexts/ToastContext';
import { initializeDiscordQueueWorker } from './services/discordNotificationService';
import type { NavSection, StaffPortalSection } from './types/shop';
import { createLazyPageLoader, preloadPageById } from './utils/pagePreload';
import type { ReorderDraftPayload } from './utils/reorderDraft';

export { preloadPageById };

const ActivityLogsPage = lazy(createLazyPageLoader('activity'));
const AnalyticsPage = lazy(createLazyPageLoader('analytics'));
const DashboardPage = lazy(createLazyPageLoader('dashboard'));
const ExpensesPage = lazy(createLazyPageLoader('expenses'));
const InventoryPage = lazy(createLazyPageLoader('inventory'));
const ProductsPage = lazy(createLazyPageLoader('products'));
const PurchasesPage = lazy(createLazyPageLoader('purchases'));
const ReportsPage = lazy(createLazyPageLoader('reports'));
const SalesPage = lazy(createLazyPageLoader('sales'));
const SettingsPage = lazy(createLazyPageLoader('settings'));
const StaffManagementPage = lazy(createLazyPageLoader('staff'));
const StaffPortalView = lazy(createLazyPageLoader('staff_portal'));
const StockAdjustmentsPage = lazy(createLazyPageLoader('adjustments'));
const WebsiteOrdersPage = lazy(createLazyPageLoader('website_orders'));

const OWNER_IDLE_PRELOAD_PAGES: readonly NavSection[] = [
  'sales',
  'products',
  'inventory',
  'purchases',
  'expenses',
  'dashboard',
];

const IDLE_PRELOAD_TIMEOUT_MS = 2500;
const IDLE_PRELOAD_FALLBACK_DELAY_MS = 1500;

type NetworkInfoNavigator = Navigator & {
  connection?: {
    saveData?: boolean;
  };
};

function shouldSkipIdlePreload(): boolean {
  if (typeof navigator === 'undefined') return true;
  if (navigator.onLine === false) return true;
  const conn = (navigator as NetworkInfoNavigator).connection;
  if (conn?.saveData === true) return true;
  return false;
}

function OwnerIdlePagePreloader() {
  const { user, sessionRole, shopReady } = useAuth();

  useEffect(() => {
    if (!user || !shopReady || sessionRole !== 'owner') {
      return;
    }
    if (shouldSkipIdlePreload()) {
      return;
    }

    let cancelled = false;
    let idleHandle: number | null = null;
    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    let nextIndex = 0;

    const clearPending = () => {
      if (idleHandle !== null && typeof window.cancelIdleCallback === 'function') {
        window.cancelIdleCallback(idleHandle);
        idleHandle = null;
      }
      if (timeoutHandle !== null) {
        window.clearTimeout(timeoutHandle);
        timeoutHandle = null;
      }
    };

    const onOffline = () => {
      cancelled = true;
      clearPending();
    };

    const scheduleNext = () => {
      if (
        cancelled ||
        nextIndex >= OWNER_IDLE_PRELOAD_PAGES.length ||
        shouldSkipIdlePreload()
      ) {
        return;
      }
      if (typeof window.requestIdleCallback === 'function') {
        idleHandle = window.requestIdleCallback(
          () => {
            idleHandle = null;
            runStep();
          },
          { timeout: IDLE_PRELOAD_TIMEOUT_MS }
        );
      } else {
        timeoutHandle = window.setTimeout(() => {
          timeoutHandle = null;
          runStep();
        }, IDLE_PRELOAD_FALLBACK_DELAY_MS);
      }
    };

    const runStep = () => {
      if (
        cancelled ||
        nextIndex >= OWNER_IDLE_PRELOAD_PAGES.length ||
        shouldSkipIdlePreload()
      ) {
        return;
      }
      const pageId = OWNER_IDLE_PRELOAD_PAGES[nextIndex];
      nextIndex += 1;
      try {
        void preloadPageById(pageId);
      } catch {
        return;
      }
      if (!cancelled && nextIndex < OWNER_IDLE_PRELOAD_PAGES.length && !shouldSkipIdlePreload()) {
        scheduleNext();
      }
    };

    window.addEventListener('offline', onOffline);
    scheduleNext();

    return () => {
      cancelled = true;
      clearPending();
      window.removeEventListener('offline', onOffline);
    };
  }, [user, sessionRole, shopReady]);

  return null;
}

function PageSuspenseFallback() {
  return (
    <div className="cm-surface border rounded-xl p-6 text-sm text-[var(--cm-text-secondary)]">
      Loading view...
    </div>
  );
}

const RESTRICTED_STAFF_PREFIXES = [
  '/admin',
  '/staff',
  '/products',
  '/inventory',
  '/purchases',
  '/expenses',
  '/adjustments',
  '/analytics',
  '/reports',
  '/activity',
  '/settings',
  '/website-orders',
];

function isRestrictedPathForStaff(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return RESTRICTED_STAFF_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}/`)
  );
}

export function OwnerLowStockLoginNotifier({ onNavigate }: { onNavigate: (section: NavSection) => void }) {
  const { user, sessionRole, shopReady } = useAuth();
  const { products, loading } = useShopData();
  const { showToast, clearToasts } = useToast();
  const notifiedFallbackRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    if (!user || sessionRole !== 'owner') {
      clearToasts();
      return;
    }
    if (!shopReady || loading) return;

    const sessionKey = `cm_low_stock_notified_${user.uid}`;
    let alreadyNotified = false;
    let canUseSessionStorage = true;
    try {
      alreadyNotified = sessionStorage.getItem(sessionKey) === '1';
    } catch {
      canUseSessionStorage = false;
      alreadyNotified = notifiedFallbackRef.current.has(sessionKey);
    }
    if (alreadyNotified) return;

    const activeProducts = products.filter((p) => p.isActive !== false);
    const outOfStockCount = activeProducts.filter((p) => p.currentStock <= 0).length;
    const lowStockCount = activeProducts.filter(
      (p) => p.currentStock > 0 && p.currentStock <= p.minStockLevel
    ).length;
    const totalAlerts = outOfStockCount + lowStockCount;

    if (totalAlerts <= 0) return;

    const summaryParts: string[] = [];
    if (outOfStockCount > 0) {
      summaryParts.push(`${outOfStockCount} out of stock`);
    }
    if (lowStockCount > 0) {
      summaryParts.push(`${lowStockCount} at or below min stock level`);
    }

    showToast({
      id: `low-stock-login-${user.uid}`,
      title: 'Low Stock Alert',
      tone: outOfStockCount > 0 ? 'error' : 'warning',
      message: `${totalAlerts} ${totalAlerts === 1 ? 'product requires' : 'products require'} immediate inventory review (${summaryParts.join(', ')}).`,
      actionLabel: 'Review Inventory',
      onAction: () => onNavigate('inventory'),
      durationMs: 15000,
    });

    if (canUseSessionStorage) {
      try {
        sessionStorage.setItem(sessionKey, '1');
      } catch {
        notifiedFallbackRef.current.add(sessionKey);
      }
    } else {
      notifiedFallbackRef.current.add(sessionKey);
    }
  }, [user, sessionRole, shopReady, loading, products, showToast, clearToasts, onNavigate]);

  useEffect(() => {
    return () => {
      clearToasts();
    };
  }, [clearToasts]);

  return null;
}

function MainApp() {
  const { user, sessionRole, loading, initializingShop, shopReady, signingOut, authError, retryInitialization, logout } = useAuth();
  const [activeSection, setActiveSection] = useState<NavSection>('dashboard');
  const [staffSection, setStaffSection] = useState<StaffPortalSection>('dashboard');
  const [currentPath, setCurrentPath] = useState(() => window.location.pathname);
  const [pendingReorderDraft, setPendingReorderDraft] = useState<ReorderDraftPayload | null>(null);

  const handleCreateReorderDraft = useCallback((draft: ReorderDraftPayload) => {
    setPendingReorderDraft(draft);
    setActiveSection('purchases');
  }, []);

  const handleConsumeReorderDraft = useCallback(() => {
    setPendingReorderDraft(null);
  }, []);

  useEffect(() => {
    const onPopState = () => setCurrentPath(window.location.pathname);
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  useEffect(() => {
    if (!user || signingOut) return;
    return initializeDiscordQueueWorker();
  }, [user, signingOut]);

  if (loading || initializingShop || signingOut) {
    return (
      <div className="min-h-screen bg-[var(--cm-bg-app)] flex items-center justify-center p-6">
        <div className="text-sm text-[var(--cm-text-secondary)] font-medium">
          {signingOut ? 'Signing out...' : 'Loading shop workspace...'}
        </div>
      </div>
    );
  }

  if (!user) {
    return <LoginScreen />;
  }

  if (!shopReady) {
    return (
      <div className="min-h-screen bg-[var(--cm-bg-app)] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] rounded-xl p-6 space-y-4">
          <h2 className="text-base font-semibold text-[var(--cm-text-primary)]">Unable to open shop workspace</h2>
          <p className="text-sm text-[var(--cm-text-secondary)] break-words">
            {authError || 'Please retry initializing your shop database.'}
          </p>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => void retryInitialization()}
              className="px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg cursor-pointer"
            >
              Retry
            </button>
            <button
              type="button"
              onClick={() => void logout()}
              className="px-4 py-2 text-sm font-medium text-[var(--cm-text-secondary)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-subtle)] rounded-lg cursor-pointer"
            >
              Sign Out
            </button>
          </div>
        </div>
      </div>
    );
  }

  // Strict Role-Based Portal Routing: Sales Staff can ONLY render StaffPortalView and are blocked from Admin URLs
  if (sessionRole === 'sales_staff') {
    if (isRestrictedPathForStaff(currentPath)) {
      return (
        <div className="min-h-screen bg-[var(--cm-bg-app)] flex items-center justify-center p-6">
          <div className="max-w-md w-full bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] rounded-xl p-6 space-y-4">
            <h2 className="text-base font-semibold text-[var(--cm-danger)]">Access Denied</h2>
            <p className="text-sm text-[var(--cm-text-secondary)]">
              Sales Staff accounts are not authorized to access Owner/Admin pages, business analytics, or system settings.
            </p>
            <button
              type="button"
              onClick={() => {
                window.history.replaceState(null, '', '/');
                setCurrentPath('/');
              }}
              className="px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg cursor-pointer"
            >
              Return to Sales Staff Portal
            </button>
          </div>
        </div>
      );
    }

    return (
      <ShopDataProvider>
        <OfflineSyncProvider>
          <Layout
            activeSection={staffSection}
            onNavigate={(s) => setStaffSection(s as StaffPortalSection)}
          >
            <Suspense fallback={<PageSuspenseFallback />}>
              <StaffPortalView activeSection={staffSection} onNavigate={setStaffSection} />
            </Suspense>
          </Layout>
        </OfflineSyncProvider>
      </ShopDataProvider>
    );
  }

  if (sessionRole !== 'owner') {
    return (
      <div className="min-h-screen bg-[var(--cm-bg-app)] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-[var(--cm-bg-surface)] border border-[var(--cm-border)] rounded-xl p-6 space-y-4">
          <h2 className="text-base font-semibold text-[var(--cm-danger)]">Access Denied</h2>
          <p className="text-sm text-[var(--cm-text-secondary)] break-words">
            {authError ||
              'Access Denied. This account is not authorized to access the Owner/Admin panel.'}
          </p>
          <button
            type="button"
            onClick={() => void logout()}
            className="px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] rounded-lg cursor-pointer"
          >
            Sign Out
          </button>
        </div>
      </div>
    );
  }

  const renderOwnerPage = () => {
    switch (activeSection) {
      case 'dashboard':
        return (
          <DashboardPage
            onNavigate={setActiveSection}
            onCreateReorderDraft={handleCreateReorderDraft}
          />
        );
      case 'sales':
        return <SalesPage />;
      case 'website_orders':
        return <WebsiteOrdersPage />;
      case 'staff':
        return <StaffManagementPage />;
      case 'products':
        return <ProductsPage onOpenCatalogSettings={() => setActiveSection('settings')} />;
      case 'inventory':
        return <InventoryPage />;
      case 'purchases':
        return (
          <PurchasesPage
            pendingReorderDraft={pendingReorderDraft}
            onConsumeReorderDraft={handleConsumeReorderDraft}
          />
        );
      case 'expenses':
        return <ExpensesPage />;
      case 'adjustments':
        return <StockAdjustmentsPage />;
      case 'analytics':
        return <AnalyticsPage />;
      case 'reports':
        return <ReportsPage />;
      case 'activity':
        return <ActivityLogsPage />;
      case 'settings':
        return <SettingsPage />;
    }
  };

  return (
    <ShopDataProvider>
      <OfflineSyncProvider>
        <GoogleSheetsSyncProvider onNavigateToSettings={() => setActiveSection('settings')}>
          <OwnerLowStockLoginNotifier onNavigate={setActiveSection} />
          <OwnerIdlePagePreloader />
          <Layout
            activeSection={activeSection}
            onNavigate={(s) => setActiveSection(s as NavSection)}
          >
            <Suspense fallback={<PageSuspenseFallback />}>{renderOwnerPage()}</Suspense>
          </Layout>
        </GoogleSheetsSyncProvider>
      </OfflineSyncProvider>
    </ShopDataProvider>
  );
}

export default function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <ToastProvider>
          <AuthProvider>
            <MainApp />
          </AuthProvider>
        </ToastProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}
