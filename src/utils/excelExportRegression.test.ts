import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as XlsxModule from 'xlsx';
import { SHEET_TABS } from '../../shared/googleSheetsSchema';
import type { ShopSnapshotData } from '../services/googleSheetsMapper';
vi.mock('../lib/firebase', () => ({
  db: {},
  auth: { currentUser: null },
}));

import { buildReportData, exportReportExcel } from './reports';
import { exportAllTabsWorkbook } from './sheetsWorkbookExport';

const capture = vi.hoisted(() => ({
  written: [] as Array<{ filename: string; workbook: XlsxModule.WorkBook }>,
}));

vi.mock('xlsx', async () => {
  const actual = await vi.importActual<typeof import('xlsx')>('xlsx');
  return {
    ...actual,
    writeFile: vi.fn((wb: XlsxModule.WorkBook, filename: string) => {
      capture.written.push({ filename, workbook: wb });
    }),
  };
});

describe('Excel export compatibility regression (real xlsx serialization)', () => {
  beforeEach(() => {
    capture.written = [];
  });

  it('exports all 16 workbook tabs with exact headers, column widths, and readable xlsx bytes', async () => {
    const XLSX = await import('xlsx');
    const snapshot: ShopSnapshotData = {
      products: [
        {
          id: 'p_1',
          ownerUid: 'shop_1',
          name: 'Baby Lotion 200ml',
          categoryId: 'cat_1',
          categoryName: 'Baby Care',
          brandId: 'br_1',
          brandName: 'CareCo',
          purchasePrice: 150,
          salePrice: 220,
          wholesalePrice: 200,
          currentStock: 18,
          minStockLevel: 5,
          maxStockLevel: 50,
          unit: 'Bottle',
          baseUnit: 'Bottle',
          supplierId: 'sup_1',
          supplierName: 'Main Distributor',
          expiryDate: '2027-06-30',
          profitMarginPct: 31.82,
          isActive: true,
        },
      ],
      sales: [
        {
          id: 'sale_1',
          ownerUid: 'shop_1',
          saleNumber: 'SL-1001',
          saleDate: '2026-12-01',
          saleDateTime: '01-12-2026 14:30',
          paymentMethod: 'Cash',
          totalAmount: 440,
          totalCost: 300,
          totalProfit: 140,
          totalQuantity: 2,
          itemCount: 1,
          notes: 'Counter sale',
          status: 'completed',
        },
      ],
      saleItems: [
        {
          id: 'si_1',
          ownerUid: 'shop_1',
          saleId: 'sale_1',
          productId: 'p_1',
          productName: 'Baby Lotion 200ml',
          categoryId: 'cat_1',
          categoryName: 'Baby Care',
          brandId: 'br_1',
          brandName: 'CareCo',
          quantity: 2,
          salePricePerUnit: 220,
          purchasePriceAtSale: 150,
          lineTotal: 440,
          lineCost: 300,
          lineProfit: 140,
          saleDate: '2026-12-01',
          status: 'completed',
        },
      ],
      purchases: [],
      purchaseItems: [],
      expenses: [],
      stockMovements: [],
      stockAdjustments: [],
      suppliers: [],
      categories: [{ id: 'cat_1', ownerUid: 'shop_1', name: 'Baby Care', description: '' }],
      brands: [{ id: 'br_1', ownerUid: 'shop_1', name: 'CareCo', categoryIds: ['cat_1'], isActive: true }],
      staffMembers: [],
    };

    const result = await exportAllTabsWorkbook(snapshot);

    expect(result.tabCount).toBe(16);
    expect(result.filename).toMatch(/^CareMart_Business_Records_\d{2}-\d{2}-\d{4}\.xlsx$/);
    expect(capture.written).toHaveLength(1);

    const { workbook } = capture.written[0];
    expect(workbook.SheetNames).toEqual(SHEET_TABS.map((t) => t.name.slice(0, 31)));

    // Verify Products tab headers & column widths
    const productsSheet = workbook.Sheets['Products'];
    expect(productsSheet['!cols']?.length).toBe(SHEET_TABS[0].headers.length);

    // Round-trip write -> read in memory to ensure valid OOXML workbook output
    const bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const parsed = XLSX.read(bytes, { type: 'array' });
    const prodRows = XLSX.utils.sheet_to_json<unknown[]>(parsed.Sheets['Products'], { header: 1 });
    expect(prodRows[0]).toEqual([...SHEET_TABS[0].headers]);
    expect(prodRows[1]?.[0]).toBe('p_1');
    expect(prodRows[1]?.[1]).toBe('Baby Lotion 200ml');
    expect(prodRows[1]?.[5]).toBe(220);

    const salesRows = XLSX.utils.sheet_to_json<unknown[]>(parsed.Sheets['Sales'], { header: 1 });
    expect(salesRows[1]?.[3]).toBe(440);
  });

  it('exports single financial report Excel sheet with summary lines, headers, and numeric rows', async () => {
    const XLSX = await import('xlsx');
    const report = buildReportData('sales', {
      fromDate: '2026-12-01',
      toDate: '2026-12-07',
      settings: null,
      products: [],
      sales: [
        {
          id: 's_1',
          ownerUid: 'shop_1',
          saleNumber: 'SL-500',
          saleDate: '2026-12-05',
          saleDateTime: '05-12-2026 11:15',
          paymentMethod: 'Online',
          totalAmount: 1250,
          totalCost: 900,
          totalProfit: 350,
          totalQuantity: 5,
          itemCount: 2,
          notes: '',
          status: 'completed',
        },
      ],
      saleItems: [],
      purchases: [],
      expenses: [],
      stockMovements: [],
    });

    await exportReportExcel(report, 'CareMart Test Shop');
    expect(capture.written).toHaveLength(1);
    const { filename, workbook } = capture.written[0];
    expect(filename).toMatch(/^sales_report_\d{4}-\d{2}-\d{2}\.xlsx$/);

    const bytes = XLSX.write(workbook, { type: 'array', bookType: 'xlsx' }) as ArrayBuffer;
    const parsed = XLSX.read(bytes, { type: 'array' });
    const rows = XLSX.utils.sheet_to_json<unknown[]>(parsed.Sheets['Sales Report'], { header: 1 });

    expect(rows[0]?.[0]).toBe('CareMart Test Shop');
    expect(rows[1]?.[0]).toBe('Sales Report');
    expect(rows.some((r) => r[0] === 'Total Revenue')).toBe(true);
    expect(rows.some((r) => r[1] === 'SL-500' && r[2] === 'Retail' && r[8] === 1250)).toBe(true);
  });
});
