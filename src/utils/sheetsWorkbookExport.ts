import { SHEET_TABS, type SheetSyncPayload } from '../../shared/googleSheetsSchema';
import {
  fetchCompleteShopBackupSnapshot,
  type BackupProgressEvent,
} from '../services/backupService';
import { buildSheetSyncPayload, type ShopSnapshotData } from '../services/googleSheetsMapper';
import {
  EXPORT_PAGINATION_SIZE,
  type FullLedgerSnapshotCollections,
  type FullSnapshotCountVerification,
} from '../services/ledgerQueryService';
import type {
  Brand,
  Category,
  Customer,
  CustomerCredit,
  CustomerPayment,
  ExpenseCategory,
  InventoryBatch,
  OwnerWithdrawal,
  Product,
  ProductTemplate,
  PurchaseReturn,
  SaleReturn,
  ShopSettings,
  StorefrontMeta,
  Supplier,
  SupplierCredit,
  WebsiteOrder,
} from '../types/shop';
import { getKarachiDateIso } from './formatters';

function formatKarachiFilenameDate(): string {
  const iso = getKarachiDateIso(); // YYYY-MM-DD
  const [y, m, d] = iso.split('-');
  return d && m && y ? `${d}-${m}-${y}` : iso;
}

export interface ManualBackupSnapshotInput {
  settings: ShopSettings | null;
  storefrontMeta?: StorefrontMeta | null;
  categories: Category[];
  brands: Brand[];
  productTemplates?: ProductTemplate[];
  suppliers: Supplier[];
  customers?: Customer[];
  customerPayments?: CustomerPayment[];
  customerCredits?: CustomerCredit[];
  salesReturns?: SaleReturn[];
  products: Product[];
  expenseCategories: ExpenseCategory[];
  inventoryBatches?: InventoryBatch[];
  purchaseReturns?: PurchaseReturn[];
  supplierCredits?: SupplierCredit[];
  ownerWithdrawals?: OwnerWithdrawal[];
  websiteOrders?: WebsiteOrder[];
  baseLedger: Partial<FullLedgerSnapshotCollections>;
}

export async function buildPaginatedManualBackupPayload(
  shopId: string,
  input: ManualBackupSnapshotInput,
  options?: {
    pageSize?: number;
    onProgress?: (progress: BackupProgressEvent) => void;
  }
): Promise<{
  payload: Record<string, unknown>;
  recordCount: number;
  totalDocuments: number;
  verification: Record<string, FullSnapshotCountVerification>;
}> {
  const snapshot = await fetchCompleteShopBackupSnapshot(
    shopId,
    {
      settings: input.settings,
      storefrontMeta: input.storefrontMeta,
      categories: input.categories,
      brands: input.brands,
      productTemplates: input.productTemplates,
      suppliers: input.suppliers,
      customers: input.customers,
      customerPayments: input.customerPayments,
      customerCredits: input.customerCredits,
      salesReturns: input.salesReturns,
      products: input.products,
      expenseCategories: input.expenseCategories,
      inventoryBatches: input.inventoryBatches,
      purchaseReturns: input.purchaseReturns,
      supplierCredits: input.supplierCredits,
      ownerWithdrawals: input.ownerWithdrawals,
      websiteOrders: input.websiteOrders,
      baseLedger: input.baseLedger,
    },
    {
      pageSize: options?.pageSize ?? EXPORT_PAGINATION_SIZE,
      onProgress: options?.onProgress,
    }
  );

  const collectionCounts = {
    settings: snapshot.settings ? 1 : 0,
    storefrontMeta: snapshot.storefrontMeta ? 1 : 0,
    categories: snapshot.categories.length,
    brands: snapshot.brands.length,
    productTemplates: snapshot.productTemplates.length,
    suppliers: snapshot.suppliers.length,
    customers: snapshot.customers.length,
    customerPayments: snapshot.customerPayments.length,
    customerCredits: snapshot.customerCredits.length,
    products: snapshot.products.length,
    expenseCategories: snapshot.expenseCategories.length,
    inventoryBatches: snapshot.inventoryBatches.length,
    purchases: snapshot.purchases.length,
    purchaseItems: snapshot.purchaseItems.length,
    purchaseReturns: snapshot.purchaseReturns.length,
    supplierCredits: snapshot.supplierCredits.length,
    ownerWithdrawals: snapshot.ownerWithdrawals.length,
    sales: snapshot.sales.length,
    saleItems: snapshot.saleItems.length,
    salesReturns: snapshot.salesReturns.length,
    expenses: snapshot.expenses.length,
    stockMovements: snapshot.stockMovements.length,
    stockAdjustments: snapshot.stockAdjustments.length,
    websiteOrders: snapshot.websiteOrders.length,
  };

  const totalDocuments = Object.values(collectionCounts).reduce((sum, n) => sum + n, 0);

  const payload: Record<string, unknown> = {
    schemaVersion: 2,
    app: 'CareMart',
    shopId,
    exportedAt: new Date().toISOString(),
    timezone: 'Asia/Karachi',
    currency: 'PKR',
    dateFormat: 'DD-MM-YYYY',
    settings: snapshot.settings,
    storefrontMeta: snapshot.storefrontMeta,
    categories: snapshot.categories,
    brands: snapshot.brands,
    productTemplates: snapshot.productTemplates,
    suppliers: snapshot.suppliers,
    customers: snapshot.customers,
    customerPayments: snapshot.customerPayments,
    customerCredits: snapshot.customerCredits,
    products: snapshot.products,
    sales: snapshot.sales,
    saleItems: snapshot.saleItems,
    salesReturns: snapshot.salesReturns,
    purchases: snapshot.purchases,
    purchaseItems: snapshot.purchaseItems,
    purchaseReturns: snapshot.purchaseReturns,
    supplierCredits: snapshot.supplierCredits,
    ownerWithdrawals: snapshot.ownerWithdrawals,
    expenseCategories: snapshot.expenseCategories,
    expenses: snapshot.expenses,
    stockMovements: snapshot.stockMovements,
    stockAdjustments: snapshot.stockAdjustments,
    inventoryBatches: snapshot.inventoryBatches,
    websiteOrders: snapshot.websiteOrders,
    collectionCounts,
  };

  const recordCount =
    snapshot.products.length +
    snapshot.sales.length +
    snapshot.salesReturns.length +
    snapshot.purchases.length +
    snapshot.expenses.length +
    snapshot.stockAdjustments.length +
    snapshot.purchaseReturns.length +
    snapshot.ownerWithdrawals.length;

  return {
    payload,
    recordCount,
    totalDocuments,
    verification: snapshot.verification,
  };
}

export async function exportAllTabsWorkbook(data: ShopSnapshotData): Promise<{
  filename: string;
  totalRows: number;
  tabCount: number;
}> {
  const XLSX = await import('xlsx');
  const allTabNames = SHEET_TABS.map((t) => t.name);
  const payload: SheetSyncPayload = buildSheetSyncPayload(data, allTabNames);
  const workbook = XLSX.utils.book_new();

  let totalRows = 0;

  for (const tab of SHEET_TABS) {
    const rows = payload[tab.name] || [];
    totalRows += rows.length;

    const sheetData = [[...tab.headers], ...rows];
    const worksheet = XLSX.utils.aoa_to_sheet(sheetData);
    worksheet['!cols'] = tab.columnWidths.map((px) => ({
      wch: Math.max(10, Math.round(px / 7)),
    }));

    // Excel tab titles allow max 31 characters and exclude : \ / ? * [ ]
    const safeTitle = tab.name.replace(/[:\\/?*[\]]/g, '').slice(0, 31);
    XLSX.utils.book_append_sheet(workbook, worksheet, safeTitle);
  }

  const filename = `CareMart_Business_Records_${formatKarachiFilenameDate()}.xlsx`;
  XLSX.writeFile(workbook, filename);

  return {
    filename,
    totalRows,
    tabCount: SHEET_TABS.length,
  };
}
