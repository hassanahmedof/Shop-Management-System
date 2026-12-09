import type { NavSection } from '../types/shop';

export type PreloadablePageId = NavSection | 'staff_portal';

export const PAGE_LOADERS = {
  activity: () =>
    import('../pages/ActivityLogsPage').then((m) => ({ default: m.ActivityLogsPage })),
  analytics: () =>
    import('../pages/AnalyticsPage').then((m) => ({ default: m.AnalyticsPage })),
  dashboard: () =>
    import('../pages/DashboardPage').then((m) => ({ default: m.DashboardPage })),
  expenses: () =>
    import('../pages/ExpensesPage').then((m) => ({ default: m.ExpensesPage })),
  inventory: () =>
    import('../pages/InventoryPage').then((m) => ({ default: m.InventoryPage })),
  products: () =>
    import('../pages/ProductsPage').then((m) => ({ default: m.ProductsPage })),
  purchases: () =>
    import('../pages/PurchasesPage').then((m) => ({ default: m.PurchasesPage })),
  reports: () =>
    import('../pages/ReportsPage').then((m) => ({ default: m.ReportsPage })),
  sales: () =>
    import('../pages/SalesPage').then((m) => ({ default: m.SalesPage })),
  settings: () =>
    import('../pages/SettingsPage').then((m) => ({ default: m.SettingsPage })),
  staff: () =>
    import('../pages/StaffManagementPage').then((m) => ({ default: m.StaffManagementPage })),
  staff_portal: () =>
    import('../pages/StaffPortalView').then((m) => ({ default: m.StaffPortalView })),
  adjustments: () =>
    import('../pages/StockAdjustmentsPage').then((m) => ({ default: m.StockAdjustmentsPage })),
  website_orders: () =>
    import('../pages/WebsiteOrdersPage').then((m) => ({ default: m.WebsiteOrdersPage })),
};

const loadedPages = new Set<string>();
const pendingPagePreloads = new Map<string, Promise<void>>();

export function createLazyPageLoader<K extends PreloadablePageId>(pageId: K) {
  return () =>
    PAGE_LOADERS[pageId]().then((mod) => {
      loadedPages.add(pageId);
      return mod;
    }) as ReturnType<(typeof PAGE_LOADERS)[K]>;
}

export function preloadPageById(pageId: string): Promise<void> {
  if (!pageId || !Object.prototype.hasOwnProperty.call(PAGE_LOADERS, pageId)) {
    return Promise.resolve();
  }

  if (loadedPages.has(pageId)) {
    return Promise.resolve();
  }

  const inFlight = pendingPagePreloads.get(pageId);
  if (inFlight) {
    return inFlight;
  }

  const loader = PAGE_LOADERS[pageId as PreloadablePageId] as () => Promise<unknown>;
  const preloadPromise = Promise.resolve()
    .then(() => loader())
    .then(() => {
      loadedPages.add(pageId);
    })
    .catch(() => {
      // Do not mark failed preloads as loaded so subsequent interactions can retry safely
    })
    .finally(() => {
      pendingPagePreloads.delete(pageId);
    });

  pendingPagePreloads.set(pageId, preloadPromise);
  return preloadPromise;
}
