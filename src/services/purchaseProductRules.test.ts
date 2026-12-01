// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '../types/shop';

const state = vi.hoisted(() => ({
  docs: new Map<string, Record<string, unknown>>(),
  autoIdSeq: 1,
  allowedDiffSetsOverride: null as string[][] | null,
}));

function parseProductUpdateDiffSetsFromRules(rulesText: string): string[][] {
  const match = /match \/products\/\{productId\}\s*\{[\s\S]*?allow update:[\s\S]*?&&\s*\(([\s\S]*?)\);\s*\n\s*allow delete:/m.exec(
    rulesText
  );
  if (!match) {
    throw new Error('Could not locate products/{productId} allow update diff block in firestore.rules');
  }
  const block = match[1];
  const sets: string[][] = [];
  const regex = /incoming\(\)\.diff\(existing\(\)\)\.affectedKeys\(\)\.hasOnly\(\[([\s\S]*?)\]\)/g;
  let m: RegExpExecArray | null;
  while ((m = regex.exec(block)) !== null) {
    const keys = m[1]
      .split(',')
      .map((s) => s.trim().replace(/^['"]|['"]$/g, ''))
      .filter(Boolean);
    sets.push(keys);
  }
  return sets;
}

const FIRESTORE_RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const ACTUAL_RULES_TEXT = fs.readFileSync(FIRESTORE_RULES_PATH, 'utf8');
const ACTUAL_PRODUCT_UPDATE_DIFF_SETS = parseProductUpdateDiffSetsFromRules(ACTUAL_RULES_TEXT);

const PRE_FIX_PRODUCT_UPDATE_DIFF_SETS: string[][] = ACTUAL_PRODUCT_UPDATE_DIFF_SETS.filter(
  (keys) => !(keys.includes('salePrice') && keys.includes('currentStock'))
);

function assertMatchesFirestoreProductUpdateRule(
  existingDoc: Record<string, unknown>,
  incomingDoc: Record<string, unknown>,
  allowedDiffSets: string[][]
): void {
  const allKeys = new Set([...Object.keys(existingDoc), ...Object.keys(incomingDoc)]);
  const affectedKeys: string[] = [];
  for (const k of allKeys) {
    if (JSON.stringify(existingDoc[k]) !== JSON.stringify(incomingDoc[k])) {
      affectedKeys.push(k);
    }
  }

  // Simulate isValidProduct(incoming(), shopId) core checks
  const validTypes =
    typeof incomingDoc.ownerUid === 'string' &&
    typeof incomingDoc.name === 'string' &&
    incomingDoc.name.length >= 1 &&
    incomingDoc.name.length <= 180 &&
    typeof incomingDoc.purchasePrice === 'number' &&
    incomingDoc.purchasePrice >= 0 &&
    typeof incomingDoc.salePrice === 'number' &&
    incomingDoc.salePrice >= 0 &&
    typeof incomingDoc.wholesalePrice === 'number' &&
    incomingDoc.wholesalePrice >= 0 &&
    typeof incomingDoc.currentStock === 'number' &&
    incomingDoc.currentStock >= 0 &&
    typeof incomingDoc.profitMarginPct === 'number' &&
    incomingDoc.profitMarginPct >= -1000 &&
    incomingDoc.profitMarginPct <= 100 &&
    (incomingDoc.packagingUnits === undefined ||
      (Array.isArray(incomingDoc.packagingUnits) && incomingDoc.packagingUnits.length <= 25));

  const diffAllowed = allowedDiffSets.some((allowed) =>
    affectedKeys.every((k) => allowed.includes(k))
  );

  if (!validTypes || !diffAllowed) {
    const err = new Error('Missing or insufficient permissions.') as Error & { code?: string };
    err.code = 'permission-denied';
    throw err;
  }
}

function isDateStr(v: unknown): boolean {
  return typeof v === 'string' && v.length === 10 && /^\d{4}-\d{2}-\d{2}$/.test(v);
}

function isOptDateStr(v: unknown): boolean {
  return typeof v === 'string' && (v === '' || isDateStr(v));
}

function assertMatchesFirestoreCollectionRule(
  docPath: string,
  op: 'create' | 'update',
  existingDoc: Record<string, unknown> | undefined,
  incomingDoc: Record<string, unknown>,
  allowedProductDiffSets: string[][]
): void {
  const deny = (reason: string): never => {
    const err = new Error(`Missing or insufficient permissions. (${reason})`) as Error & {
      code?: string;
    };
    err.code = 'permission-denied';
    throw err;
  };

  if (/^shops\/[^/]+\/products\/[^/]+$/.test(docPath) && op === 'update') {
    assertMatchesFirestoreProductUpdateRule(existingDoc || {}, incomingDoc, allowedProductDiffSets);
    return;
  }

  if (/^shops\/[^/]+\/purchases\/[^/]+$/.test(docPath) && op === 'create') {
    const keys = Object.keys(incomingDoc);
    const req = [
      'ownerUid',
      'purchaseNumber',
      'purchaseDate',
      'supplierId',
      'supplierName',
      'totalAmount',
      'amountPaid',
      'balanceDue',
      'paymentMethod',
      'totalQuantity',
      'itemCount',
      'notes',
      'status',
      'createdAt',
      'updatedAt',
    ];
    if (!req.every((k) => keys.includes(k)) || !keys.every((k) => req.includes(k))) {
      deny('purchases keys mismatch');
    }
    if (!isDateStr(incomingDoc.purchaseDate)) deny('purchaseDate invalid');
    if (
      typeof incomingDoc.supplierName !== 'string' ||
      incomingDoc.supplierName.length < 1 ||
      incomingDoc.supplierName.length > 150
    ) {
      deny('supplierName invalid');
    }
    if (
      typeof incomingDoc.amountPaid !== 'number' ||
      !Number.isFinite(incomingDoc.amountPaid) ||
      incomingDoc.amountPaid < 0 ||
      typeof incomingDoc.balanceDue !== 'number' ||
      !Number.isFinite(incomingDoc.balanceDue) ||
      incomingDoc.balanceDue < 0
    ) {
      deny('amountPaid/balanceDue invalid');
    }
    return;
  }

  if (/^shops\/[^/]+\/purchaseItems\/[^/]+$/.test(docPath) && op === 'create') {
    if (
      !isDateStr(incomingDoc.purchaseDate) ||
      !isOptDateStr(incomingDoc.expiryDate) ||
      typeof incomingDoc.baseQuantity !== 'number' ||
      incomingDoc.baseQuantity <= 0 ||
      typeof incomingDoc.quantity !== 'number' ||
      incomingDoc.quantity <= 0
    ) {
      deny('purchaseItem invalid');
    }
    return;
  }

  if (/^shops\/[^/]+\/inventoryBatches\/[^/]+$/.test(docPath) && op === 'create') {
    if (
      !isDateStr(incomingDoc.purchaseDate) ||
      !isOptDateStr(incomingDoc.expiryDate) ||
      typeof incomingDoc.initialBaseQty !== 'number' ||
      incomingDoc.initialBaseQty <= 0 ||
      typeof incomingDoc.remainingBaseQty !== 'number' ||
      incomingDoc.remainingBaseQty < 0 ||
      incomingDoc.remainingBaseQty > incomingDoc.initialBaseQty
    ) {
      deny('inventoryBatch invalid');
    }
    return;
  }

  if (/^shops\/[^/]+\/stockMovements\/[^/]+$/.test(docPath) && op === 'create') {
    if (
      !isDateStr(incomingDoc.movementDate) ||
      typeof incomingDoc.baseQuantity !== 'number' ||
      incomingDoc.baseQuantity <= 0
    ) {
      deny('stockMovement invalid');
    }
    return;
  }

  if (/^shops\/[^/]+\/suppliers\/[^/]+$/.test(docPath) && op === 'update') {
    const allowedKeys = ['totalPurchased', 'totalPaid', 'outstandingBalance', 'updatedAt'];
    const cur = existingDoc || {};
    const allKeys = new Set([...Object.keys(cur), ...Object.keys(incomingDoc)]);
    for (const k of allKeys) {
      if (JSON.stringify(cur[k]) !== JSON.stringify(incomingDoc[k]) && !allowedKeys.includes(k)) {
        deny(`supplier disallowed diff key: ${k}`);
      }
    }
    if (
      typeof incomingDoc.notes !== 'string' ||
      typeof incomingDoc.phone !== 'string' ||
      typeof incomingDoc.address !== 'string'
    ) {
      deny('supplier missing required fields');
    }
    return;
  }

  if (/^shops\/[^/]+\/auditLogs\/[^/]+$/.test(docPath) && op === 'create') {
    if (typeof incomingDoc.summary !== 'string' || incomingDoc.summary.length < 1 || incomingDoc.summary.length > 400) {
      deny('auditLog summary invalid');
    }
  }
}

vi.mock('../lib/firebase', () => ({
  auth: { currentUser: { uid: 'owner_rules_1', getIdToken: async () => 'tok' } },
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
    const docPath = segments.join('/');
    const parts = docPath.split('/');
    return { __type: 'doc', id: parts[parts.length - 1], path: docPath };
  };

  const makeSnap = (docPath: string, data: Record<string, unknown> | undefined) => ({
    id: docPath.split('/').pop() || '',
    exists: () => Boolean(data),
    data: () => (data ? structuredClone(data) : undefined),
  });

  return {
    collection,
    doc,
    where: () => ({ __type: 'where' }),
    limit: () => ({ __type: 'limit' }),
    query: (c: { path: string }) => ({ __type: 'query', path: c.path }),
    getDoc: async (ref: { path: string }) => makeSnap(ref.path, state.docs.get(ref.path)),
    getDocs: async () => ({ empty: true, docs: [] }),
    runTransaction: async (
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
          const next = structuredClone(data);
          assertMatchesFirestoreCollectionRule(
            ref.path,
            'create',
            staged.get(ref.path),
            next,
            state.allowedDiffSetsOverride ?? ACTUAL_PRODUCT_UPDATE_DIFF_SETS
          );
          staged.set(ref.path, next);
        },
        update: (ref: { path: string }, patch: Record<string, unknown>) => {
          const cur = staged.get(ref.path) || {};
          const next = { ...cur, ...structuredClone(patch) };
          assertMatchesFirestoreCollectionRule(
            ref.path,
            'update',
            cur,
            next,
            state.allowedDiffSetsOverride ?? ACTUAL_PRODUCT_UPDATE_DIFF_SETS
          );
          staged.set(ref.path, next);
        },
        delete: (ref: { path: string }) => {
          staged.delete(ref.path);
        },
      };
      const res = await updateFn(tx);
      state.docs = staged;
      return res;
    },
    writeBatch: () => {
      const ops: Array<() => void> = [];
      return {
        set: (ref: { path: string }, data: Record<string, unknown>) => {
          ops.push(() => state.docs.set(ref.path, structuredClone(data)));
        },
        update: (ref: { path: string }, patch: Record<string, unknown>) => {
          ops.push(() => {
            const cur = state.docs.get(ref.path) || {};
            const next = { ...cur, ...structuredClone(patch) };
            assertMatchesFirestoreCollectionRule(
              ref.path,
              'update',
              cur,
              next,
              state.allowedDiffSetsOverride ?? ACTUAL_PRODUCT_UPDATE_DIFF_SETS
            );
            state.docs.set(ref.path, next);
          });
        },
        delete: vi.fn(),
        commit: async () => {
          for (const op of ops) op();
        },
      };
    },
    deleteDoc: vi.fn(),
    setDoc: vi.fn(),
    updateDoc: vi.fn(),
    deleteField: () => ({ __deleteField: true }),
    serverTimestamp: () => `SERVER_TS_${state.autoIdSeq++}`,
  };
});

import { createPurchase } from './shopService';

const UID = 'owner_rules_1';

function seedSupplierAndProducts() {
  state.docs.set(`shops/${UID}/suppliers/sup_1`, {
    id: 'sup_1',
    ownerUid: UID,
    name: 'Metro Distributors',
    phone: '0300-1234567',
    address: 'Lahore',
    totalPurchased: 0,
    totalPaid: 0,
    outstandingBalance: 0,
    notes: '',
    createdAt: 'CREATED_TS',
    updatedAt: 'INITIAL_TS',
  });

  state.docs.set(`shops/${UID}/products/prod_simple`, {
    id: 'prod_simple',
    ownerUid: UID,
    name: 'Nofea Maxi Thick 9 Pads',
    categoryId: 'cat_hygiene',
    categoryName: 'Feminine Hygiene',
    brandId: 'brand_nofea',
    brandName: 'Nofea',
    purchasePrice: 200,
    salePrice: 260,
    wholesalePrice: 240,
    currentStock: 10,
    minStockLevel: 5,
    maxStockLevel: 50,
    unit: 'Pack',
    baseUnit: 'Pack',
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    expiryDate: '',
    profitMarginPct: 23.08,
    isActive: true,
    createdAt: 'CREATED_TS',
    updatedAt: 'INITIAL_TS',
  });

  state.docs.set(`shops/${UID}/products/prod_packaged`, {
    id: 'prod_packaged',
    ownerUid: UID,
    name: 'Vitamin D3 Drops',
    categoryId: 'cat_health',
    categoryName: 'Health',
    brandId: 'brand_1',
    brandName: 'HealthCo',
    purchasePrice: 100,
    salePrice: 150,
    wholesalePrice: 140,
    currentStock: 12,
    minStockLevel: 4,
    maxStockLevel: 60,
    unit: 'Bottle',
    baseUnit: 'Bottle',
    packagingUnits: [
      {
        unitName: 'Bottle',
        conversionQty: 1,
        allowPurchase: true,
        allowSale: true,
        purchasePrice: 100,
        salePrice: 150,
        wholesalePrice: 140,
      },
      {
        unitName: 'Box',
        conversionQty: 6,
        containsQty: 6,
        parentUnitName: 'Bottle',
        allowPurchase: true,
        allowSale: true,
        purchasePrice: 600,
        salePrice: 900,
        wholesalePrice: 840,
      },
    ],
    supplierId: 'sup_1',
    supplierName: 'Metro Distributors',
    expiryDate: '',
    profitMarginPct: 33.33,
    isActive: true,
    createdAt: 'CREATED_TS',
    updatedAt: 'INITIAL_TS',
  });
}

describe('firestore.rules products allow update regression for purchase sell-price edits', () => {
  beforeEach(() => {
    state.docs.clear();
    state.autoIdSeq = 1;
    state.allowedDiffSetsOverride = null;
    seedSupplierAndProducts();
  });

  it('includes the exact purchase-with-sell-price-change diff set in firestore.rules', () => {
    expect(PRE_FIX_PRODUCT_UPDATE_DIFF_SETS.length).toBe(4);
    expect(ACTUAL_PRODUCT_UPDATE_DIFF_SETS.length).toBe(5);
    expect(ACTUAL_PRODUCT_UPDATE_DIFF_SETS).toContainEqual([
      'currentStock',
      'purchasePrice',
      'profitMarginPct',
      'salePrice',
      'packagingUnits',
      'isActive',
      'updatedAt',
    ]);
  });

  it('reproduces "Missing or insufficient permissions." under pre-fix rules and succeeds against updated firestore.rules', async () => {
    // 1. Reproduce original failure using pre-fix diff-key sets
    state.allowedDiffSetsOverride = PRE_FIX_PRODUCT_UPDATE_DIFF_SETS;
    await expect(
      createPurchase(UID, {
        purchaseDate: '2026-12-01',
        supplierId: 'sup_1',
        paymentMethod: 'Cash',
        amountPaid: 1100,
        notes: '',
        items: [
          {
            productId: 'prod_simple',
            unitName: 'Pack',
            conversionFactor: 1,
            quantity: 5,
            purchasePricePerUnit: 220,
            salePricePerUnit: 300,
          },
        ],
      })
    ).rejects.toThrow(/Missing or insufficient permissions/i);

    // Confirm nothing committed on failure
    expect((state.docs.get(`shops/${UID}/products/prod_simple`) as unknown as Product).salePrice).toBe(
      260
    );

    // 2. Switch to ACTUAL updated firestore.rules -> purchase WITH sell price change succeeds
    state.allowedDiffSetsOverride = null;
    const poWithSellChange = await createPurchase(UID, {
      purchaseDate: '2026-12-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1100,
      notes: '',
      items: [
        {
          productId: 'prod_simple',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 5,
          purchasePricePerUnit: 220,
          salePricePerUnit: 300,
        },
      ],
    });
    expect(poWithSellChange).toBeTruthy();

    const updatedSimple = state.docs.get(`shops/${UID}/products/prod_simple`) as unknown as Product;
    expect(updatedSimple.currentStock).toBe(15);
    expect(updatedSimple.salePrice).toBe(300);

    // 3. Purchase WITHOUT sell price change continues to work cleanly
    const poWithoutSellChange = await createPurchase(UID, {
      purchaseDate: '2026-12-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1000,
      notes: '',
      items: [
        {
          productId: 'prod_simple',
          unitName: 'Pack',
          conversionFactor: 1,
          quantity: 5,
          purchasePricePerUnit: 200,
        },
      ],
    });
    expect(poWithoutSellChange).toBeTruthy();
    expect((state.docs.get(`shops/${UID}/products/prod_simple`) as unknown as Product).currentStock).toBe(
      20
    );

    // 4. Purchase updating packagingUnits sell prices also succeeds against firestore.rules
    const poWithPackagingSellChange = await createPurchase(UID, {
      purchaseDate: '2026-12-01',
      supplierId: 'sup_1',
      paymentMethod: 'Cash',
      amountPaid: 1400,
      notes: '',
      items: [
        {
          productId: 'prod_packaged',
          unitName: 'Box',
          conversionFactor: 6,
          quantity: 2,
          purchasePricePerUnit: 700,
          salePricePerUnit: 1080, // 180 per Bottle
        },
      ],
    });
    expect(poWithPackagingSellChange).toBeTruthy();

    const updatedPackaged = state.docs.get(
      `shops/${UID}/products/prod_packaged`
    ) as unknown as Product;
    expect(updatedPackaged.currentStock).toBe(24);
    expect(updatedPackaged.salePrice).toBe(180);
    expect(updatedPackaged.packagingUnits?.find((u) => u.unitName === 'Box')?.salePrice).toBe(1080);
  });

  it('continues blocking unauthorized field changes or negative prices alongside stock updates', () => {
    const existing = state.docs.get(`shops/${UID}/products/prod_simple`)!;

    // Mixing currentStock with unpermitted profile field like name must still be denied
    expect(() =>
      assertMatchesFirestoreProductUpdateRule(
        existing,
        {
          ...existing,
          currentStock: 15,
          salePrice: 300,
          name: 'Tampered Name',
          updatedAt: 'NEXT_TS',
        },
        ACTUAL_PRODUCT_UPDATE_DIFF_SETS
      )
    ).toThrow(/Missing or insufficient permissions/i);

    // Negative salePrice still blocked by isValidProduct
    expect(() =>
      assertMatchesFirestoreProductUpdateRule(
        existing,
        {
          ...existing,
          currentStock: 15,
          salePrice: -5,
          updatedAt: 'NEXT_TS',
        },
        ACTUAL_PRODUCT_UPDATE_DIFF_SETS
      )
    ).toThrow(/Missing or insufficient permissions/i);
  });
});
