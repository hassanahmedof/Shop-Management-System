import { SHEET_TABS, type SheetSyncPayload } from '../../shared/googleSheetsSchema';
import { buildSheetSyncPayload, type ShopSnapshotData } from '../services/googleSheetsMapper';
import {
  EXPORT_PAGINATION_SIZE,
  fetchFullShopSnapshotPaginated,
  type FullLedgerSnapshotCollections,
  type FullSnapshotCountVerification,
} from '../services/ledgerQueryService';
import type {
  Brand,
  Category,
  ExpenseCategory,
  Product,
  ShopSettings,
  Supplier,
} from '../types/shop';
import { getKarachiDateIso } from './formatters';

function formatKarachiFilenameDate(): string {
  const iso = getKarachiDateIso(); // YYYY-MM-DD
  const [y, m, d] = iso.split('-');
  return d && m && y ? `${d}-${m}-${y}` : iso;
}

export interface ManualBackupSnapshotInput {
  settings: ShopSettings | null;
  categories: Category[];
  brands: Brand[];
  suppliers: Supplier[];
  products: Product[];
  expenseCategories: ExpenseCategory[];
  baseLedger: Partial<FullLedgerSnapshotCollections>;
}

export async function buildPaginatedManualBackupPayload(
  shopId: string,
  input: ManualBackupSnapshotInput,
  options?: {
    pageSize?: number;
    onProgress?: (progress: {
      step: number;
      totalSteps: number;
      collection: string;
      loaded: number;
      total: number | null;
    }) => void;
  }
): Promise<{
  payload: Record<string, unknown>;
  recordCount: number;
  verification: Record<keyof FullLedgerSnapshotCollections, FullSnapshotCountVerification>;
}> {
  const fullLedger = await fetchFullShopSnapshotPaginated(shopId, input.baseLedger, {
    pageSize: options?.pageSize ?? EXPORT_PAGINATION_SIZE,
    onProgress: options?.onProgress,
  });

  if (!fullLedger.allMatched) {
    throw new Error(
      'Backup verification failed because some historical records changed or were unreachable during pagination. Please try again.'
    );
  }

  const { sales, saleItems, purchases, purchaseItems, expenses, stockMovements, stockAdjustments } =
    fullLedger.collections;

  const payload = {
    exportedAt: new Date().toISOString(),
    timezone: 'Asia/Karachi',
    currency: 'PKR',
    dateFormat: 'DD-MM-YYYY',
    settings: input.settings,
    categories: input.categories,
    brands: input.brands,
    suppliers: input.suppliers,
    products: input.products,
    sales,
    saleItems,
    purchases,
    purchaseItems,
    expenseCategories: input.expenseCategories,
    expenses,
    stockMovements,
    stockAdjustments,
  };

  const recordCount =
    input.products.length +
    sales.length +
    purchases.length +
    expenses.length +
    stockAdjustments.length;

  return {
    payload,
    recordCount,
    verification: fullLedger.verification,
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
