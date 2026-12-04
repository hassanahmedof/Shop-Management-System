import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/firebase', () => ({
  db: { type: 'firestore-mock' },
  handleFirestoreError: (err: unknown) => {
    throw err;
  },
  OperationType: {
    LIST: 'list',
    GET: 'get',
    WRITE: 'write',
    DELETE: 'delete',
  },
}));

import type { Brand, Category, Product, ProductTemplate, StaffCatalogItem, StaffMember, StockAdjustment } from '../types/shop';
import { mapStockAdjustmentsRows } from './googleSheetsMapper';
import {
  evaluateLowInventoryStateTransitions,
  seedLowInventoryBaseline,
} from './lowInventoryNotificationService';
import {
  createAndEnqueueOfflineSale,
  getQueuedOfflineSales,
  loadCachedOwnerCatalog,
  loadCachedStaffCatalog,
  saveCachedOwnerCatalog,
  saveCachedStaffCatalog,
} from './offlineSyncService';
import {
  ACTIVE_WEBSITE_ORDER_STATUSES,
  AUDIT_LOGS_LIVE_LIMIT,
  BACKUPS_LIVE_LIMIT,
  HISTORICAL_WEBSITE_ORDER_STATUSES,
  STAFF_SALES_LIVE_LIMIT,
  STOCK_ADJUSTMENTS_LIVE_LIMIT,
  getKarachiDayTimestampRange,
  mergeByIdKeepingPrimary,
} from './historyPaginationService';

function makeProduct(index: number, overrides: Partial<Product> = {}): Product {
  return {
    id: `prod_${index}`,
    ownerUid: 'shop_scale_1',
    name: `Sample Product Number ${index}`,
    categoryId: 'cat_1',
    categoryName: 'Groceries',
    brandId: 'brand_1',
    brandName: 'CareMart Brand',
    purchasePrice: 80,
    salePrice: 120,
    wholesalePrice: 105,
    currentStock: 50,
    minStockLevel: 10,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    packagingUnits: [
      {
        unitName: 'Carton',
        conversionQty: 12,
        purchasePrice: 960,
        salePrice: 1400,
        wholesalePrice: 1260,
        allowPurchase: true,
        allowSale: true,
      },
    ],
    originType: 'local',
    bottleSize: '500ml',
    storageLocation: 'Rack A1',
    isReturnable: false,
    expiryDate: '',
    profitMarginPct: 50,
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    isActive: true,
    ...overrides,
  };
}

function makeStaffMember(): StaffMember {
  return {
    id: 'staff_1',
    ownerUid: 'shop_scale_1',
    shopId: 'shop_scale_1',
    shopCode: 'CM01',
    authUid: 'staff_uid_1',
    name: 'Test Cashier',
    username: 'cashier1',
    usernameLower: 'cashier1',
    phone: '03001234567',
    role: 'sales_staff',
    isActive: true,
    loginVersion: 1,
    permissions: {
      canAddSales: true,
      canViewStock: true,
      canViewOwnSales: true,
    },
  };
}

describe('Group 1 scalability optimizations', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('defines all required composite indexes in firestore.indexes.json for Group 1 queries', () => {
    const raw = readFileSync(resolve(process.cwd(), 'firestore.indexes.json'), 'utf8');
    const parsed = JSON.parse(raw) as {
      indexes: Array<{
        collectionGroup: string;
        fields: Array<{ fieldPath: string; order: string }>;
      }>;
    };

    const hasIndex = (
      collectionGroup: string,
      expectedFields: Array<{ fieldPath: string; order: 'ASCENDING' | 'DESCENDING' }>
    ) =>
      parsed.indexes.some(
        (idx) =>
          idx.collectionGroup === collectionGroup &&
          idx.fields.length === expectedFields.length &&
          idx.fields.every(
            (f, i) =>
              f.fieldPath === expectedFields[i].fieldPath &&
              f.order === expectedFields[i].order
          )
      );

    // Delete-guard limit(1) queries
    expect(
      hasIndex('products', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'supplierId', order: 'ASCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('purchases', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'supplierId', order: 'ASCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('saleItems', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'productId', order: 'ASCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('purchaseItems', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'productId', order: 'ASCENDING' },
      ])
    ).toBe(true);

    // Bounded live listeners & cursor pagination queries
    expect(
      hasIndex('auditLogs', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('backups', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('stockAdjustments', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('websiteOrders', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'status', order: 'ASCENDING' },
        { fieldPath: 'createdAt', order: 'DESCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('staffSales', [
        { fieldPath: 'ownerUid', order: 'ASCENDING' },
        { fieldPath: 'syncedToLedger', order: 'ASCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('staffSales', [
        { fieldPath: 'staffAuthUid', order: 'ASCENDING' },
        { fieldPath: 'saleDate', order: 'DESCENDING' },
      ])
    ).toBe(true);
    expect(
      hasIndex('staffSales', [
        { fieldPath: 'staffAuthUid', order: 'ASCENDING' },
        { fieldPath: 'status', order: 'ASCENDING' },
      ])
    ).toBe(true);
  });

  it('exports expected Group 1 bounded limits, PKT day range helper, and deduplicating merge helper', () => {
    expect(AUDIT_LOGS_LIVE_LIMIT).toBe(100);
    expect(BACKUPS_LIVE_LIMIT).toBe(50);
    expect(STOCK_ADJUSTMENTS_LIVE_LIMIT).toBe(100);
    expect(STAFF_SALES_LIVE_LIMIT).toBe(100);
    expect(ACTIVE_WEBSITE_ORDER_STATUSES).toEqual([
      'Pending Confirmation',
      'Confirmed',
      'Out for Delivery',
    ]);
    expect(HISTORICAL_WEBSITE_ORDER_STATUSES).toEqual(['Delivered', 'Cancelled/Rejected']);

    const range = getKarachiDayTimestampRange('2026-12-04');
    expect(range).not.toBeNull();
    // 2026-12-04 00:00:00 PKT = 2026-12-03T19:00:00.000Z
    expect(range?.start.toDate().toISOString()).toBe('2026-12-03T19:00:00.000Z');
    // 2026-12-04 23:59:59.999 PKT = 2026-12-04T18:59:59.999Z
    expect(range?.end.toDate().toISOString()).toBe('2026-12-04T18:59:59.999Z');
    expect(getKarachiDayTimestampRange('invalid-date')).toBeNull();

    const merged = mergeByIdKeepingPrimary(
      [
        { id: 'ord_1', val: 'live_new' },
        { id: 'ord_2', val: 'live_active' },
      ],
      [
        { id: 'ord_1', val: 'stale_historical' },
        { id: 'ord_3', val: 'older_historical' },
      ]
    );
    expect(merged).toEqual([
      { id: 'ord_1', val: 'live_new' },
      { id: 'ord_2', val: 'live_active' },
      { id: 'ord_3', val: 'older_historical' },
    ]);
  });

  it('prevents localStorage quota exhaustion on 10,000 products for owner catalog, staff catalog, and low-inventory state', () => {
    const products10k = Array.from({ length: 10_000 }, (_, i) => makeProduct(i + 1));
    const categories: Category[] = [{ id: 'cat_1', ownerUid: 'shop_scale_1', name: 'Groceries', description: '' }];
    const brands: Brand[] = [{ id: 'brand_1', ownerUid: 'shop_scale_1', name: 'CareMart', categoryIds: ['cat_1'], isActive: true }];
    const templates: ProductTemplate[] = [];

    // 1. Owner catalog metadata replaces multi-MB arrays with compact ~180 byte presence metadata
    saveCachedOwnerCatalog('shop_scale_1', {
      categories,
      brands,
      products: products10k,
      productTemplates: templates,
    });
    const rawOwnerCache = localStorage.getItem('cm_owner_catalog_v1_shop_scale_1') || '';
    expect(rawOwnerCache.length).toBeGreaterThan(0);
    expect(rawOwnerCache.length).toBeLessThan(500);
    const loadedOwner = loadCachedOwnerCatalog('shop_scale_1');
    expect(loadedOwner?.hasCategories).toBe(true);
    expect(loadedOwner?.hasBrands).toBe(true);
    expect(loadedOwner?.hasProducts).toBe(true);
    expect(loadedOwner?.hasTemplates).toBe(false);

    // 2. Staff catalog skips multi-MB storage & preserves space for offline sales queue even under QuotaExceededError
    const oversizedStaffCatalog: StaffCatalogItem[] = products10k.map((p) => ({
      id: p.id,
      ownerUid: p.ownerUid,
      productId: p.id,
      name: p.name,
      categoryName: p.categoryName,
      brandName: p.brandName,
      salePrice: p.salePrice,
      wholesalePrice: p.wholesalePrice,
      currentStock: p.currentStock,
      unit: p.unit,
      baseUnit: p.baseUnit,
      packagingUnits: p.packagingUnits,
      isActive: true,
      allowedStaffUids: ['staff_uid_1'],
    }));
    saveCachedStaffCatalog('shop_scale_1', 'staff_uid_1', oversizedStaffCatalog);
    expect(localStorage.getItem('cm_offline_staff_catalog_shop_scale_1_staff_uid_1')).toBeNull();
    expect(loadCachedStaffCatalog('shop_scale_1', 'staff_uid_1')).toEqual([]);

    // Small staff catalog caches normally, and QuotaExceededError on offline sale queue evicts non-critical caches and retries once
    saveCachedStaffCatalog('shop_scale_1', 'staff_uid_1', oversizedStaffCatalog.slice(0, 5));
    expect(localStorage.getItem('cm_offline_staff_catalog_shop_scale_1_staff_uid_1')).not.toBeNull();

    const originalSetItem = Storage.prototype.setItem;
    let firstQueueAttempt = true;
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string
    ) {
      if (key.startsWith('cm_offline_sale_queue_') && firstQueueAttempt) {
        firstQueueAttempt = false;
        throw new DOMException('QuotaExceededError', 'QuotaExceededError');
      }
      return originalSetItem.call(this, key, value);
    });

    const catalogMap = new Map(oversizedStaffCatalog.slice(0, 5).map((item) => [item.productId, item]));
    createAndEnqueueOfflineSale('shop_scale_1', makeStaffMember(), catalogMap, {
      saleDate: '2026-12-04',
      paymentMethod: 'Cash',
      notes: 'Offline test bill',
      items: [{ productId: 'prod_1', quantity: 1 }],
    });
    expect(localStorage.getItem('cm_offline_staff_catalog_shop_scale_1_staff_uid_1')).toBeNull();
    expect(getQueuedOfflineSales('shop_scale_1', 'staff_uid_1')).toHaveLength(1);

    // 3. Low-inventory state omits untripped healthy products across 10,000 items while tracking low & recovered episodes
    vi.restoreAllMocks();
    seedLowInventoryBaseline('shop_scale_1', products10k);
    const rawLowState = localStorage.getItem('cm_low_stock_state_v1_shop_scale_1') || '';
    expect(rawLowState.length).toBeLessThan(100);

    // Drop product 42 below minStockLevel -> triggers episode 1
    const updatedLow = [...products10k];
    updatedLow[41] = makeProduct(42, { currentStock: 5, minStockLevel: 10 });
    const ep1 = evaluateLowInventoryStateTransitions('shop_scale_1', updatedLow);
    expect(ep1).toEqual([{ productId: 'prod_42', episodeSeq: 1 }]);

    // Replenish product 42 -> retains episodeSeq=1 in 'ok' state so future drop creates episode 2
    const updatedOk = [...products10k];
    const epNone = evaluateLowInventoryStateTransitions('shop_scale_1', updatedOk);
    expect(epNone).toEqual([]);
    const updatedLowAgain = [...products10k];
    updatedLowAgain[41] = makeProduct(42, { currentStock: 4, minStockLevel: 10 });
    const ep2 = evaluateLowInventoryStateTransitions('shop_scale_1', updatedLowAgain);
    expect(ep2).toEqual([{ productId: 'prod_42', episodeSeq: 2 }]);
  });

  it('merges live 100-item stockAdjustments with full historical export (>100 rows) without duplicates for Google Sheets', () => {
    const fullHistory: StockAdjustment[] = Array.from({ length: 150 }, (_, idx) => ({
      id: `adj_${String(idx + 1).padStart(3, '0')}`,
      ownerUid: 'shop_scale_1',
      productId: `prod_${(idx % 10) + 1}`,
      productName: `Product ${(idx % 10) + 1}`,
      adjustmentType: idx % 2 === 0 ? 'reduce' : 'add',
      quantity: 2,
      previousStock: 20,
      newStock: idx % 2 === 0 ? 18 : 22,
      reason: 'Audit count',
      notes: `Batch ${idx + 1}`,
      adjustmentDate: `2026-11-${String((idx % 28) + 1).padStart(2, '0')}`,
    }));

    const liveWindow = fullHistory.slice(0, STOCK_ADJUSTMENTS_LIVE_LIMIT);
    const mergedForExport = mergeByIdKeepingPrimary(liveWindow, fullHistory);
    expect(mergedForExport).toHaveLength(150);

    const rows = mapStockAdjustmentsRows(mergedForExport);
    expect(rows).toHaveLength(150);
    const uniqueIds = new Set(rows.map((r) => String(r[0])));
    expect(uniqueIds.size).toBe(150);
  });
});

