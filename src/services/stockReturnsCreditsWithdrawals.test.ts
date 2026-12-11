// @vitest-environment node
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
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

  const limit = (count: number) => ({ __type: 'limit', count });

  const query = (
    colRef: { __type: string; path: string },
    ...constraints: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>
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
    constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
  }) => {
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
    const staged = new Map(state.docs);
    const tx = {
      get: async (ref: { path: string }) => makeSnap(ref.path, staged.get(ref.path)),
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        staged.set(ref.path, structuredClone(data));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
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
    limit,
    query,
    getDoc,
    getDocs,
    runTransaction,
    serverTimestamp,
  };
});

import { computeDashboardSummary } from '../utils/analytics';
import { getKarachiDateIso } from '../utils/formatters';
import { computeInventoryValuationSummary } from '../utils/packaging';
import { buildReportData } from '../utils/reports';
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
    expect(dash.overallNetProfit).toBe(160); // 210 gross profit - 50 expenses (Owner drawings NOT in expenses)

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
});
