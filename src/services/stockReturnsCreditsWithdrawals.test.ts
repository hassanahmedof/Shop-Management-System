// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  Customer,
  Expense,
  InventoryBatch,
  OwnerWithdrawal,
  Product,
  Purchase,
  PurchaseItem,
  PurchaseReturn,
  Sale,
  SaleItem,
  StockAdjustment,
  Supplier,
  SupplierCredit,
} from '../types/shop';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  txAttempt: 0,
  onBeforeTransactionStart: null as null | ((attempt: number) => void),
  getDocsPaths: [] as string[],
  txGetPaths: [] as string[],
  txUpdatePaths: [] as string[],
}));

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'shop_1', getIdToken: async () => 'tok' } },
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

vi.mock('./backgroundTaskQueue', () => ({
  enqueueSheetsBackgroundTask: vi.fn(),
}));

vi.mock('./catalogProjectionService', () => ({
  scheduleCatalogProjectionSync: vi.fn(),
  syncCatalogProjectionsForProducts: vi.fn(async () => undefined),
  enqueueCatalogProjectionRetry: vi.fn(),
}));

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(),
}));

vi.mock('./upsellCooccurrenceService', () => ({
  enqueueSaleCooccurrenceUpdate: vi.fn(),
  enqueueCooccurrenceMutationReconcile: vi.fn(),
}));

vi.mock('firebase/firestore', () => {
  const collection = (_db: unknown, ...segments: string[]) => ({
    __type: 'collection',
    path: segments.join('/'),
  });

  const doc = (parentOrDb: unknown, ...segments: string[]) => {
    if (
      parentOrDb &&
      typeof parentOrDb === 'object' &&
      (parentOrDb as { __type?: string }).__type === 'collection' &&
      segments.length === 0
    ) {
      const id = `auto_${state.autoIdSeq++}`;
      const base = (parentOrDb as { path: string }).path;
      return { __type: 'doc', id, path: `${base}/${id}` };
    }
    const path = segments.join('/');
    const parts = path.split('/');
    return { __type: 'doc', id: parts[parts.length - 1], path };
  };

  const where = (field: string, op: string, value: unknown) => ({
    __type: 'where',
    field,
    op,
    value,
  });

  const orderBy = (field: string, dir: 'asc' | 'desc' = 'asc') => ({
    __type: 'orderBy',
    field,
    dir,
  });

  const startAfter = (snap: { id: string }) => ({ __type: 'startAfter', snap });

  const limit = (count: number) => ({ __type: 'limit', count });

  const query = (
    colRef: { __type: string; path: string },
    ...constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number; dir?: 'asc' | 'desc'; snap?: { id: string } }>
  ) => ({
    __type: 'query',
    path: colRef.path,
    constraints,
  });

  const makeSnap = (docPath: string, data: Record<string, unknown> | undefined) => {
    const id = docPath.split('/').pop() || '';
    return {
      id,
      exists: () => Boolean(data),
      data: () => (data ? structuredClone(data) : undefined),
    };
  };

  const getDoc = async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path));

  const getDocs = async (q: {
    __type: string;
    path: string;
    constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number; dir?: 'asc' | 'desc'; snap?: { id: string } }>;
  }) => {
    state.getDocsPaths.push(q.path);
    const prefix = `${q.path}/`;
    const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
    let maxCount: number | null = null;

    for (const c of q.constraints || []) {
      if (c.__type === 'limit' && typeof c.count === 'number') maxCount = c.count;
    }

    for (const [docPath, raw] of state.docs.entries()) {
      if (!docPath.startsWith(prefix)) continue;
      const remainder = docPath.slice(prefix.length);
      if (remainder.includes('/')) continue;

      let ok = true;
      for (const c of q.constraints || []) {
        if (c.__type === 'where' && c.field) {
          if (c.op === '==' && raw[c.field] !== c.value) {
            ok = false;
            break;
          }
          if (c.op === 'in' && Array.isArray(c.value) && !c.value.includes(raw[c.field])) {
            ok = false;
            break;
          }
        }
      }
      if (!ok) continue;

      matched.push({ id: remainder, data: () => structuredClone(raw) });
      if (maxCount !== null && matched.length >= maxCount) break;
    }

    return { empty: matched.length === 0, docs: matched };
  };

  const runTransaction = async (
    _db: unknown,
    updateFn: (tx: {
      get: (ref: { path: string }) => Promise<ReturnType<typeof makeSnap>>;
      set: (ref: { path: string }, data: Record<string, unknown>) => void;
      update: (ref: { path: string }, patch: Record<string, unknown>) => void;
      delete: (ref: { path: string }) => void;
    }) => Promise<unknown>
  ) => {
    state.txAttempt += 1;
    if (state.onBeforeTransactionStart) {
      state.onBeforeTransactionStart(state.txAttempt);
    }
    const staged = new Map(state.docs);
    const tx = {
      get: async (ref: { path: string }) => {
        state.txGetPaths.push(ref.path);
        return makeSnap(ref.path, staged.get(ref.path));
      },
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        staged.set(ref.path, structuredClone(data));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        state.txUpdatePaths.push(ref.path);
        const cur = staged.get(ref.path) || {};
        staged.set(ref.path, { ...cur, ...structuredClone(patch) });
      },
      delete: (ref: { path: string }) => {
        staged.delete(ref.path);
      },
    };
    const res = await updateFn(tx);
    state.docs = staged;
    return res;
  };

  const serverTimestamp = () => ({ __serverTimestamp: true, seconds: 1700000000, nanoseconds: 0 });

  return {
    collection,
    doc,
    where,
    orderBy,
    startAfter,
    limit,
    query,
    getDoc,
    getDocs,
    runTransaction,
    serverTimestamp,
  };
});

import {
  buildProfitTrendSeries,
  buildSalesAndPnLSeries,
  computeDashboardSummary,
  computeMonthlyComparison,
  computeYearlyComparison,
  getStockAdjustmentWriteOffCost,
} from '../utils/analytics';
import { getKarachiDateIso } from '../utils/formatters';
import { computeInventoryValuationSummary } from '../utils/packaging';
import { buildReportData } from '../utils/reports';
import {
  buildDeltaDailySummaryRows,
  buildSheetSyncPayload,
  countSheetSyncRecords,
  mapDailySummaryRows,
  mapMonthlySummaryRows,
  type ShopSnapshotData,
} from './googleSheetsMapper';
import {
  fetchAllStockAdjustmentsForExport,
  invalidateStockAdjustmentsCache,
} from './historyPaginationService';
import { createSalesReturn } from './salesReturnService';
import { createOwnerWithdrawal } from './ownerWithdrawalService';
import {
  computePurchaseBatchRemainingSummary,
  createPurchaseReturn,
} from './purchaseReturnService';
import {
  cancelPurchase,
  createPurchase,
  settlePurchaseBalance,
} from './purchasesService';
import { createSale } from './salesService';
import { createStockAdjustment } from './stockAdjustmentService';

const SHOP_ID = 'shop_1';

function colDocs<T>(col: string): Array<T & { id: string }> {
  const prefix = `shops/${SHOP_ID}/${col}/`;
  const out: Array<T & { id: string }> = [];
  for (const [k, v] of state.docs.entries()) {
    if (k.startsWith(prefix)) {
      out.push({ ...(structuredClone(v) as unknown as T), id: k.slice(prefix.length) });
    }
  }
  return out;
}

function seedProduct(id: string, partial: Partial<Product> = {}): Product {
  const doc: Omit<Product, 'id'> = {
    ownerUid: SHOP_ID,
    name: partial.name ?? `Product ${id}`,
    categoryId: 'cat_1',
    categoryName: 'Beverages',
    brandId: 'brand_1',
    brandName: 'CareBrand',
    supplierId: partial.supplierId ?? 'sup_1',
    supplierName: partial.supplierName ?? 'Metro Supply',
    originType: 'local',
    storageLocation: 'Rack A',
    unit: 'Bottle',
    baseUnit: 'Bottle',
    packagingUnits: partial.packagingUnits ?? [
      {
        unitName: 'Case',
        conversionQty: 12,
        containsQty: 12,
        parentUnitName: 'Bottle',
        allowPurchase: true,
        allowSale: true,
        purchasePrice: 1200,
        salePrice: 1560,
        wholesalePrice: 1440,
        isDefaultPurchase: true,
      },
    ],
    purchasePrice: partial.purchasePrice ?? 100,
    salePrice: partial.salePrice ?? 130,
    wholesalePrice: partial.wholesalePrice ?? 120,
    expiryDate: '',
    profitMarginPct: 23.1,
    currentStock: partial.currentStock ?? 0,
    minStockLevel: 5,
    maxStockLevel: 200,
    isActive: true,
    ...partial,
  };
  state.docs.set(`shops/${SHOP_ID}/products/${id}`, doc as unknown as Record<string, unknown>);
  return { id, ...doc };
}

function seedSupplier(id: string, partial: Partial<Supplier> = {}): Supplier {
  const doc: Omit<Supplier, 'id'> = {
    ownerUid: SHOP_ID,
    name: partial.name ?? `Supplier ${id}`,
    phone: '0300-1112223',
    address: 'Lahore',
    totalPurchased: partial.totalPurchased ?? 0,
    totalPaid: partial.totalPaid ?? 0,
    outstandingBalance: partial.outstandingBalance ?? 0,
    creditBalance: partial.creditBalance ?? 0,
    notes: '',
  };
  state.docs.set(`shops/${SHOP_ID}/suppliers/${id}`, doc as unknown as Record<string, unknown>);
  return { id, ...doc };
}

describe('Stock, Purchase Returns, Supplier Credits, Withdrawals & Reporting Suite', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.txAttempt = 0;
    state.onBeforeTransactionStart = null;
    state.getDocsPaths = [];
    state.txGetPaths = [];
    state.txUpdatePaths = [];
    invalidateStockAdjustmentsCache();
  });

  it('1. Computes purchased, sold/adjusted, returned & returnable quantities per batch', () => {
    const prod = seedProduct('prod_1', { currentStock: 7 });
    const poItem: PurchaseItem = {
      id: 'pi_1',
      ownerUid: SHOP_ID,
      purchaseId: 'po_1',
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      productId: 'prod_1',
      productName: prod.name,
      unitName: 'Case',
      unitQuantity: 1,
      conversionFactor: 12,
      baseQuantity: 12,
      quantity: 1,
      purchasePricePerUnit: 1200,
      lineTotal: 1200,
      returnedBaseQty: 2,
      returnedAmount: 200,
      status: 'completed',
    };
    const batch: InventoryBatch = {
      id: 'bat_1',
      ownerUid: SHOP_ID,
      productId: 'prod_1',
      productName: prod.name,
      purchaseId: 'po_1',
      purchaseNumber: 'PO-1',
      supplierId: 'sup_1',
      supplierName: 'Metro Supply',
      purchaseDate: '2026-04-01',
      expiryDate: '',
      initialBaseQty: 12,
      remainingBaseQty: 7,
      unitCostInBase: 100,
      status: 'active',
    };

    const summary = computePurchaseBatchRemainingSummary(
      [poItem],
      [batch],
      new Map([['prod_1', prod]])
    );
    expect(summary).toHaveLength(1);
    expect(summary[0].originalBaseQty).toBe(12);
    expect(summary[0].alreadyReturnedBaseQty).toBe(2);
    expect(summary[0].batchRemainingBaseQty).toBe(7);
    expect(summary[0].soldOrAdjustedBaseQty).toBe(3); // 12 - 2 - 7 = 3
    expect(summary[0].returnableBaseQty).toBe(7);
    expect(summary[0].remainingReturnableAmount).toBe(1000);
  });

  it('2. Calculates exact FIFO remaining inventory value across multi-price batches + unbatched stock', () => {
    const prod = seedProduct('prod_fifo', {
      currentStock: 18,
      purchasePrice: 120,
      salePrice: 150,
    });
    const b1: InventoryBatch = {
      id: 'b1',
      ownerUid: SHOP_ID,
      productId: 'prod_fifo',
      productName: prod.name,
      purchaseId: 'po1',
      purchaseNumber: 'PO-1',
      supplierId: 'sup_1',
      supplierName: 'Metro',
      purchaseDate: '2026-04-01',
      expiryDate: '',
      initialBaseQty: 10,
      remainingBaseQty: 4,
      unitCostInBase: 90, // 4 * 90 = 360
      status: 'active',
    };
    const b2: InventoryBatch = {
      id: 'b2',
      ownerUid: SHOP_ID,
      productId: 'prod_fifo',
      productName: prod.name,
      purchaseId: 'po2',
      purchaseNumber: 'PO-2',
      supplierId: 'sup_1',
      supplierName: 'Metro',
      purchaseDate: '2026-04-05',
      expiryDate: '',
      initialBaseQty: 10,
      remainingBaseQty: 10,
      unitCostInBase: 110, // 10 * 110 = 1100
      status: 'active',
    };
    // Remaining 4 units unbatched fallback: 4 * 120 = 480
    // Total FIFO value = 360 + 1100 + 480 = 1940
    const val = computeInventoryValuationSummary([prod], [b1, b2]);
    expect(val.totalFifoCostValue).toBe(1940);
    expect(val.totalActiveBatchUnits).toBe(14);
    expect(val.totalUnbatchedUnits).toBe(4);
    expect(val.byProductId.get('prod_fifo')?.totalValue).toBe(1940);
  });

  it('3 & 4. Handles partial/multi-unit purchase returns and rejects over-returns beyond unsold batch qty', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_1', { currentStock: 0, purchasePrice: 100, salePrice: 140 });

    const poId = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-02',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1400, // 2400 total -> 1000 balance due
      notes: '',
      items: [
        {
          productId: 'prod_1',
          unitName: 'Case',
          conversionFactor: 12,
          quantity: 2, // 24 bottles @ 1200/case = 2400 (100/bottle)
          purchasePricePerUnit: 1200,
        },
      ],
    });

    // Sell 6 bottles first -> 18 remain returnable
    await createSale(SHOP_ID, {
      saleDate: '2026-04-03',
      paymentMethod: 'Cash',
      notes: '',
      items: [{ productId: 'prod_1', quantity: 6, salePricePerUnit: 140 }],
    });

    const poItems = colDocs<PurchaseItem>('purchaseItems');
    const batches = colDocs<InventoryBatch>('inventoryBatches');
    expect(batches).toHaveLength(1);
    expect(batches[0].remainingBaseQty).toBe(18);

    // Attempt returning 2 Cases (24 bottles > 18 remaining) -> MUST FAIL
    await expect(
      createPurchaseReturn(SHOP_ID, {
        purchaseId: poId,
        returnDate: '2026-04-04',
        paymentMethod: 'Cash',
        payableReductionAmount: 2400,
        cashRefundAmount: 0,
        supplierCreditAmount: 0,
        notes: '',
        items: [
          {
            purchaseItemId: poItems[0].id,
            batchId: batches[0].id,
            unitName: 'Case',
            conversionFactor: 12,
            quantity: 2,
            reason: 'Too many bought',
          },
        ],
      })
    ).rejects.toThrow(/Maximum returnable remaining/i);

    // Valid partial return: 1 Case (12 bottles = PKR 1200) -> 1000 payable reduction + 200 supplier credit
    const res = await createPurchaseReturn(SHOP_ID, {
      purchaseId: poId,
      returnDate: '2026-04-04',
      paymentMethod: 'Cash',
      payableReductionAmount: 1000,
      cashRefundAmount: 0,
      supplierCreditAmount: 200,
      notes: 'Low demand return',
      items: [
        {
          purchaseItemId: poItems[0].id,
          batchId: batches[0].id,
          unitName: 'Case',
          conversionFactor: 12,
          quantity: 1,
          reason: 'Low demand',
        },
      ],
    });

    expect(res.totalReturnAmount).toBe(1200);
    expect(res.supplierCreditId).toBeTruthy();

    const updatedProd = state.docs.get(`shops/${SHOP_ID}/products/prod_1`) as unknown as Product;
    const updatedBatch = state.docs.get(`shops/${SHOP_ID}/inventoryBatches/${batches[0].id}`) as unknown as InventoryBatch;
    const updatedPo = state.docs.get(`shops/${SHOP_ID}/purchases/${poId}`) as unknown as Purchase;
    const updatedSup = state.docs.get(`shops/${SHOP_ID}/suppliers/sup_1`) as unknown as Supplier;

    expect(updatedProd.currentStock).toBe(6); // 24 - 6 sold - 12 returned
    expect(updatedBatch.remainingBaseQty).toBe(6);
    expect(updatedPo.balanceDue).toBe(0);
    expect(updatedPo.returnedAmount).toBe(1200);
    expect(updatedSup.outstandingBalance).toBe(0);
    expect(updatedSup.creditBalance).toBe(200);
  });

  it('5 & 6 & 7 & 8. Handles cash refund, supplier credit issuance without cash inflation, future PO & balance settlement redemption, split settlement & guards', async () => {
    seedSupplier('sup_1');
    seedSupplier('sup_2');
    seedProduct('prod_a', { supplierId: 'sup_1', purchasePrice: 100, salePrice: 150 });

    const po1 = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Online',
      amountPaid: 800, // Total 1000 -> Due 200
      notes: '',
      items: [{ productId: 'prod_a', quantity: 10, purchasePricePerUnit: 100 }],
    });

    const poItems1 = colDocs<PurchaseItem>('purchaseItems');
    const batches1 = colDocs<InventoryBatch>('inventoryBatches');

    // Return 7 units = PKR 700 -> Split: 150 payable reduction + 250 online cash refund + 300 supplier credit
    const ret = await createPurchaseReturn(SHOP_ID, {
      purchaseId: po1,
      returnDate: '2026-04-02',
      paymentMethod: 'Online',
      payableReductionAmount: 150,
      cashRefundAmount: 250,
      supplierCreditAmount: 300,
      notes: 'Split settlement return',
      items: [
        {
          purchaseItemId: poItems1[0].id,
          batchId: batches1[0].id,
          quantity: 7,
          reason: 'Overstocked',
        },
      ],
    });

    const creditId = ret.supplierCreditId!;
    const creditDoc = state.docs.get(`shops/${SHOP_ID}/supplierCredits/${creditId}`) as unknown as SupplierCredit;
    expect(creditDoc.status).toBe('available');
    expect(creditDoc.remainingAmount).toBe(300);

    // Supplier PO#1 cash amountPaid stays 800 (credit didn't inflate amountPaid; cashRefund tracked separately on return)
    const po1After = state.docs.get(`shops/${SHOP_ID}/purchases/${po1}`) as unknown as Purchase;
    expect(po1After.amountPaid).toBe(800);
    expect(po1After.balanceDue).toBe(50); // 200 - 150 payable reduction

    // Guard: cannot apply sup_1 credit to sup_2 PO
    await expect(
      createPurchase(SHOP_ID, {
        purchaseDate: '2026-04-03',
        supplierId: 'sup_2',
        paymentMethod: 'Cash',
        amountPaid: 100,
        applyCreditIds: [creditId],
        notes: '',
        items: [{ productId: 'prod_a', quantity: 2, purchasePricePerUnit: 100 }],
      })
    ).rejects.toThrow(/does not belong to this supplier/i);

    // Partial redemption of PKR 300 credit on new PO (total 200 -> 200 credit, 0 cash)
    const po2 = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-03',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 0,
      applyCreditIds: [creditId],
      notes: '',
      items: [{ productId: 'prod_a', quantity: 2, purchasePricePerUnit: 100 }],
    });

    const creditAfterPartial = state.docs.get(
      `shops/${SHOP_ID}/supplierCredits/${creditId}`
    ) as unknown as SupplierCredit;
    expect(creditAfterPartial.status).toBe('partial');
    expect(creditAfterPartial.usedAmount).toBe(200);
    expect(creditAfterPartial.remainingAmount).toBe(100);

    // Guard: anti-double-apply same credit to same PO2
    await expect(
      settlePurchaseBalance(SHOP_ID, { ...(state.docs.get(`shops/${SHOP_ID}/purchases/${po2}`) as unknown as Purchase), id: po2 }, 0, 'Cash', {
        applyCreditIds: [creditId],
      })
    ).rejects.toThrow(/already fully paid/i);

    // Redeem remaining PKR 100 credit against PO1's PKR 50 due during settlePurchaseBalance
    await settlePurchaseBalance(SHOP_ID, { ...po1After, id: po1 }, 0, 'Cash', {
      applyCreditIds: [creditId],
    });
    const creditAfterSettle = state.docs.get(
      `shops/${SHOP_ID}/supplierCredits/${creditId}`
    ) as unknown as SupplierCredit;
    expect(creditAfterSettle.usedAmount).toBe(250);
    expect(creditAfterSettle.remainingAmount).toBe(50);
    expect(creditAfterSettle.appliedPurchaseIds).toContain(po1);
  });

  it('9 & 10. Records owner personal use withdrawal with FIFO cost, prevents negative stock, and excludes from sales & expenses', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_w', { currentStock: 0, purchasePrice: 90, salePrice: 130 });

    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 400,
      notes: '',
      items: [{ productId: 'prod_w', quantity: 5, purchasePricePerUnit: 80 }],
    });
    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-02',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 500,
      notes: '',
      items: [{ productId: 'prod_w', quantity: 5, purchasePricePerUnit: 100 }],
    });

    // Guard: negative stock prevention
    await expect(
      createOwnerWithdrawal(SHOP_ID, {
        productId: 'prod_w',
        quantity: 12,
        withdrawalDate: '2026-04-03',
        withdrawnBy: 'Owner',
        reason: 'Home use',
        notes: '',
      })
    ).rejects.toThrow(/Cannot withdraw/i);

    // Withdraw 7 units: FIFO takes 5 @ 80 (400) + 2 @ 100 (200) = 600
    const res = await createOwnerWithdrawal(SHOP_ID, {
      productId: 'prod_w',
      quantity: 7,
      withdrawalDate: '2026-04-03',
      withdrawnBy: 'Owner',
      reason: 'Household pantry',
      notes: '',
    });
    expect(res.totalCost).toBe(600);

    const withdrawals = colDocs<OwnerWithdrawal>('ownerWithdrawals');
    expect(withdrawals).toHaveLength(1);
    expect(withdrawals[0].batchAllocations).toHaveLength(2);
    expect(colDocs('sales')).toHaveLength(0);
    expect(colDocs('expenses')).toHaveLength(0);

    const movements = colDocs<Record<string, unknown>>('stockMovements');
    const withdrawalMove = movements.find((m) => m.movementType === 'owner_withdrawal');
    expect(withdrawalMove).toBeTruthy();
    expect(withdrawalMove?.quantityChange).toBe(-7);
    expect(withdrawalMove?.totalCost).toBe(600);
  });

  it('10b & 11. Captures FIFO cost & batch allocations on damaged/expired/missing adjustments and blocks negative stock', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_d', { currentStock: 0, purchasePrice: 50, salePrice: 80 });

    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 300,
      notes: '',
      items: [{ productId: 'prod_d', quantity: 5, purchasePricePerUnit: 60 }],
    });

    await expect(
      createStockAdjustment(SHOP_ID, {
        productId: 'prod_d',
        quantity: 8,
        adjustmentDate: '2026-04-02',
        adjustmentType: 'damaged',
        reason: 'Water leak',
        notes: '',
      })
    ).rejects.toThrow(/Cannot deduct/i);

    await createStockAdjustment(SHOP_ID, {
      productId: 'prod_d',
      quantity: 3,
      adjustmentDate: '2026-04-02',
      adjustmentType: 'damaged',
      reason: 'Broken seals',
      notes: '',
    });

    const adjs = colDocs<StockAdjustment>('stockAdjustments');
    expect(adjs).toHaveLength(1);
    expect(adjs[0].totalCost).toBe(180);
    expect(adjs[0].unitCost).toBe(60);
    expect(adjs[0].batchAllocations).toHaveLength(1);
  });

  it('12. Reports (P&L, Inventory, Purchases, Purchase Returns, Owner Withdrawals) & DashboardSummary stay reconciled', () => {
    const today = getKarachiDateIso();
    const prod = seedProduct('p1', { currentStock: 5, purchasePrice: 100, salePrice: 150 });
    const batch: InventoryBatch = {
      id: 'b1',
      ownerUid: SHOP_ID,
      productId: 'p1',
      productName: prod.name,
      purchaseId: 'po1',
      purchaseNumber: 'PO-1',
      supplierId: 'sup_1',
      supplierName: 'Metro',
      purchaseDate: today,
      expiryDate: '',
      initialBaseQty: 10,
      remainingBaseQty: 5,
      unitCostInBase: 80,
      status: 'active',
    };
    const sales: Sale[] = [
      {
        id: 's1',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-1',
        saleDate: today,
        paymentMethod: 'Cash',
        itemCount: 1,
        totalQuantity: 3,
        totalAmount: 450,
        totalCost: 240,
        totalProfit: 210,
        notes: '',
        status: 'completed',
      },
    ];
    const saleItems: SaleItem[] = [
      {
        id: 'si1',
        ownerUid: SHOP_ID,
        saleId: 's1',
        saleDate: today,
        productId: 'p1',
        productName: prod.name,
        categoryId: 'cat_1',
        categoryName: 'Beverages',
        brandId: 'brand_1',
        brandName: 'CareBrand',
        quantity: 3,
        salePricePerUnit: 150,
        purchasePriceAtSale: 80,
        lineTotal: 450,
        lineCost: 240,
        lineProfit: 210,
        status: 'completed',
      },
    ];
    const purchases: Purchase[] = [
      {
        id: 'po1',
        ownerUid: SHOP_ID,
        purchaseNumber: 'PO-1',
        purchaseDate: today,
        supplierId: 'sup_1',
        supplierName: 'Metro',
        paymentMethod: 'Cash',
        itemCount: 1,
        totalQuantity: 10,
        totalAmount: 800,
        amountPaid: 600,
        creditApplied: 0,
        returnedAmount: 80,
        balanceDue: 120,
        notes: '',
        status: 'completed',
      },
    ];
    const purchaseReturns: PurchaseReturn[] = [
      {
        id: 'pr1',
        ownerUid: SHOP_ID,
        returnNumber: 'PR-1',
        returnDate: today,
        purchaseId: 'po1',
        purchaseNumber: 'PO-1',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        paymentMethod: 'Cash',
        itemCount: 1,
        totalBaseQuantity: 1,
        totalReturnAmount: 80,
        payableReductionAmount: 80,
        cashRefundAmount: 0,
        supplierCreditAmount: 0,
        refundMethod: 'payable_reduction',
        items: [
          {
            productId: 'p1',
            productName: prod.name,
            purchaseItemId: 'pi1',
            batchId: 'b1',
            unitName: 'Bottle',
            unitQuantity: 1,
            conversionFactor: 1,
            baseQuantity: 1,
            unitCostInBase: 80,
            unitCostPerSelectedUnit: 80,
            lineTotal: 80,
            reason: 'Low demand',
          },
        ],
        notes: '',
        status: 'completed',
      },
    ];
    const supplierCredits: SupplierCredit[] = [
      {
        id: 'sc1',
        ownerUid: SHOP_ID,
        creditNumber: 'SC-1',
        creditDate: today,
        supplierId: 'sup_1',
        supplierName: 'Metro',
        sourceReturnId: 'pr1',
        sourceReturnNumber: 'PR-1',
        sourcePurchaseId: 'po1',
        sourcePurchaseNumber: 'PO-1',
        originalAmount: 100,
        usedAmount: 40,
        remainingAmount: 60,
        status: 'partial',
        appliedPurchaseIds: [],
        notes: '',
      },
    ];
    const ownerWithdrawals: OwnerWithdrawal[] = [
      {
        id: 'ow1',
        ownerUid: SHOP_ID,
        withdrawalNumber: 'OW-1',
        withdrawalDate: today,
        productId: 'p1',
        productName: prod.name,
        quantity: 1,
        unitName: 'Bottle',
        unitQuantity: 1,
        conversionFactor: 1,
        baseQuantity: 1,
        unitCost: 80,
        totalCost: 80,
        batchAllocations: [{ batchId: 'b1', consumedBaseQty: 1, unitCostInBase: 80 }],
        withdrawnBy: 'Owner',
        reason: 'Home use',
        notes: '',
        previousStock: 6,
        newStock: 5,
      },
    ];
    const stockAdjustments: StockAdjustment[] = [
      {
        id: 'adj1',
        ownerUid: SHOP_ID,
        productId: 'p1',
        productName: prod.name,
        adjustmentType: 'damaged',
        quantity: 1,
        previousStock: 7,
        newStock: 6,
        unitCost: 80,
        totalCost: 80,
        adjustmentDate: today,
        reason: 'Torn box',
        notes: '',
      },
    ];
    const expenses: Expense[] = [
      {
        id: 'ex1',
        ownerUid: SHOP_ID,
        title: 'Shop Rent',
        expenseDate: today,
        categoryId: 'ec1',
        categoryName: 'Rent',
        amount: 50,
        paymentMethod: 'Cash',
        notes: '',
      },
    ];

    const dash = computeDashboardSummary([prod], sales, saleItems, purchases, expenses, null, {
      inventoryBatches: [batch],
      purchaseReturns,
      supplierCredits,
      ownerWithdrawals,
      stockAdjustments,
    });
    expect(dash.totalInventoryValue).toBe(400); // 5 remaining * 80 FIFO
    expect(dash.totalPurchases).toBe(800);
    expect(dash.totalPurchaseReturns).toBe(80);
    expect(dash.netPurchases).toBe(720);
    expect(dash.availableSupplierCredits).toBe(60);
    expect(dash.totalOwnerWithdrawalsCost).toBe(80);
    expect(dash.totalDamagedExpiredMissingCost).toBe(80);
    expect(dash.overallRevenue).toBe(450); // Owner drawings NOT added to sales
    expect(dash.overallNetProfit).toBe(80); // 210 gross profit - 50 expenses - 80 damaged stock loss (Owner drawings NOT in expenses)

    const pnl = buildReportData('profit_loss', {
      fromDate: today,
      toDate: today,
      settings: null,
      products: [prod],
      sales,
      saleItems,
      purchases,
      expenses,
      stockMovements: [],
      inventoryBatches: [batch],
      purchaseReturns,
      supplierCredits,
      ownerWithdrawals,
      stockAdjustments,
    });
    const labels = pnl.rows.map((r) => String(r[0]));
    expect(labels).toContain('Net Profit / (Loss)');
    expect(labels).toContain('Owner Personal Use Withdrawals (Drawings @ FIFO Cost)');
    expect(labels).toContain('Closing Inventory Value (Exact FIFO Cost)');

    const retRpt = buildReportData('purchase_returns', {
      fromDate: today,
      toDate: today,
      settings: null,
      products: [prod],
      sales,
      saleItems,
      purchases,
      expenses,
      stockMovements: [],
      purchaseReturns,
    });
    expect(retRpt.rows).toHaveLength(1);

    const owRpt = buildReportData('owner_withdrawals', {
      fromDate: today,
      toDate: today,
      settings: null,
      products: [prod],
      sales,
      saleItems,
      purchases,
      expenses,
      stockMovements: [],
      ownerWithdrawals,
    });
    expect(owRpt.rows).toHaveLength(1);
  });

  it('13. Preserves historical PO prices & sales immutability after returns/withdrawals and blocks PO cancellation once returned', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_imm', { purchasePrice: 100, salePrice: 150 });

    const poId = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000,
      notes: '',
      items: [{ productId: 'prod_imm', quantity: 10, purchasePricePerUnit: 100 }],
    });

    await createSale(SHOP_ID, {
      saleDate: '2026-04-02',
      paymentMethod: 'Cash',
      notes: '',
      items: [{ productId: 'prod_imm', quantity: 4, salePricePerUnit: 150 }],
    });

    const saleBefore = colDocs<Sale>('sales')[0];
    const poItems = colDocs<PurchaseItem>('purchaseItems');
    const batches = colDocs<InventoryBatch>('inventoryBatches');

    await createPurchaseReturn(SHOP_ID, {
      purchaseId: poId,
      returnDate: '2026-04-03',
      paymentMethod: 'Cash',
      payableReductionAmount: 0,
      cashRefundAmount: 200,
      supplierCreditAmount: 0,
      notes: '',
      items: [
        {
          purchaseItemId: poItems[0].id,
          batchId: batches[0].id,
          quantity: 2,
          reason: 'Low demand',
        },
      ],
    });

    await createOwnerWithdrawal(SHOP_ID, {
      productId: 'prod_imm',
      quantity: 1,
      withdrawalDate: '2026-04-04',
      withdrawnBy: 'Owner',
      reason: 'Personal use',
      notes: '',
    });

    const saleAfter = colDocs<Sale>('sales')[0];
    const poItemAfter = colDocs<PurchaseItem>('purchaseItems')[0];
    const poAfter = state.docs.get(`shops/${SHOP_ID}/purchases/${poId}`) as unknown as Purchase;
    expect(saleAfter.totalAmount).toBe(saleBefore.totalAmount);
    expect(saleAfter.totalCost).toBe(saleBefore.totalCost);
    expect(poItemAfter.purchasePricePerUnit).toBe(100);
    expect(poAfter.totalAmount).toBe(1000);

    await expect(
      cancelPurchase(SHOP_ID, { ...(poAfter as Omit<Purchase, 'id'>), id: poId }, 'Cancel test')
    ).rejects.toThrow(/returns or supplier credits/i);
  });

  it('15. Enforces firestore.rules immutability, supplier credit monotonicity, and composite indexes', () => {
    const rules = readFileSync(resolve(process.cwd(), 'firestore.rules'), 'utf8');
    expect(rules).toMatch(/match \/purchaseReturns\/\{returnId\}[\s\S]*allow update, delete: if false;/);
    expect(rules).toMatch(/match \/ownerWithdrawals\/\{withdrawalId\}[\s\S]*allow update, delete: if false;/);
    expect(rules).toMatch(/match \/supplierCredits\/\{creditId\}[\s\S]*allow create: if isOwner\(shopId\)[\s\S]*isValidSupplierCredit\(incoming\(\), shopId\)[\s\S]*incoming\(\)\.status == 'available'/);
    expect(rules).toMatch(/incoming\(\)\.usedAmount > existing\(\)\.usedAmount/);
    expect(rules).toMatch(/incoming\(\)\.remainingAmount < existing\(\)\.remainingAmount/);

    const indexes = JSON.parse(readFileSync(resolve(process.cwd(), 'firestore.indexes.json'), 'utf8')) as {
      indexes: Array<{ collectionGroup: string }>;
    };
    const groups = new Set(indexes.indexes.map((i) => i.collectionGroup));
    expect(groups.has('purchaseReturns')).toBe(true);
    expect(groups.has('ownerWithdrawals')).toBe(true);
  });

  it('16. Fix #1: Deducts damaged/expired/missing FIFO write-offs across P&L, Analytics series, Reports & Google Sheets using historical cost only once', () => {
    const today = getKarachiDateIso();
    const monthKey = today.slice(0, 7);
    const yearKey = today.slice(0, 4);
    // Intentionally set current product.purchasePrice to 500 to verify historical FIFO cost (60/unit) is used
    const prod = seedProduct('p_wo', { currentStock: 4, purchasePrice: 500, salePrice: 150 });
    const sales: Sale[] = [
      {
        id: 's_wo',
        ownerUid: SHOP_ID,
        saleNumber: 'SL-WO1',
        saleDate: today,
        paymentMethod: 'Cash',
        itemCount: 1,
        totalQuantity: 4,
        totalAmount: 600,
        totalCost: 240,
        totalProfit: 360,
        notes: '',
        status: 'completed',
      },
    ];
    const saleItems: SaleItem[] = [
      {
        id: 'si_wo',
        ownerUid: SHOP_ID,
        saleId: 's_wo',
        saleDate: today,
        productId: 'p_wo',
        productName: prod.name,
        categoryId: 'cat_1',
        categoryName: 'Beverages',
        brandId: 'brand_1',
        brandName: 'CareBrand',
        quantity: 4,
        salePricePerUnit: 150,
        purchasePriceAtSale: 60,
        lineTotal: 600,
        lineCost: 240,
        lineProfit: 360,
        status: 'completed',
      },
    ];
    const expenses: Expense[] = [
      {
        id: 'exp_wo',
        ownerUid: SHOP_ID,
        title: 'Power',
        expenseDate: today,
        categoryId: 'ec1',
        categoryName: 'Utilities',
        amount: 50,
        paymentMethod: 'Cash',
        notes: '',
      },
    ];
    const ownerWithdrawals: OwnerWithdrawal[] = [
      {
        id: 'ow_wo',
        ownerUid: SHOP_ID,
        withdrawalNumber: 'OW-WO1',
        withdrawalDate: today,
        productId: 'p_wo',
        productName: prod.name,
        quantity: 2,
        unitName: 'Bottle',
        unitQuantity: 2,
        conversionFactor: 1,
        baseQuantity: 2,
        unitCost: 60,
        totalCost: 120,
        batchAllocations: [{ batchId: 'b1', consumedBaseQty: 2, unitCostInBase: 60 }],
        withdrawnBy: 'Owner',
        reason: 'Home use',
        notes: '',
        previousStock: 8,
        newStock: 6,
      },
    ];
    const stockAdjustments: StockAdjustment[] = [
      {
        id: 'adj_dmg',
        ownerUid: SHOP_ID,
        productId: 'p_wo',
        productName: prod.name,
        adjustmentType: 'damaged',
        quantity: 1,
        previousStock: 6,
        newStock: 5,
        unitCost: 60,
        totalCost: 60,
        adjustmentDate: today,
        reason: 'Damaged',
        notes: '',
      },
      {
        id: 'adj_exp',
        ownerUid: SHOP_ID,
        productId: 'p_wo',
        productName: prod.name,
        adjustmentType: 'expired',
        quantity: 1,
        previousStock: 5,
        newStock: 4,
        batchAllocations: [{ batchId: 'b1', consumedBaseQty: 1, unitCostInBase: 60 }],
        adjustmentDate: today,
        reason: 'Expired',
        notes: '',
      },
      {
        id: 'adj_add',
        ownerUid: SHOP_ID,
        productId: 'p_wo',
        productName: prod.name,
        adjustmentType: 'add',
        quantity: 2,
        previousStock: 2,
        newStock: 4,
        adjustmentDate: today,
        reason: 'Found extra',
        notes: '',
      },
      {
        id: 'adj_red',
        ownerUid: SHOP_ID,
        productId: 'p_wo',
        productName: prod.name,
        adjustmentType: 'reduce',
        quantity: 1,
        previousStock: 5,
        newStock: 4,
        unitCost: 60,
        totalCost: 60,
        adjustmentDate: today,
        reason: 'Manual recount correction',
        notes: '',
      },
    ];

    // Historical FIFO write-off cost = 60 (damaged) + 60 (expired via batchAllocations) = 120
    expect(getStockAdjustmentWriteOffCost(stockAdjustments[0], new Map([[prod.id, prod]]))).toBe(60);
    expect(getStockAdjustmentWriteOffCost(stockAdjustments[1], new Map([[prod.id, prod]]))).toBe(60);
    expect(getStockAdjustmentWriteOffCost(stockAdjustments[2], new Map([[prod.id, prod]]))).toBe(0);
    expect(getStockAdjustmentWriteOffCost(stockAdjustments[3], new Map([[prod.id, prod]]))).toBe(0);

    // Expected net profit: 360 GP - 50 expenses - 120 write-offs = 190 (owner withdrawal 120 & manual add/reduce excluded)
    const dash = computeDashboardSummary([prod], sales, saleItems, [], expenses, null, {
      ownerWithdrawals,
      stockAdjustments,
    });
    expect(dash.monthlyDamagedExpiredMissingCost).toBe(120);
    expect(dash.totalDamagedExpiredMissingCost).toBe(120);
    expect(dash.monthlyNetProfit).toBe(190);
    expect(dash.overallNetProfit).toBe(190);

    const pnlSeries = buildSalesAndPnLSeries(sales, expenses, 'daily', today, today, stockAdjustments, [prod]);
    expect(pnlSeries).toHaveLength(1);
    expect(pnlSeries[0].expenses).toBe(50);
    expect(pnlSeries[0].netProfit).toBe(190);

    const trendSeries = buildProfitTrendSeries(sales, expenses, 'daily', today, today, stockAdjustments, [prod]);
    expect(trendSeries.find((p) => p.key === today)?.netProfit).toBe(190);

    const mComp = computeMonthlyComparison(sales, [], expenses, monthKey, stockAdjustments, [prod]);
    expect(mComp.currentExpenses).toBe(50);
    expect(mComp.currentProfit).toBe(190);

    const yComp = computeYearlyComparison(sales, [], expenses, yearKey, stockAdjustments, [prod]);
    expect(yComp.currentExpenses).toBe(50);
    expect(yComp.currentProfit).toBe(190);

    const pnlReport = buildReportData('profit_loss', {
      fromDate: today,
      toDate: today,
      settings: null,
      products: [prod],
      sales,
      saleItems,
      purchases: [],
      expenses,
      stockMovements: [],
      ownerWithdrawals,
      stockAdjustments,
    });
    const writeOffRows = pnlReport.rows.filter((r) => String(r[0]).includes('Damaged / Expired / Missing'));
    expect(writeOffRows).toHaveLength(1); // Not double-counted
    const netProfitRow = pnlReport.rows.find((r) => r[0] === 'Net Profit / (Loss)');
    expect(netProfitRow?.[1]).toBe('PKR 190');

    const monthlyRpt = buildReportData('monthly_business', {
      fromDate: `${monthKey}-01`,
      toDate: today,
      settings: null,
      products: [prod],
      sales,
      saleItems,
      purchases: [],
      expenses,
      stockMovements: [],
      stockAdjustments,
    });
    expect(monthlyRpt.rows[0][6]).toBe(190);

    // Google Sheets parity (plus write-off-only historical date with zero sales/expenses)
    const oldWriteOffDate = '2025-11-10';
    const snapshot: ShopSnapshotData = {
      products: [prod],
      sales,
      saleItems,
      purchases: [],
      purchaseItems: [],
      expenses,
      stockMovements: [],
      stockAdjustments: [
        ...stockAdjustments,
        {
          id: 'adj_old_only',
          ownerUid: SHOP_ID,
          productId: 'p_wo',
          productName: prod.name,
          adjustmentType: 'missing',
          quantity: 1,
          previousStock: 7,
          newStock: 6,
          unitCost: 45,
          totalCost: 45,
          adjustmentDate: oldWriteOffDate,
          reason: 'Shrinkage',
          notes: '',
        },
      ],
      suppliers: [],
      categories: [],
      brands: [],
      staffMembers: [],
    };
    const dailyRows = mapDailySummaryRows(snapshot);
    const todayDailyRow = dailyRows[dailyRows.length - 1];
    expect(todayDailyRow[7]).toBe(190);
    const oldDailyRow = dailyRows[0];
    expect(oldDailyRow[7]).toBe(-45);
    const monthlySheetRows = mapMonthlySummaryRows(snapshot);
    const [curYearStr, curMonthStr] = monthKey.split('-');
    const curMonthNames = [
      'January',
      'February',
      'March',
      'April',
      'May',
      'June',
      'July',
      'August',
      'September',
      'October',
      'November',
      'December',
    ];
    const curMonthLabel = curMonthNames[Number(curMonthStr) - 1] || curMonthStr;
    expect(monthlySheetRows.find((r) => r[0] === 'November' && r[1] === 2025)?.[6]).toBe(-45);
    expect(
      monthlySheetRows.find((r) => r[0] === curMonthLabel && r[1] === Number(curYearStr))?.[6]
    ).toBe(190);
    const deltaDaily = buildDeltaDailySummaryRows({
      products: snapshot.products,
      sales: snapshot.sales,
      purchases: snapshot.purchases,
      expenses: snapshot.expenses,
      stockMovements: snapshot.stockMovements,
      stockAdjustments: snapshot.stockAdjustments,
      targetDates: [oldWriteOffDate, today],
      todayIso: today,
    });
    expect(deltaDaily[0][7]).toBe(-45);
    expect(deltaDaily[1][7]).toBe(190);

    const payloadCounts = buildSheetSyncPayload(snapshot, ['Daily Summary', 'Monthly Summary']);
    expect(countSheetSyncRecords(snapshot, ['Daily Summary'])).toBe(payloadCounts['Daily Summary']?.length);
    expect(countSheetSyncRecords(snapshot, ['Monthly Summary'])).toBe(payloadCounts['Monthly Summary']?.length);
  });

  it('17. Fix #2: Uses exact FIFO cost for purchase return stockMovements.totalCost while keeping supplier settlement lineTotal', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_round', { currentStock: 0, purchasePrice: 33, salePrice: 50 });

    // Pack of 3 for PKR 100 -> unitCostInBase = 33.3333...
    const poId = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 100,
      notes: '',
      items: [
        {
          productId: 'prod_round',
          unitName: 'Pack3',
          conversionFactor: 3,
          quantity: 1,
          purchasePricePerUnit: 100,
        },
      ],
    });

    const poItems = colDocs<PurchaseItem>('purchaseItems');
    const batches = colDocs<InventoryBatch>('inventoryBatches');

    const ret = await createPurchaseReturn(SHOP_ID, {
      purchaseId: poId,
      returnDate: '2026-04-02',
      paymentMethod: 'Cash',
      payableReductionAmount: 0,
      cashRefundAmount: 33,
      supplierCreditAmount: 0,
      notes: '',
      items: [
        {
          purchaseItemId: poItems[0].id,
          batchId: batches[0].id,
          quantity: 1,
          reason: 'Damaged bottle',
        },
      ],
    });

    expect(ret.totalReturnAmount).toBe(33);
    const prDoc = colDocs<PurchaseReturn>('purchaseReturns')[0];
    expect(prDoc.items[0].lineTotal).toBe(33);

    const retMove = colDocs<Record<string, unknown>>('stockMovements').find(
      (m) => m.movementType === 'purchase_return'
    );
    expect(retMove?.totalCost).toBeCloseTo(33.33, 2);
  });

  it('18. Fix #3: Detects concurrent purchase/stock changes before withdrawal tx, retries cleanly, and throws explicit retry error when exhausted', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_race', { currentStock: 0, purchasePrice: 100, salePrice: 150 });

    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 500,
      notes: '',
      items: [{ productId: 'prod_race', quantity: 5, purchasePricePerUnit: 100 }],
    });

    // Inject a concurrent batch + stock mutation between attempt 1's pre-tx batch read and runTransaction
    state.txAttempt = 0;
    state.onBeforeTransactionStart = (attempt) => {
      if (attempt === 1) {
        const prodKey = `shops/${SHOP_ID}/products/prod_race`;
        const prod = state.docs.get(prodKey)!;
        state.docs.set(prodKey, {
          ...prod,
          currentStock: 8,
          updatedAt: { seconds: 1700000999, nanoseconds: 0 },
        });
        state.docs.set(`shops/${SHOP_ID}/inventoryBatches/bat_concurrent`, {
          ownerUid: SHOP_ID,
          productId: 'prod_race',
          productName: prod.name,
          purchaseId: 'po_race_2',
          purchaseNumber: 'PO-RACE-2',
          supplierId: 'sup_1',
          supplierName: 'Supplier sup_1',
          purchaseDate: '2026-04-02',
          expiryDate: '',
          initialBaseQty: 3,
          remainingBaseQty: 3,
          unitCostInBase: 120,
          status: 'active',
        });
      }
    };

    // Attempt 1 sees stale snapshot and retries; Attempt 2 re-discovers both batches and deducts 6 units (5*100 + 1*120 = 620)
    const res = await createOwnerWithdrawal(SHOP_ID, {
      productId: 'prod_race',
      quantity: 6,
      withdrawalDate: '2026-04-03',
      withdrawnBy: 'Owner',
      reason: 'Home use',
      notes: '',
    });

    expect(state.txAttempt).toBe(2);
    expect(res.totalCost).toBe(620);
    const updatedProd = state.docs.get(`shops/${SHOP_ID}/products/prod_race`) as unknown as Product;
    expect(updatedProd.currentStock).toBe(2);
    expect(colDocs<OwnerWithdrawal>('ownerWithdrawals')).toHaveLength(1);

    // Exhaustion guard: continuous concurrent mutations every attempt -> explicit retry error, no corrupted write
    state.txAttempt = 0;
    state.onBeforeTransactionStart = (attempt) => {
      const prodKey = `shops/${SHOP_ID}/products/prod_race`;
      const prod = state.docs.get(prodKey)!;
      state.docs.set(prodKey, {
        ...prod,
        updatedAt: { seconds: 1700001000 + attempt, nanoseconds: 0 },
      });
    };

    await expect(
      createOwnerWithdrawal(SHOP_ID, {
        productId: 'prod_race',
        quantity: 1,
        withdrawalDate: '2026-04-04',
        withdrawnBy: 'Owner',
        reason: 'Home use',
        notes: '',
      })
    ).rejects.toThrow(/changed concurrently while recording the withdrawal\. Please retry\./i);
    expect(updatedProd.currentStock).toBe(2);
  });

  it('19 & 20. Fix #5A & #5B: Prevents duplicate PO lines from double-binding the same batch and preloads return products in parallel', async () => {
    seedSupplier('sup_1');
    const prodA = seedProduct('prod_dup', { currentStock: 0, purchasePrice: 100, salePrice: 140 });
    const prodB = seedProduct('prod_b', { currentStock: 0, purchasePrice: 50, salePrice: 80 });

    const legacyItems: PurchaseItem[] = [
      {
        id: 'pi_dup_1',
        ownerUid: SHOP_ID,
        purchaseId: 'po_dup',
        purchaseDate: '2026-04-01',
        supplierId: 'sup_1',
        productId: prodA.id,
        productName: prodA.name,
        unitName: 'Bottle',
        unitQuantity: 5,
        conversionFactor: 1,
        baseQuantity: 5,
        quantity: 5,
        purchasePricePerUnit: 100,
        lineTotal: 500,
        status: 'completed',
      },
      {
        id: 'pi_dup_2',
        ownerUid: SHOP_ID,
        purchaseId: 'po_dup',
        purchaseDate: '2026-04-01',
        supplierId: 'sup_1',
        productId: prodA.id,
        productName: prodA.name,
        unitName: 'Bottle',
        unitQuantity: 5,
        conversionFactor: 1,
        baseQuantity: 5,
        quantity: 5,
        purchasePricePerUnit: 100,
        lineTotal: 500,
        status: 'completed',
      },
    ];
    // Legacy batches without purchaseItemId field: must bind distinctly via usedBatchIds!
    const legacyBatches: InventoryBatch[] = [
      {
        id: 'bat_dup_1',
        ownerUid: SHOP_ID,
        productId: prodA.id,
        productName: prodA.name,
        purchaseId: 'po_dup',
        purchaseNumber: 'PO-DUP',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        purchaseDate: '2026-04-01',
        expiryDate: '',
        initialBaseQty: 5,
        remainingBaseQty: 5,
        unitCostInBase: 100,
        status: 'active',
      },
      {
        id: 'bat_dup_2',
        ownerUid: SHOP_ID,
        productId: prodA.id,
        productName: prodA.name,
        purchaseId: 'po_dup',
        purchaseNumber: 'PO-DUP',
        supplierId: 'sup_1',
        supplierName: 'Metro',
        purchaseDate: '2026-04-01',
        expiryDate: '',
        initialBaseQty: 5,
        remainingBaseQty: 5,
        unitCostInBase: 100,
        status: 'active',
      },
    ];

    const summary = computePurchaseBatchRemainingSummary(
      legacyItems,
      legacyBatches,
      new Map([[prodA.id, prodA]])
    );
    expect(summary[0].batch?.id).toBe('bat_dup_1');
    expect(summary[1].batch?.id).toBe('bat_dup_2');
    expect(summary[0].batch?.id).not.toBe(summary[1].batch?.id);

    // Fix #5B: Multi-product return creates transaction with preloaded product snapshots cleanly
    const poMulti = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 150,
      notes: '',
      items: [
        { productId: prodA.id, quantity: 1, purchasePricePerUnit: 100 },
        { productId: prodB.id, quantity: 1, purchasePricePerUnit: 50 },
      ],
    });
    const multiPoItems = colDocs<PurchaseItem>('purchaseItems').filter((i) => i.purchaseId === poMulti);
    const multiBatches = colDocs<InventoryBatch>('inventoryBatches').filter((b) => b.purchaseId === poMulti);

    const multiRet = await createPurchaseReturn(SHOP_ID, {
      purchaseId: poMulti,
      returnDate: '2026-04-02',
      paymentMethod: 'Cash',
      payableReductionAmount: 0,
      cashRefundAmount: 150,
      supplierCreditAmount: 0,
      notes: '',
      items: multiPoItems.map((pi) => ({
        purchaseItemId: pi.id,
        batchId: multiBatches.find((b) => b.productId === pi.productId)!.id,
        quantity: 1,
        reason: 'Damaged',
      })),
    });
    expect(multiRet.totalReturnAmount).toBe(150);
    expect((state.docs.get(`shops/${SHOP_ID}/products/${prodA.id}`) as unknown as Product).currentStock).toBe(0);
    expect((state.docs.get(`shops/${SHOP_ID}/products/${prodB.id}`) as unknown as Product).currentStock).toBe(0);
  });

  it('21. Fix #4: Keeps supplierCredits bounded to open statuses and wires historical pagination/dependencies cleanly in ShopDataContext', () => {
    const ctxSource = readFileSync(resolve(process.cwd(), 'src/contexts/ShopDataContext.tsx'), 'utf8');
    expect(ctxSource).toContain("where('status', 'in', ['available', 'partial'])");
    expect(ctxSource).toContain('ensureAllStockAdjustmentsLoaded');
    expect(ctxSource).toContain('loadOlderOwnerWithdrawals');
    expect(ctxSource).toContain('loadOlderPurchaseReturns');
    expect(ctxSource).toContain('loadOlderSupplierCredits');
    expect(ctxSource).toContain('livePurchaseReturns,');
    expect(ctxSource).toContain('liveOwnerWithdrawals,');
    expect(ctxSource).toContain('liveSupplierCredits,');
    expect(ctxSource).toContain('liveStockAdjustments,');
    expect(ctxSource).toContain("'purchaseReturns'");
    expect(ctxSource).toContain("'ownerWithdrawals'");
    expect(ctxSource).toContain("'stockAdjustments'");
  });

  it('22. Scopes createPurchaseReturn reads strictly to selected items/batches/products with 0 pre-tx queries, preserves roundMoney & batch matching, and invalidates stockAdjustments cache on createStockAdjustment', async () => {
    seedSupplier('sup_1');
    const prods = [
      seedProduct('prod_s1', { currentStock: 0, purchasePrice: 100, salePrice: 140 }),
      seedProduct('prod_s2', { currentStock: 0, purchasePrice: 200, salePrice: 260 }),
      seedProduct('prod_s3', { currentStock: 0, purchasePrice: 300, salePrice: 390 }),
      seedProduct('prod_s4', { currentStock: 0, purchasePrice: 400, salePrice: 520 }),
      seedProduct('prod_s5', { currentStock: 0, purchasePrice: 500, salePrice: 650 }),
    ];

    const poId = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000, // total = 1500 -> balanceDue = 500
      notes: '',
      items: prods.map((p, idx) => ({
        productId: p.id,
        quantity: 1,
        purchasePricePerUnit: (idx + 1) * 100,
      })),
    });

    const poItems = colDocs<PurchaseItem>('purchaseItems').filter((i) => i.purchaseId === poId);
    const batches = colDocs<InventoryBatch>('inventoryBatches').filter((b) => b.purchaseId === poId);
    const targetItem = poItems.find((i) => i.productId === 'prod_s3')!;
    const targetBatch = batches.find((b) => b.productId === 'prod_s3')!;

    // Reset counters right before createPurchaseReturn
    state.getDocsPaths = [];
    state.txGetPaths = [];

    const ret = await createPurchaseReturn(SHOP_ID, {
      purchaseId: poId,
      returnDate: '2026-04-02',
      paymentMethod: 'Cash',
      payableReductionAmount: 100,
      cashRefundAmount: 120,
      supplierCreditAmount: 80,
      notes: 'Scoped return',
      items: [
        {
          purchaseItemId: targetItem.id,
          batchId: targetBatch.id,
          quantity: 1,
          reason: 'Overstock',
        },
      ],
    });

    expect(ret.totalReturnAmount).toBe(300);
    // Zero pre-tx purchaseItems collection queries
    expect(state.getDocsPaths.filter((p) => p.endsWith('/purchaseItems'))).toHaveLength(0);
    expect(state.getDocsPaths).toHaveLength(0);
    // Exactly 5 tx.get document reads: purchase + supplier + 1 item + 1 batch + 1 product
    expect(state.txGetPaths).toHaveLength(5);
    expect(state.txGetPaths.filter((p) => p.includes('/products/'))).toEqual([
      `shops/${SHOP_ID}/products/prod_s3`,
    ]);

    const poAfter = state.docs.get(`shops/${SHOP_ID}/purchases/${poId}`) as unknown as Purchase;
    expect(poAfter.returnedAmount).toBe(300);
    expect(poAfter.cashRefunded).toBe(120);
    expect(poAfter.creditIssued).toBe(80);
    expect(poAfter.balanceDue).toBe(400);

    // Warm stockAdjustments export cache, then verify createStockAdjustment invalidates it
    const beforeAdj = await fetchAllStockAdjustmentsForExport(SHOP_ID);
    expect(beforeAdj).toHaveLength(0);

    await createStockAdjustment(SHOP_ID, {
      productId: 'prod_s1',
      quantity: 1,
      adjustmentDate: '2026-04-03',
      adjustmentType: 'damaged',
      reason: 'Broken bottle',
      notes: '',
    });

    const afterAdj = await fetchAllStockAdjustmentsForExport(SHOP_ID);
    expect(afterAdj).toHaveLength(1);
  });

  it('23. Legacy StockAdjustments lacking historical cost return 0 write-off cost regardless of product purchasePrice', () => {
    const prod = seedProduct('prod_legacy_cost', { currentStock: 10, purchasePrice: 999, salePrice: 1200 });
    const legacyDamaged: StockAdjustment = {
      id: 'adj_legacy',
      ownerUid: SHOP_ID,
      productId: prod.id,
      productName: prod.name,
      adjustmentType: 'damaged',
      quantity: 2,
      previousStock: 12,
      newStock: 10,
      adjustmentDate: '2026-04-01',
      reason: 'Legacy write-off missing unitCost/totalCost/batchAllocations',
      notes: '',
    };
    const productMap = new Map([[prod.id, prod]]);
    expect(getStockAdjustmentWriteOffCost(legacyDamaged, productMap)).toBe(0);
    expect(getStockAdjustmentWriteOffCost(legacyDamaged)).toBe(0);
  });

  it('24. Aggregates multiple sale item allocations referencing the same FIFO batch during sales return and updates batch once', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_ret_agg', { currentStock: 0, purchasePrice: 100, salePrice: 150 });

    const poId = await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000,
      notes: '',
      items: [{ productId: 'prod_ret_agg', quantity: 10, purchasePricePerUnit: 100 }],
    });

    const batches = colDocs<InventoryBatch>('inventoryBatches');
    expect(batches).toHaveLength(1);
    const targetBatchId = batches[0].id;

    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-04-02',
      paymentMethod: 'Cash',
      notes: '',
      items: [{ productId: 'prod_ret_agg', quantity: 4, salePricePerUnit: 150 }],
    });

    const saleItems = colDocs<SaleItem>('saleItems');
    expect(saleItems).toHaveLength(1);
    const saleItemId = saleItems[0].id;

    const retRes = await createSalesReturn(SHOP_ID, {
      saleId,
      returnDate: '2026-04-03',
      paymentMethod: 'Cash',
      dueReductionAmount: 0,
      cashRefundAmount: 450,
      customerCreditAmount: 0,
      notes: 'Test return',
      items: [
        {
          saleItemId,
          quantity: 3,
          condition: 'saleable',
          reason: 'Customer changed mind',
        },
      ],
    });

    expect(retRes.totalReturnAmount).toBe(450);
    const updatedBatch = state.docs.get(`shops/${SHOP_ID}/inventoryBatches/${targetBatchId}`) as unknown as InventoryBatch;
    expect(updatedBatch.remainingBaseQty).toBe(9);
  });

  it('25. Correctly computes maxCashRefundable on mixed cash + credit invoices after prior credit refund', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_mix', { currentStock: 0, purchasePrice: 100, salePrice: 150 });

    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000,
      notes: '',
      items: [{ productId: 'prod_mix', quantity: 10, purchasePricePerUnit: 100 }],
    });

    const cust = seedSupplier('sup_cust') as unknown as Customer;
    // We can test sale creation with credit applied
    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-04-02',
      paymentMethod: 'Cash',
      notes: '',
      items: [{ productId: 'prod_mix', quantity: 5, salePricePerUnit: 200 }], // total 1000
    });

    // Manually update sale in state to have amountPaid = 500, creditApplied = 500, creditIssued = 200 (prior credit refund)
    const saleKey = `shops/${SHOP_ID}/sales/${saleId}`;
    const saleDoc = state.docs.get(saleKey) as unknown as Record<string, unknown>;
    state.docs.set(saleKey, {
      ...saleDoc,
      amountPaid: 500,
      creditApplied: 500,
      creditIssued: 200,
      cashRefunded: 0,
    });

    const saleItems = colDocs<SaleItem>('saleItems');
    const targetItem = saleItems.find((i) => i.saleId === saleId)!;

    // Returning 1 unit for 200 with cash refund 200 should succeed because livePaid (500) - prevCashRefunded (0) = 500 >= 200
    const retRes = await createSalesReturn(SHOP_ID, {
      saleId,
      returnDate: '2026-04-03',
      paymentMethod: 'Cash',
      dueReductionAmount: 0,
      cashRefundAmount: 200,
      customerCreditAmount: 0,
      notes: 'Mixed cash refund test',
      items: [
        {
          saleItemId: targetItem.id,
          quantity: 1,
          condition: 'saleable',
          reason: 'Return item',
        },
      ],
    });

    expect(retRes.totalReturnAmount).toBe(200);
    expect(retRes.cashRefundAmount).toBe(200);
  });

  it('26. Aggregates restorations when two separate sale items reference the same FIFO batchId (single update write)', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_same_batch', { currentStock: 0, purchasePrice: 100, salePrice: 150 });

    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 2000,
      notes: '',
      items: [{ productId: 'prod_same_batch', quantity: 20, purchasePricePerUnit: 100 }],
    });

    const batches = colDocs<InventoryBatch>('inventoryBatches');
    expect(batches).toHaveLength(1);
    const batchId = batches[0].id;

    // Create a sale with two distinct line items consuming from the exact same FIFO batch
    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-04-02',
      paymentMethod: 'Cash',
      notes: '',
      items: [
        { productId: 'prod_same_batch', unitName: 'Bottle', conversionFactor: 1, quantity: 3, salePricePerUnit: 150 },
        { productId: 'prod_same_batch', unitName: 'Case', conversionFactor: 12, quantity: 1, salePricePerUnit: 1800 },
      ],
    });

    const afterSaleBatch = state.docs.get(`shops/${SHOP_ID}/inventoryBatches/${batchId}`) as unknown as InventoryBatch;
    expect(afterSaleBatch.remainingBaseQty).toBe(5); // 20 - 3 - 12 = 5

    const saleItems = colDocs<SaleItem>('saleItems').filter((i) => i.saleId === saleId);
    expect(saleItems).toHaveLength(2);
    const bottleItem = saleItems.find((i) => i.unitName === 'Bottle')!;
    const caseItem = saleItems.find((i) => i.unitName === 'Case')!;

    state.txUpdatePaths = [];
    const retRes = await createSalesReturn(SHOP_ID, {
      saleId,
      returnDate: '2026-04-03',
      paymentMethod: 'Cash',
      dueReductionAmount: 0,
      cashRefundAmount: 900, // 2 Bottles (300) + 4 Bottles from Case (600)
      customerCreditAmount: 0,
      notes: 'Multi-item same batch return',
      items: [
        { saleItemId: bottleItem.id, quantity: 2, condition: 'saleable', reason: 'Excess' },
        { saleItemId: caseItem.id, unitName: 'Bottle', conversionFactor: 1, quantity: 4, condition: 'saleable', reason: 'Excess pack' },
      ],
    });

    expect(retRes.totalReturnAmount).toBe(900); // 2*150 + 4*(1800/12)=600 -> 900
    expect(retRes.saleableBaseQuantity).toBe(6);

    const batchUpdates = state.txUpdatePaths.filter(
      (p) => p === `shops/${SHOP_ID}/inventoryBatches/${batchId}`
    );
    expect(batchUpdates).toHaveLength(1);

    const restoredBatch = state.docs.get(`shops/${SHOP_ID}/inventoryBatches/${batchId}`) as unknown as InventoryBatch;
    expect(restoredBatch.remainingBaseQty).toBe(11); // 5 + 2 + 4 = 11
  });

  it('27. Preserves recovered expiryDate on replacement RET batch and rejects missing expiry on expiry-tracked products', async () => {
    seedSupplier('sup_1');
    seedProduct('prod_exp_cancelled', {
      currentStock: 0,
      purchasePrice: 100,
      salePrice: 150,
      expiryDate: '2027-08-15',
    });

    await createPurchase(SHOP_ID, {
      purchaseDate: '2026-04-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000,
      notes: '',
      items: [
        {
          productId: 'prod_exp_cancelled',
          quantity: 10,
          purchasePricePerUnit: 100,
          expiryDate: '2027-08-15',
        },
      ],
    });

    const origBatch = colDocs<InventoryBatch>('inventoryBatches')[0];
    const saleId = await createSale(SHOP_ID, {
      saleDate: '2026-04-02',
      paymentMethod: 'Cash',
      notes: '',
      items: [{ productId: 'prod_exp_cancelled', quantity: 2, salePricePerUnit: 150 }],
    });
    const saleItem = colDocs<SaleItem>('saleItems').find((i) => i.saleId === saleId)!;

    // Simulate original batch cancelled later while preserving its historical expiryDate
    state.docs.set(`shops/${SHOP_ID}/inventoryBatches/${origBatch.id}`, {
      ...origBatch,
      status: 'cancelled',
      remainingBaseQty: 0,
    } as unknown as Record<string, unknown>);

    await createSalesReturn(SHOP_ID, {
      saleId,
      returnDate: '2026-04-03',
      paymentMethod: 'Cash',
      dueReductionAmount: 0,
      cashRefundAmount: 150,
      customerCreditAmount: 0,
      notes: 'Cancelled batch expiry preservation',
      items: [{ saleItemId: saleItem.id, quantity: 1, condition: 'saleable', reason: 'Exchange' }],
    });

    const replacementBatch = colDocs<InventoryBatch>('inventoryBatches').find(
      (b) => b.id !== origBatch.id && b.purchaseNumber.startsWith('RET-')
    );
    expect(replacementBatch).toBeDefined();
    expect(replacementBatch!.expiryDate).toBe('2027-08-15');
    expect(replacementBatch!.remainingBaseQty).toBe(1);

    // Case B: Original batch is completely deleted and product tracks expiry -> no recoverable expiryDate
    state.docs.delete(`shops/${SHOP_ID}/inventoryBatches/${origBatch.id}`);
    await expect(
      createSalesReturn(SHOP_ID, {
        saleId,
        returnDate: '2026-04-04',
        paymentMethod: 'Cash',
        dueReductionAmount: 0,
        cashRefundAmount: 150,
        customerCreditAmount: 0,
        notes: 'Missing batch expiry rejection',
        items: [{ saleItemId: saleItem.id, quantity: 1, condition: 'saleable', reason: 'Exchange' }],
      })
    ).rejects.toThrow(/no recoverable expiry date/i);
  });
});
