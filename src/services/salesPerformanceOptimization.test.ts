// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  InventoryBatch,
  Product,
  Sale,
  SaleItem,
  StaffCatalogItem,
  StaffMember,
  StorefrontCatalogItem,
  WebsiteOrder,
} from '../types/shop';

const store = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  counts: {
    getDocCalls: 0,
    getDocsCalls: 0,
    getDocsReturnedDocs: 0,
    txAttempts: 0,
    txGetCalls: 0,
    txSetCalls: 0,
    txUpdateCalls: 0,
    txDeleteCalls: 0,
    batchCommits: 0,
    batchOps: 0,
  },
  onBeforeTxGet: null as null | ((refPath: string, attempt: number) => Promise<void> | void),
  resetCounts() {
    this.counts.getDocCalls = 0;
    this.counts.getDocsCalls = 0;
    this.counts.getDocsReturnedDocs = 0;
    this.counts.txAttempts = 0;
    this.counts.txGetCalls = 0;
    this.counts.txSetCalls = 0;
    this.counts.txUpdateCalls = 0;
    this.counts.txDeleteCalls = 0;
    this.counts.batchCommits = 0;
    this.counts.batchOps = 0;
  },
}));

vi.mock('../lib/firebase', () => ({
  auth: {
    currentUser: {
      uid: 'owner_shop_opt',
      displayName: '',
      email: 'owner@caremart.pk',
      getIdToken: async () => 'test-token',
    },
  },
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

vi.mock('./discordNotificationService', () => ({
  notifyDiscordTransaction: vi.fn(async () => undefined),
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
      const id = `auto_${store.autoIdSeq++}`;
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

  const getDoc = async (ref: { path: string }) => {
    store.counts.getDocCalls += 1;
    return makeSnap(ref.path, store.docs.get(ref.path));
  };

  const getDocs = async (q: {
    __type: string;
    path: string;
    constraints?: Array<{ __type: string; field?: string; op?: string; value?: unknown; count?: number }>;
  }) => {
    store.counts.getDocsCalls += 1;
    const prefix = `${q.path}/`;
    const matched: Array<{ id: string; data: () => Record<string, unknown> }> = [];
    let maxCount: number | null = null;

    for (const c of q.constraints || []) {
      if (c.__type === 'limit' && typeof c.count === 'number') {
        maxCount = c.count;
      }
      if (c.__type === 'where' && c.op === 'in' && Array.isArray(c.value) && c.value.length > 30) {
        throw new Error('INVALID_ARGUMENT: IN supports a maximum of 30 values');
      }
    }

    for (const [docPath, raw] of store.docs.entries()) {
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

      matched.push({
        id: remainder,
        data: () => structuredClone(raw),
      });
      if (maxCount !== null && matched.length >= maxCount) break;
    }

    store.counts.getDocsReturnedDocs += matched.length;
    return {
      empty: matched.length === 0,
      docs: matched,
    };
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
    store.counts.txAttempts += 1;
    const currentAttempt = store.counts.txAttempts;
    const staged = new Map<string, Record<string, unknown>>();
    for (const [k, v] of store.docs.entries()) {
      staged.set(k, structuredClone(v));
    }
    let hasWritten = false;

    const tx = {
      get: async (ref: { path: string }) => {
        if (hasWritten) {
          throw new Error('Firestore transactions require all reads before all writes.');
        }
        if (store.onBeforeTxGet) {
          await store.onBeforeTxGet(ref.path, currentAttempt);
          const live = store.docs.get(ref.path);
          if (live) {
            staged.set(ref.path, structuredClone(live));
          } else {
            staged.delete(ref.path);
          }
        }
        store.counts.txGetCalls += 1;
        return makeSnap(ref.path, staged.get(ref.path));
      },
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        hasWritten = true;
        store.counts.txSetCalls += 1;
        staged.set(ref.path, structuredClone(data));
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        hasWritten = true;
        store.counts.txUpdateCalls += 1;
        const cur = staged.get(ref.path) || {};
        staged.set(ref.path, { ...cur, ...structuredClone(patch) });
      },
      delete: (ref: { path: string }) => {
        hasWritten = true;
        store.counts.txDeleteCalls += 1;
        staged.delete(ref.path);
      },
    };

    const result = await updateFn(tx);
    store.docs.clear();
    for (const [k, v] of staged.entries()) {
      store.docs.set(k, v);
    }
    return result;
  };

  const writeBatch = () => {
    const ops: Array<() => void> = [];
    return {
      set: (ref: { path: string }, data: Record<string, unknown>) => {
        ops.push(() => {
          store.counts.batchOps += 1;
          store.docs.set(ref.path, structuredClone(data));
        });
      },
      update: (ref: { path: string }, patch: Record<string, unknown>) => {
        ops.push(() => {
          store.counts.batchOps += 1;
          const cur = store.docs.get(ref.path) || {};
          store.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
        });
      },
      delete: (ref: { path: string }) => {
        ops.push(() => {
          store.counts.batchOps += 1;
          store.docs.delete(ref.path);
        });
      },
      commit: async () => {
        store.counts.batchCommits += 1;
        for (const op of ops) op();
      },
    };
  };

  return {
    collection,
    doc,
    where,
    limit,
    query,
    getDoc,
    getDocs,
    runTransaction,
    writeBatch,
    deleteDoc: async (ref: { path: string }) => {
      store.docs.delete(ref.path);
    },
    setDoc: async (ref: { path: string }, data: Record<string, unknown>) => {
      store.docs.set(ref.path, structuredClone(data));
    },
    updateDoc: async (ref: { path: string }, patch: Record<string, unknown>) => {
      const cur = store.docs.get(ref.path) || {};
      store.docs.set(ref.path, { ...cur, ...structuredClone(patch) });
    },
    deleteField: () => ({ __deleteField: true }),
    serverTimestamp: () => 'SERVER_TIMESTAMP',
  };
});

import {
  clearPerfMetrics,
  getSalesSaveBreakdown,
  type SalesSaveBreakdown,
} from '../utils/perfMonitor';
import { createSale, selectMinimalFifoBatchPrefix } from './shopService';
import { syncStaffCatalogDocuments } from './staffService';
import { syncStorefrontCatalogDocuments } from './websiteOrderService';
import {
  enqueueSaleCooccurrenceUpdate,
  isSaleHandledIncrementally,
} from './upsellCooccurrenceService';

const SHOP_ID = 'owner_shop_opt';

function makeProduct(index: number, overrides: Partial<Product> = {}): Product {
  const id = overrides.id || `prod_${index}`;
  return {
    id,
    ownerUid: SHOP_ID,
    name: `Product ${index}`,
    categoryId: 'cat_1',
    categoryName: 'Groceries',
    brandId: 'br_1',
    brandName: 'CareBrand',
    purchasePrice: 100,
    salePrice: 150,
    wholesalePrice: 135,
    currentStock: 40,
    minStockLevel: 5,
    maxStockLevel: 100,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: 'sup_1',
    supplierName: 'Main Supplier',
    expiryDate: '',
    profitMarginPct: 33.33,
    isActive: true,
    ...overrides,
  };
}

function seedSkuWithBatches(
  productCount: number,
  batchesPerSku: number
): { products: Product[]; batches: InventoryBatch[] } {
  store.docs.clear();
  store.autoIdSeq = 1;
  store.docs.set(`shops/${SHOP_ID}/settings/general`, {
    ownerUid: SHOP_ID,
    shopName: 'CareMart',
    ownerName: 'Hassan',
  });

  const products: Product[] = [];
  const batches: InventoryBatch[] = [];

  for (let p = 1; p <= productCount; p += 1) {
    const qtyPerBatch = 10;
    const prod = makeProduct(p, {
      currentStock: qtyPerBatch * batchesPerSku,
      purchasePrice: 100 + p,
      salePrice: 180 + p,
    });
    products.push(prod);
    store.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, { ...prod });

    for (let b = 1; b <= batchesPerSku; b += 1) {
      const batchId = `batch_${prod.id}_${b}`;
      const batch: InventoryBatch = {
        id: batchId,
        ownerUid: SHOP_ID,
        productId: prod.id,
        productName: prod.name,
        purchaseId: `po_${b}`,
        purchaseNumber: `PO-${b}`,
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        purchaseDate: `2026-01-0${b}`,
        initialBaseQty: qtyPerBatch,
        remainingBaseQty: qtyPerBatch,
        unitCostInBase: 90 + b * 5,
        expiryDate: '',
        status: 'active',
        createdAt: { seconds: 1700000000 + b * 100 } as unknown as InventoryBatch['createdAt'],
      };
      batches.push(batch);
      store.docs.set(`shops/${SHOP_ID}/inventoryBatches/${batchId}`, { ...batch });
    }
  }

  return { products, batches };
}

function getRecordedSaleAndItems(): { sale: Sale; items: SaleItem[] } {
  let sale: Sale | null = null;
  const items: SaleItem[] = [];
  for (const [docPath, raw] of store.docs.entries()) {
    if (docPath.startsWith(`shops/${SHOP_ID}/sales/`)) {
      sale = { id: docPath.split('/').pop()!, ...(raw as Omit<Sale, 'id'>) };
    } else if (docPath.startsWith(`shops/${SHOP_ID}/saleItems/`)) {
      items.push({ id: docPath.split('/').pop()!, ...(raw as Omit<SaleItem, 'id'>) });
    }
  }
  if (!sale) throw new Error('Expected sale document to exist');
  items.sort((a, b) => a.productId.localeCompare(b.productId));
  return { sale, items };
}

describe('P1-P5 Sales Performance Optimizations & Safety Guarantees', () => {
  beforeEach(() => {
    store.docs.clear();
    store.autoIdSeq = 1;
    store.onBeforeTxGet = null;
    store.resetCounts();
    clearPerfMetrics();
  });

  describe('P1: Exact Before vs After read/write comparison (1, 10, 50 items, B=4 active batches/SKU)', () => {
    it('reduces queries and document reads via FIFO prefix locking with identical COGS, profit, stock, and batch allocations', async () => {
      const sizes = [1, 10, 50] as const;
      const BATCHES_PER_SKU = 4;
      const comparisonRows: Array<{
        items: number;
        before: {
          queries: number;
          docsRead: number;
          docsWritten: number;
          txAttempts: number;
          totalCost: number;
          totalProfit: number;
        };
        after: {
          queries: number;
          docsRead: number;
          docsWritten: number;
          txAttempts: number;
          fastPathUsed: boolean;
          fallbackTriggered: boolean;
          totalCost: number;
          totalProfit: number;
        };
      }> = [];

      for (const itemCount of sizes) {
        // 1) BEFORE (Legacy full-batch pre-query + lock all B batches per SKU + seller lookup)
        const legacySeed = seedSkuWithBatches(itemCount, BATCHES_PER_SKU);
        const lineItems = legacySeed.products.map((prod) => ({
          productId: prod.id,
          unitName: 'Piece',
          conversionFactor: 1,
          quantity: 3, // Covered completely by Batch #1 (remaining 10)
          salePricePerUnit: prod.salePrice,
        }));

        store.resetCounts();
        clearPerfMetrics();
        await createSale(SHOP_ID, {
          saleDate: '2026-11-29',
          paymentMethod: 'Cash',
          notes: 'Legacy baseline',
          items: lineItems,
        });
        const beforeBreakdown = getSalesSaveBreakdown() as SalesSaveBreakdown;
        const legacyResult = getRecordedSaleAndItems();

        // 2) AFTER (P1 minimal FIFO prefix + expectedStockByProduct + cached recordedBy)
        const optSeed = seedSkuWithBatches(itemCount, BATCHES_PER_SKU);
        const requestedBaseByProduct = new Map<string, number>();
        const expectedStockByProduct: Record<string, number> = {};
        for (const prod of optSeed.products) {
          requestedBaseByProduct.set(prod.id, 3);
          expectedStockByProduct[prod.id] = prod.currentStock;
        }
        const { prefixBatchIds, hasMoreActiveBatchesByProduct } = selectMinimalFifoBatchPrefix(
          optSeed.batches,
          requestedBaseByProduct
        );

        expect(prefixBatchIds).toHaveLength(itemCount); // Only 1 batch per SKU instead of 4!

        store.resetCounts();
        clearPerfMetrics();
        await createSale(
          SHOP_ID,
          {
            saleDate: '2026-11-29',
            paymentMethod: 'Cash',
            notes: 'Optimized P1',
            items: lineItems,
          },
          {
            activeBatchIds: prefixBatchIds,
            expectedStockByProduct,
            hasMoreActiveBatchesByProduct,
            recordedBy: {
              staffId: '__owner__',
              staffName: 'Owner (Hassan)',
            },
          }
        );
        const afterBreakdown = getSalesSaveBreakdown() as SalesSaveBreakdown;
        const optResult = getRecordedSaleAndItems();

        // Identical financial & FIFO math
        expect(optResult.sale.totalAmount).toBe(legacyResult.sale.totalAmount);
        expect(optResult.sale.totalCost).toBe(legacyResult.sale.totalCost);
        expect(optResult.sale.totalProfit).toBe(legacyResult.sale.totalProfit);
        expect(optResult.sale.totalQuantity).toBe(legacyResult.sale.totalQuantity);
        expect(optResult.items.map((i) => i.batchAllocations)).toEqual(
          legacyResult.items.map((i) => i.batchAllocations)
        );

        // Exact expected P1 read/write counts:
        // Before: pre-queries = ceil(P/30), preDocsRead = P*B + 1(seller), txReads = P + P*B => total = 2*P*B + P + 1
        // After: queries = 0, docsRead = P (products) + P (1 prefix batch per SKU) = 2*P
        const expectedBeforeQueries = Math.ceil(itemCount / 30);
        const expectedBeforeDocsRead = 2 * itemCount * BATCHES_PER_SKU + itemCount + 1;
        const expectedAfterDocsRead = 2 * itemCount;
        const expectedWrites = 2 * itemCount + itemCount + itemCount + 2;

        expect(beforeBreakdown.totals.totalQueries).toBe(expectedBeforeQueries);
        expect(beforeBreakdown.totals.totalDocsRead).toBe(expectedBeforeDocsRead);
        expect(beforeBreakdown.totals.totalDocsWritten).toBe(expectedWrites);
        expect(beforeBreakdown.totals.fastPathUsed).toBe(false);

        expect(afterBreakdown.totals.totalQueries).toBe(0);
        expect(afterBreakdown.totals.totalDocsRead).toBe(expectedAfterDocsRead);
        expect(afterBreakdown.totals.totalDocsWritten).toBe(expectedWrites);
        expect(afterBreakdown.totals.fastPathUsed).toBe(true);
        expect(afterBreakdown.totals.fallbackTriggered).toBe(false);
        expect(afterBreakdown.totals.txAttempts).toBe(1);

        comparisonRows.push({
          items: itemCount,
          before: {
            queries: beforeBreakdown.totals.totalQueries,
            docsRead: beforeBreakdown.totals.totalDocsRead,
            docsWritten: beforeBreakdown.totals.totalDocsWritten,
            txAttempts: beforeBreakdown.totals.txAttempts,
            totalCost: legacyResult.sale.totalCost,
            totalProfit: legacyResult.sale.totalProfit,
          },
          after: {
            queries: afterBreakdown.totals.totalQueries,
            docsRead: afterBreakdown.totals.totalDocsRead,
            docsWritten: afterBreakdown.totals.totalDocsWritten,
            txAttempts: afterBreakdown.totals.txAttempts,
            fastPathUsed: afterBreakdown.totals.fastPathUsed,
            fallbackTriggered: afterBreakdown.totals.fallbackTriggered,
            totalCost: optResult.sale.totalCost,
            totalProfit: optResult.sale.totalProfit,
          },
        });
      }

      // Emit exact measured table for verification log
      console.info('[P1_BENCHMARK_BEFORE_VS_AFTER]', JSON.stringify(comparisonRows));
    });
  });

  describe('P1: In-transaction safety fallback & unbatched fast path', () => {
    it('detects concurrent back-dated purchase restock inside transaction, falls back to full batch query, and computes exact FIFO COGS', async () => {
      const prod = makeProduct(1, { currentStock: 10, purchasePrice: 100, salePrice: 180 });
      const b1: InventoryBatch = {
        id: 'b_jan05',
        ownerUid: SHOP_ID,
        productId: prod.id,
        productName: prod.name,
        purchaseId: 'po_1',
        purchaseNumber: 'PO-1',
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        purchaseDate: '2026-01-05',
        initialBaseQty: 10,
        remainingBaseQty: 10,
        unitCostInBase: 100,
        expiryDate: '',
        status: 'active',
        createdAt: { seconds: 200 } as unknown as InventoryBatch['createdAt'],
      };
      store.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, { ...prod });
      store.docs.set(`shops/${SHOP_ID}/inventoryBatches/${b1.id}`, { ...b1 });

      // Client selects prefix when only b_jan05 exists and currentStock is 10
      const requestedBase = new Map([[prod.id, 4]]);
      const { prefixBatchIds, hasMoreActiveBatchesByProduct } = selectMinimalFifoBatchPrefix(
        [b1],
        requestedBase
      );
      expect(prefixBatchIds).toEqual(['b_jan05']);

      // Simulate concurrent back-dated purchase arriving right as attempt 1 begins reading
      let injected = false;
      store.onBeforeTxGet = (_path, attempt) => {
        if (attempt === 1 && !injected) {
          injected = true;
          const backdatedBatch: InventoryBatch = {
            id: 'b_jan01_cheaper',
            ownerUid: SHOP_ID,
            productId: prod.id,
            productName: prod.name,
            purchaseId: 'po_0',
            purchaseNumber: 'PO-0',
            supplierId: 'sup_1',
            supplierName: 'Main Supplier',
            purchaseDate: '2026-01-01',
            initialBaseQty: 5,
            remainingBaseQty: 5,
            unitCostInBase: 60,
            expiryDate: '',
            status: 'active',
            createdAt: { seconds: 100 } as unknown as InventoryBatch['createdAt'],
          };
          store.docs.set(`shops/${SHOP_ID}/inventoryBatches/${backdatedBatch.id}`, {
            ...backdatedBatch,
          });
          store.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, {
            ...prod,
            currentStock: 15,
          });
        }
      };

      await createSale(
        SHOP_ID,
        {
          saleDate: '2026-11-29',
          paymentMethod: 'Cash',
          notes: 'Backdated restock test',
          items: [
            {
              productId: prod.id,
              unitName: 'Piece',
              conversionFactor: 1,
              quantity: 4,
              salePricePerUnit: 180,
            },
          ],
        },
        {
          activeBatchIds: prefixBatchIds,
          expectedStockByProduct: { [prod.id]: 10 },
          hasMoreActiveBatchesByProduct,
          recordedBy: { staffId: '__owner__', staffName: 'Owner' },
        }
      );

      const breakdown = getSalesSaveBreakdown() as SalesSaveBreakdown;
      expect(breakdown.totals.fallbackTriggered).toBe(true);
      expect(breakdown.totals.fastPathUsed).toBe(false);
      expect(breakdown.totals.txAttempts).toBe(2);
      expect(breakdown.totals.totalQueries).toBe(1);

      const { sale, items } = getRecordedSaleAndItems();
      // Must consume 4 units from back-dated batch @ 60 => totalCost = 240, profit = 480
      expect(sale.totalCost).toBe(240);
      expect(sale.totalProfit).toBe(480);
      expect(items[0].batchAllocations).toEqual([
        { batchId: 'b_jan01_cheaper', consumedBaseQty: 4, unitCostInBase: 60 },
      ]);
      const updatedProd = store.docs.get(`shops/${SHOP_ID}/products/${prod.id}`) as unknown as Product;
      expect(updatedProd.currentStock).toBe(11);
      const updatedBackdated = store.docs.get(
        `shops/${SHOP_ID}/inventoryBatches/b_jan01_cheaper`
      ) as unknown as InventoryBatch;
      expect(updatedBackdated.remainingBaseQty).toBe(1);
    });

    it('detects concurrent sale depleting prefix batch #1, falls back to full batch fetch, and splits FIFO cleanly across b1 + b2', async () => {
      const prod = makeProduct(1, { currentStock: 15, purchasePrice: 90, salePrice: 150 });
      const b1: InventoryBatch = {
        id: 'b_1',
        ownerUid: SHOP_ID,
        productId: prod.id,
        productName: prod.name,
        purchaseId: 'po_1',
        purchaseNumber: 'PO-1',
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        purchaseDate: '2026-01-01',
        initialBaseQty: 5,
        remainingBaseQty: 5,
        unitCostInBase: 80,
        expiryDate: '',
        status: 'active',
        createdAt: { seconds: 100 } as unknown as InventoryBatch['createdAt'],
      };
      const b2: InventoryBatch = {
        id: 'b_2',
        ownerUid: SHOP_ID,
        productId: prod.id,
        productName: prod.name,
        purchaseId: 'po_2',
        purchaseNumber: 'PO-2',
        supplierId: 'sup_1',
        supplierName: 'Main Supplier',
        purchaseDate: '2026-01-05',
        initialBaseQty: 10,
        remainingBaseQty: 10,
        unitCostInBase: 100,
        expiryDate: '',
        status: 'active',
        createdAt: { seconds: 200 } as unknown as InventoryBatch['createdAt'],
      };
      store.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, { ...prod });
      store.docs.set(`shops/${SHOP_ID}/inventoryBatches/${b1.id}`, { ...b1 });
      store.docs.set(`shops/${SHOP_ID}/inventoryBatches/${b2.id}`, { ...b2 });

      // Request qty 4 -> prefix only locks b_1 (remaining 5) while hasMoreActiveBatches = true
      const { prefixBatchIds, hasMoreActiveBatchesByProduct } = selectMinimalFifoBatchPrefix(
        [b1, b2],
        new Map([[prod.id, 4]])
      );
      expect(prefixBatchIds).toEqual(['b_1']);
      expect(hasMoreActiveBatchesByProduct[prod.id]).toBe(true);

      // Simulate concurrent sale reducing b_1 from 5 -> 2 and currentStock 15 -> 12
      let mutated = false;
      store.onBeforeTxGet = (_path, attempt) => {
        if (attempt === 1 && !mutated) {
          mutated = true;
          store.docs.set(`shops/${SHOP_ID}/inventoryBatches/b_1`, {
            ...b1,
            remainingBaseQty: 2,
          });
          store.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, {
            ...prod,
            currentStock: 12,
          });
        }
      };

      await createSale(
        SHOP_ID,
        {
          saleDate: '2026-11-29',
          paymentMethod: 'Cash',
          notes: 'Concurrent prefix depletion test',
          items: [
            {
              productId: prod.id,
              unitName: 'Piece',
              conversionFactor: 1,
              quantity: 4,
              salePricePerUnit: 150,
            },
          ],
        },
        {
          activeBatchIds: prefixBatchIds,
          expectedStockByProduct: { [prod.id]: 15 },
          hasMoreActiveBatchesByProduct,
          recordedBy: { staffId: '__owner__', staffName: 'Owner' },
        }
      );

      const breakdown = getSalesSaveBreakdown() as SalesSaveBreakdown;
      expect(breakdown.totals.fallbackTriggered).toBe(true);
      expect(breakdown.totals.txAttempts).toBe(2);

      const { sale, items } = getRecordedSaleAndItems();
      // 2 * 80 + 2 * 100 = 360 cost, 600 - 360 = 240 profit
      expect(sale.totalCost).toBe(360);
      expect(sale.totalProfit).toBe(240);
      expect(items[0].batchAllocations).toEqual([
        { batchId: 'b_1', consumedBaseQty: 2, unitCostInBase: 80 },
        { batchId: 'b_2', consumedBaseQty: 2, unitCostInBase: 100 },
      ]);
      expect((store.docs.get(`shops/${SHOP_ID}/inventoryBatches/b_1`) as unknown as InventoryBatch).status).toBe(
        'exhausted'
      );
      expect(
        (store.docs.get(`shops/${SHOP_ID}/inventoryBatches/b_2`) as unknown as InventoryBatch).remainingBaseQty
      ).toBe(8);
      expect((store.docs.get(`shops/${SHOP_ID}/products/${prod.id}`) as unknown as Product).currentStock).toBe(8);
    });

    it('runs unbatched legacy stock on the fast path without false fallback', async () => {
      const prod = makeProduct(1, { currentStock: 10, purchasePrice: 50, salePrice: 90 });
      store.docs.set(`shops/${SHOP_ID}/products/${prod.id}`, { ...prod });

      await createSale(
        SHOP_ID,
        {
          saleDate: '2026-11-29',
          paymentMethod: 'Cash',
          notes: 'Legacy unbatched stock',
          items: [
            {
              productId: prod.id,
              unitName: 'Piece',
              conversionFactor: 1,
              quantity: 3,
              salePricePerUnit: 90,
            },
          ],
        },
        {
          activeBatchIds: [],
          expectedStockByProduct: { [prod.id]: 10 },
          hasMoreActiveBatchesByProduct: { [prod.id]: false },
          recordedBy: { staffId: '__owner__', staffName: 'Owner' },
        }
      );

      const breakdown = getSalesSaveBreakdown() as SalesSaveBreakdown;
      expect(breakdown.totals.fastPathUsed).toBe(true);
      expect(breakdown.totals.fallbackTriggered).toBe(false);
      expect(breakdown.totals.txAttempts).toBe(1);
      expect(breakdown.totals.totalQueries).toBe(0);
      expect(breakdown.totals.totalDocsRead).toBe(1);

      const { sale } = getRecordedSaleAndItems();
      expect(sale.totalCost).toBe(150);
      expect(sale.totalProfit).toBe(120);
    });
  });

  describe('P2: Incremental scoped catalog mirror sync without unnecessary writes', () => {
    it('syncStaffCatalogDocuments writes only changed products and emits zero writes when nothing changed', async () => {
      const p1 = makeProduct(1, { currentStock: 20 });
      const p2 = makeProduct(2, { currentStock: 30 });
      const staff: StaffMember[] = [
        {
          id: 'st_1',
          ownerUid: SHOP_ID,
          shopId: SHOP_ID,
          shopCode: 'CM01',
          authUid: 'staff_auth_1',
          name: 'Cashier',
          phone: '03000000000',
          username: 'cashier',
          usernameLower: 'cashier',
          loginVersion: 1,
          isActive: true,
          permissions: {
            canAddSales: true,
            canViewSales: false,
            canViewStock: true,
            canManagePurchases: false,
            canViewExpenses: false,
          },
        } as unknown as StaffMember,
      ];

      const existingStaffCatalog: StaffCatalogItem[] = [
        {
          id: p1.id,
          ownerUid: SHOP_ID,
          productId: p1.id,
          name: p1.name,
          categoryName: p1.categoryName,
          brandName: p1.brandName,
          salePrice: p1.salePrice,
          wholesalePrice: p1.wholesalePrice,
          currentStock: 18, // Changed!
          unit: 'Piece',
          baseUnit: 'Piece',
          packagingUnits: [],
          originType: '',
          bottleSize: '',
          storageLocation: '',
          isReturnable: false,
          returnableUnitName: '',
          depositPerReturnable: 0,
          isActive: true,
          allowedStaffUids: ['staff_auth_1'],
        },
        {
          id: p2.id,
          ownerUid: SHOP_ID,
          productId: p2.id,
          name: p2.name,
          categoryName: p2.categoryName,
          brandName: p2.brandName,
          salePrice: p2.salePrice,
          wholesalePrice: p2.wholesalePrice,
          currentStock: 30, // Unchanged!
          unit: 'Piece',
          baseUnit: 'Piece',
          packagingUnits: [],
          originType: '',
          bottleSize: '',
          storageLocation: '',
          isReturnable: false,
          returnableUnitName: '',
          depositPerReturnable: 0,
          isActive: true,
          allowedStaffUids: ['staff_auth_1'],
        },
      ];

      store.resetCounts();
      clearPerfMetrics();
      await syncStaffCatalogDocuments(SHOP_ID, [p1, p2], staff, existingStaffCatalog, {
        onlyProductIds: new Set([p1.id]),
      });

      expect(store.counts.batchCommits).toBe(1);
      expect(store.counts.batchOps).toBe(1);
      expect(store.docs.has(`shops/${SHOP_ID}/staffCatalog/${p1.id}`)).toBe(true);
      expect(store.docs.has(`shops/${SHOP_ID}/staffCatalog/${p2.id}`)).toBe(false);

      // Re-run when completely in sync -> 0 batch commits / 0 writes
      const syncedStaffCatalog: StaffCatalogItem[] = [
        { ...existingStaffCatalog[0], currentStock: 20 },
        existingStaffCatalog[1],
      ];
      store.resetCounts();
      await syncStaffCatalogDocuments(SHOP_ID, [p1, p2], staff, syncedStaffCatalog);
      expect(store.counts.batchCommits).toBe(0);
      expect(store.counts.batchOps).toBe(0);
    });

    it('syncStaffCatalogDocuments treats newly created products with isActive === undefined as active (isActive: true) and keeps isActive === false inactive', async () => {
      const pUndefined = makeProduct(10, { currentStock: 15 });
      delete (pUndefined as { isActive?: boolean }).isActive;
      const pInactive = makeProduct(11, { currentStock: 8, isActive: false });
      const staff: StaffMember[] = [
        {
          id: 'st_1',
          ownerUid: SHOP_ID,
          shopId: SHOP_ID,
          shopCode: 'CM01',
          authUid: 'staff_auth_1',
          name: 'Cashier',
          phone: '03000000000',
          username: 'cashier',
          usernameLower: 'cashier',
          loginVersion: 1,
          isActive: true,
          permissions: {
            canAddSales: true,
            canViewOwnSales: true,
            canViewStock: true,
          },
        } as StaffMember,
      ];

      store.resetCounts();
      await syncStaffCatalogDocuments(SHOP_ID, [pUndefined, pInactive], staff, []);

      expect(store.counts.batchCommits).toBe(1);
      expect(store.counts.batchOps).toBe(2);

      const syncedActive = store.docs.get(
        `shops/${SHOP_ID}/staffCatalog/${pUndefined.id}`
      ) as unknown as StaffCatalogItem;
      const syncedInactive = store.docs.get(
        `shops/${SHOP_ID}/staffCatalog/${pInactive.id}`
      ) as unknown as StaffCatalogItem;

      expect(syncedActive.isActive).toBe(true);
      expect(syncedInactive.isActive).toBe(false);

      // Subsequent sync when catalog already reflects true / false must emit 0 writes
      store.resetCounts();
      await syncStaffCatalogDocuments(
        SHOP_ID,
        [pUndefined, pInactive],
        staff,
        [syncedActive, syncedInactive]
      );
      expect(store.counts.batchCommits).toBe(0);
      expect(store.counts.batchOps).toBe(0);
    });

    it('syncStorefrontCatalogDocuments scopes writes to changed productIds and accounts for pending website reservations', async () => {
      const p1 = makeProduct(1, { currentStock: 20 });
      const p2 = makeProduct(2, { currentStock: 30 });
      const pendingOrders: WebsiteOrder[] = [
        {
          id: 'wo_1',
          ownerUid: SHOP_ID,
          shopId: SHOP_ID,
          orderNumber: 'WO-1',
          customerName: 'Ali',
          customerPhone: '03001112233',
          customerAddress: 'Lahore',
          customerNotes: '',
          paymentMethod: 'Cash on Delivery',
          status: 'Pending Confirmation',
          itemCount: 1,
          totalQuantity: 4,
          subtotal: 600,
          deliveryFee: 0,
          totalAmount: 600,
          items: [
            {
              id: 'woi_1',
              ownerUid: SHOP_ID,
              shopId: SHOP_ID,
              orderId: 'wo_1',
              productId: p1.id,
              productName: p1.name,
              unitName: 'Piece',
              conversionFactor: 1,
              quantity: 4,
              baseQuantity: 4,
              unitPrice: p1.salePrice,
              lineTotal: 600,
            },
          ],
        },
      ];

      const existingStorefront: StorefrontCatalogItem[] = [
        {
          id: p1.id,
          ownerUid: SHOP_ID,
          productId: p1.id,
          name: p1.name,
          category: p1.categoryName,
          brand: p1.brandName,
          salePrice: p1.salePrice,
          currentStock: 19, // Should become 20 - 4 = 16
          unit: 'Piece',
          baseUnit: 'Piece',
          packagingUnits: [],
          image: '',
          isActive: true,
        },
        {
          id: p2.id,
          ownerUid: SHOP_ID,
          productId: p2.id,
          name: p2.name,
          category: p2.categoryName,
          brand: p2.brandName,
          salePrice: p2.salePrice,
          currentStock: 30,
          unit: 'Piece',
          baseUnit: 'Piece',
          packagingUnits: [],
          image: '',
          isActive: true,
        },
      ];

      store.resetCounts();
      await syncStorefrontCatalogDocuments(
        SHOP_ID,
        [p1, p2],
        pendingOrders,
        existingStorefront,
        { onlyProductIds: new Set([p1.id]) }
      );

      expect(store.counts.batchCommits).toBe(1);
      expect(store.counts.batchOps).toBe(1);
      const writtenP1 = store.docs.get(
        `shops/${SHOP_ID}/storefrontCatalog/${p1.id}`
      ) as unknown as StorefrontCatalogItem;
      expect(writtenP1.currentStock).toBe(16);

      // Re-run when matching -> 0 commits
      store.resetCounts();
      await syncStorefrontCatalogDocuments(
        SHOP_ID,
        [p1, p2],
        pendingOrders,
        [{ ...existingStorefront[0], currentStock: 16 }, existingStorefront[1]]
      );
      expect(store.counts.batchCommits).toBe(0);
    });
  });

  describe('P4c: Incremental co-occurrence tracking', () => {
    it('synchronously marks newly enqueued sales as handled incrementally so ShopDataContext skips redundant full rebuilds', () => {
      const fetchMock = vi.fn(async () => new Response('{}', { status: 200 }));
      vi.stubGlobal('fetch', fetchMock);
      try {
        expect(isSaleHandledIncrementally(SHOP_ID, 'sale_inc_1')).toBe(false);
        enqueueSaleCooccurrenceUpdate(
          SHOP_ID,
          'sale_inc_1',
          ['prod_1', 'prod_2'],
          async () => null,
          { isOwner: true }
        );
        expect(isSaleHandledIncrementally(SHOP_ID, 'sale_inc_1')).toBe(true);
      } finally {
        vi.unstubAllGlobals();
      }
    });
  });
});
