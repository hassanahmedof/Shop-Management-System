import {
  deleteField,
  doc,
  getDoc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  BatchAllocation,
  InventoryBatch,
  PaymentMethod,
  Product,
  Sale,
  SaleItem,
} from '../types/shop';
import {
  getKarachiDateIso,
  normalizeCustomerWhatsapp,
  roundMoney,
  roundMoneyUp,
} from '../utils/formatters';
import {
  allocateFifoFromBatches,
  getEffectiveBaseUnit,
  roundStockQty,
} from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import { formatOwnerAdminLabel, OWNER_PRIMARY_ID } from '../utils/sellerAttribution';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import { notifyDiscordTransaction } from './discordNotificationService';
import { fetchCandidateActiveBatchIdsWithStats } from './inventoryBatchService';
import {
  fetchSaleItemsAndReferencedBatches,
  type MergedSaleLine,
  normalizeAndMergeSaleLines,
  type SaleLineDraft,
  stageCancelSaleLedgerWrites,
  type StageSaleLedgerParams,
  stageValidatedSaleLedgerWrites,
} from './saleLedgerService';
import {
  clip,
  generateTxnNumber,
  runTxWithLegacyProductActiveHeal,
  shopCol,
  shopDoc,
} from './shopBase';
import {
  enqueueCooccurrenceMutationReconcile,
  enqueueSaleCooccurrenceUpdate,
} from './upsellCooccurrenceService';

export type { MergedSaleLine, SaleLineDraft, StageSaleLedgerParams };

class FifoPrefixFallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'FifoPrefixFallbackError';
  }
}

export async function createSale(
  uid: string,
  input: {
    saleDate: string;
    paymentMethod: PaymentMethod;
    customerWhatsapp?: string;
    notes: string;
    items: SaleLineDraft[];
  },
  options?: {
    allowStockOverride?: boolean;
    activeBatchIds?: string[];
    expectedStockByProduct?: Record<string, number>;
    hasMoreActiveBatchesByProduct?: Record<string, boolean>;
    recordedBy?: {
      staffId?: string;
      staffName?: string;
    };
  }
): Promise<string> {
  if (!input.items.length) {
    throw new Error('Add at least one product to record a sale.');
  }

  const stopCreateTotal = startPerfTimer();
  const allowStockOverride = Boolean(options?.allowStockOverride);

  // Resolve exact authenticated Owner / Admin identity when a sale is saved
  const stopSellerLookup = startPerfTimer();
  let sellerLookupReads = 0;
  const currentUser = auth.currentUser;
  let sellerId = clip(options?.recordedBy?.staffId || '', 128);
  let sellerName = clip(options?.recordedBy?.staffName || '', 120);

  if (!sellerId || !sellerName) {
    if (currentUser && currentUser.uid !== uid) {
      let resolvedName = '';
      let resolvedMemberId = '';
      try {
        sellerLookupReads += 1;
        const mapSnap = await getDoc(doc(db, 'adminAuthMap', currentUser.uid));
        const adminMemberId = mapSnap.exists() ? String(mapSnap.data()?.adminMemberId || '') : '';
        if (adminMemberId) {
          resolvedMemberId = adminMemberId;
          sellerLookupReads += 1;
          const memberSnap = await getDoc(shopDoc(uid, 'adminMembers', adminMemberId));
          if (memberSnap.exists()) {
            const mData = memberSnap.data() as { name?: string; username?: string };
            resolvedName = (mData.name || mData.username || '').trim();
          }
        }
      } catch {
        // Ignore lookup error and fall back to Auth profile
      }
      const fallbackAdminName =
        resolvedName ||
        currentUser.displayName?.trim() ||
        currentUser.email?.split('@')[0]?.trim() ||
        'Admin';
      sellerId = resolvedMemberId ? `admin:${resolvedMemberId}` : `admin_uid:${currentUser.uid}`;
      sellerName = clip(formatOwnerAdminLabel(fallbackAdminName), 120);
    } else {
      let ownerDisplayName = currentUser?.displayName?.trim() || '';
      if (!ownerDisplayName) {
        try {
          sellerLookupReads += 1;
          const settingsSnap = await getDoc(shopDoc(uid, 'settings', 'general'));
          if (settingsSnap.exists()) {
            const sData = settingsSnap.data() as { ownerName?: string };
            const configured = (sData.ownerName || '').trim();
            if (configured && configured.toLowerCase() !== 'shop owner') {
              ownerDisplayName = configured;
            }
          }
        } catch {
          // Ignore settings fallback lookup failure
        }
      }
      if (!ownerDisplayName) {
        ownerDisplayName = currentUser?.email?.split('@')[0]?.trim() || 'Primary Owner';
      }
      sellerId = OWNER_PRIMARY_ID;
      sellerName = clip(formatOwnerAdminLabel(ownerDisplayName), 120);
    }
  }
  recordPerfMetric(
    'firebase_tx',
    'create_sale_seller_lookup',
    stopSellerLookup(),
    { skipped: sellerLookupReads === 0 },
    { queries: 0, docsRead: sellerLookupReads }
  );

  const { merged, involvedProductIds } = normalizeAndMergeSaleLines(input.items);
  const involvedPids = Array.from(involvedProductIds);
  const minimumTxWrites = 2 * merged.size + involvedPids.length + 2;
  if (minimumTxWrites > 500) {
    throw new Error(
      `This sale has ${merged.size} distinct line items requiring at least ${minimumTxWrites} database writes, which exceeds Firestore's 500-write atomic transaction limit. Please split it into bills of up to ~120 items.`
    );
  }

  const requestedBaseByProduct = new Map<string, number>();
  for (const line of merged.values()) {
    requestedBaseByProduct.set(
      line.productId,
      roundStockQty((requestedBaseByProduct.get(line.productId) || 0) + line.baseQuantity)
    );
  }

  const canUseFastPath = Boolean(
    options?.expectedStockByProduct &&
      involvedPids.every((pid) => typeof options.expectedStockByProduct?.[pid] === 'number')
  );

  let totalQueries = 0;
  let totalDocsRead = sellerLookupReads;
  let totalTxDocsRead = 0;
  let totalTxReadsMs = 0;
  let txAttempts = 0;
  let fallbackTriggered = false;
  let candidateBatchIds: string[];

  if (canUseFastPath) {
    candidateBatchIds = Array.from(new Set(options?.activeBatchIds || []));
    recordPerfMetric(
      'firebase_tx',
      'create_sale_pre_batch_query',
      0,
      { fastPathSkipped: true, hintBatches: candidateBatchIds.length },
      { queries: 0, docsRead: 0 }
    );
  } else {
    const stopPreQuery = startPerfTimer();
    const preResult = await fetchCandidateActiveBatchIdsWithStats(
      uid,
      involvedPids,
      options?.activeBatchIds
    );
    candidateBatchIds = preResult.batchIds;
    totalQueries += preResult.queries;
    totalDocsRead += preResult.docsRead;
    recordPerfMetric(
      'firebase_tx',
      'create_sale_pre_batch_query',
      stopPreQuery(),
      { fastPathSkipped: false, items: merged.size, products: involvedPids.length },
      { queries: preResult.queries, docsRead: preResult.docsRead }
    );
  }

  const saleRef = doc(shopCol(uid, 'sales'));
  const saleNumber = generateTxnNumber('SL');
  const stopTx = startPerfTimer();

  try {
    let discordPayload: Parameters<typeof notifyDiscordTransaction>[1] | null = null;
    let txDocsWritten = 0;

    let missingActiveProductIds: string[] = [];

    const executeSaleTx = async (batchIdsToLock: string[], verifyFastPathSafety: boolean) => {
      await runTransaction(db, async (tx) => {
        missingActiveProductIds = [];
        txAttempts += 1;
        const stopTxReads = startPerfTimer();
        // Phase 1: ALL reads before ANY writes (parallelized via Promise.all)
        const [prodSnaps, batchSnaps] = await Promise.all([
          Promise.all(involvedPids.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
          Promise.all(batchIdsToLock.map((batchId) => tx.get(shopDoc(uid, 'inventoryBatches', batchId)))),
        ]);
        const txReadsElapsedMs = stopTxReads();
        totalTxReadsMs += txReadsElapsedMs;
        const attemptReadsCount = involvedPids.length + batchIdsToLock.length;
        totalTxDocsRead += attemptReadsCount;
        totalDocsRead += attemptReadsCount;
        recordPerfMetric(
          'firebase_tx',
          'create_sale_tx_reads',
          txReadsElapsedMs,
          {
            attempt: txAttempts,
            verifyFastPathSafety,
            products: involvedPids.length,
            batchesLocked: batchIdsToLock.length,
          },
          { docsRead: attemptReadsCount, txAttempts }
        );

        const productMap = new Map<string, Product>();
        for (let i = 0; i < involvedPids.length; i += 1) {
          const pid = involvedPids[i];
          const pSnap = prodSnaps[i];
          if (!pSnap.exists()) {
            throw new Error('Selected product no longer exists.');
          }
          const rawProd = pSnap.data() as Omit<Product, 'id'>;
          if (rawProd.isActive === undefined) {
            missingActiveProductIds.push(pid);
          }
          productMap.set(pid, { id: pSnap.id, ...rawProd });
        }

        const batchesByProduct = new Map<string, InventoryBatch[]>();
        for (const bSnap of batchSnaps) {
          if (!bSnap.exists()) continue;
          const bData = { id: bSnap.id, ...(bSnap.data() as Omit<InventoryBatch, 'id'>) };
          if (bData.status === 'active' && roundStockQty(bData.remainingBaseQty) > 0) {
            const arr = batchesByProduct.get(bData.productId) || [];
            arr.push(bData);
            batchesByProduct.set(bData.productId, arr);
          }
        }

        // Zero-staleness in-transaction guard when pre-tx batch query was skipped
        if (verifyFastPathSafety && options?.expectedStockByProduct) {
          for (const [pid, reqBase] of requestedBaseByProduct.entries()) {
            const txProd = productMap.get(pid)!;
            const expectedStock = roundStockQty(options.expectedStockByProduct[pid]);
            if (roundStockQty(txProd.currentStock) !== expectedStock) {
              throw new FifoPrefixFallbackError(
                `Stock changed concurrently for ${pid} (expected ${expectedStock}, live ${txProd.currentStock})`
              );
            }

            const txBatches = batchesByProduct.get(pid) || [];
            let txBatchAvail = 0;
            for (const b of txBatches) {
              txBatchAvail = roundStockQty(txBatchAvail + roundStockQty(b.remainingBaseQty));
            }
            const clientHadMore = Boolean(options.hasMoreActiveBatchesByProduct?.[pid]);
            const unknownMore =
              options.hasMoreActiveBatchesByProduct === undefined &&
              roundStockQty(txProd.currentStock) > txBatchAvail;
            if (txBatchAvail < reqBase && (clientHadMore || unknownMore)) {
              throw new FifoPrefixFallbackError(
                `Prefix batches insufficient concurrently for ${pid} (avail ${txBatchAvail}, needed ${reqBase})`
              );
            }
          }
        }

        // Phase 2: Validate stock, calculate FIFO costs, stage ledger writes
        const staged = stageValidatedSaleLedgerWrites({
          tx,
          uid,
          saleRef,
          saleNumber,
          saleDate: input.saleDate,
          paymentMethod: input.paymentMethod,
          customerWhatsapp: input.customerWhatsapp,
          notes: input.notes,
          sellerId,
          sellerName,
          recordedByRole: 'owner',
          allowStockOverride,
          merged,
          productMap,
          batchesByProduct,
        });
        discordPayload = staged.discordPayload;
        txDocsWritten = staged.docsWritten;
      });
    };

    let preFallbackQueryMs = 0;
    try {
      await runTxWithLegacyProductActiveHeal(
        uid,
        () => missingActiveProductIds,
        () => executeSaleTx(candidateBatchIds, canUseFastPath)
      );
    } catch (txErr) {
      if (txErr instanceof FifoPrefixFallbackError) {
        fallbackTriggered = true;
        const stopFallbackQuery = startPerfTimer();
        const fullResult = await fetchCandidateActiveBatchIdsWithStats(
          uid,
          involvedPids,
          options?.activeBatchIds
        );
        preFallbackQueryMs = stopFallbackQuery();
        candidateBatchIds = fullResult.batchIds;
        totalQueries += fullResult.queries;
        totalDocsRead += fullResult.docsRead;
        recordPerfMetric(
          'firebase_tx',
          'create_sale_pre_batch_query',
          preFallbackQueryMs,
          { fallbackTriggered: true, items: merged.size, products: involvedPids.length },
          { queries: fullResult.queries, docsRead: fullResult.docsRead }
        );
        await runTxWithLegacyProductActiveHeal(
          uid,
          () => missingActiveProductIds,
          () => executeSaleTx(candidateBatchIds, false)
        );
      } else {
        throw txErr;
      }
    }

    const totalTxMs = stopTx();
    const txCommitMs = Math.max(0, totalTxMs - totalTxReadsMs - preFallbackQueryMs);

    if (discordPayload) {
      void notifyDiscordTransaction(uid, discordPayload);
    }

    recordPerfMetric(
      'firebase_tx',
      'create_sale_tx_commit',
      txCommitMs,
      { items: merged.size, batches: candidateBatchIds.length, fallbackTriggered },
      { docsWritten: txDocsWritten, txAttempts }
    );
    recordPerfMetric(
      'firebase_tx',
      'create_sale_total',
      stopCreateTotal(),
      {
        items: merged.size,
        products: involvedPids.length,
        batches: candidateBatchIds.length,
        fastPathUsed: canUseFastPath && !fallbackTriggered,
        fallbackTriggered,
      },
      {
        queries: totalQueries,
        docsRead: totalDocsRead,
        docsWritten: txDocsWritten,
        txAttempts,
      }
    );
    recordPerfMetric(
      'firebase_tx',
      'create_sale',
      totalTxMs,
      {
        items: merged.size,
        batches: candidateBatchIds.length,
        fastPathUsed: canUseFastPath && !fallbackTriggered,
        fallbackTriggered,
      },
      {
        queries: totalQueries,
        docsRead: totalTxDocsRead,
        docsWritten: txDocsWritten,
        txAttempts,
      }
    );

    enqueueSheetsBackgroundTask({
      dedupeId: saleRef.id,
      shopId: uid,
      entityType: 'sale',
      entityId: saleRef.id,
      action: 'CREATE_SALE',
      summary: `Sale ${saleNumber}`,
      targetSheets: [
        'Sales',
        'Sales Details',
        'Products',
        'Inventory',
        'Stock Movements',
        'Daily Summary',
        'Monthly Summary',
        'Staff Performance',
      ],
      affectedDates: [input.saleDate],
    });

    enqueueSaleCooccurrenceUpdate(
      uid,
      saleRef.id,
      Array.from(involvedProductIds),
      () => (auth.currentUser ? auth.currentUser.getIdToken() : Promise.resolve(null)),
      { isOwner: true }
    );

    scheduleCatalogProjectionSync(uid, involvedPids);

    return saleRef.id;
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('Insufficient stock') ||
        err.message.includes('Selected product') ||
        err.message.includes('is inactive and cannot be sold') ||
        err.message.includes('500-write atomic transaction limit'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/sales/${saleRef.id}`);
  }
}

export async function editSale(
  uid: string,
  sale: Sale,
  existingItems: SaleItem[],
  updated: {
    saleDate: string;
    paymentMethod: PaymentMethod;
    customerWhatsapp?: string;
    notes: string;
    items: SaleLineDraft[];
  },
  options?: {
    allowStockOverride?: boolean;
  }
): Promise<void> {
  if (sale.status === 'cancelled') {
    throw new Error('Cancelled sales cannot be edited.');
  }
  if (!updated.items.length) {
    throw new Error('A sale must contain at least one product.');
  }

  const allowStockOverride = Boolean(options?.allowStockOverride);

  interface MergedEditLine {
    key: string;
    productId: string;
    unitName: string;
    conversionFactor: number;
    unitQuantity: number;
    baseQuantity: number;
    salePricePerUnit: number;
  }
  const newMap = new Map<string, MergedEditLine>();
  const newProductIds = new Set<string>();

  for (const row of updated.items) {
    const unitQty = roundStockQty(Number(row.quantity) || 0);
    const conv = roundStockQty(Number(row.conversionFactor) || 1);
    if (unitQty <= 0) throw new Error('Quantity must be greater than zero.');
    if (conv <= 0) throw new Error('Unit conversion factor must be greater than zero.');
    if (row.salePricePerUnit < 0) throw new Error('Selling price cannot be negative.');
    const cleanUnit = clip(row.unitName || '', 40);
    const key = `${row.productId}::${cleanUnit.toLowerCase() || '__base__'}`;
    newProductIds.add(row.productId);

    const cur = newMap.get(key);
    if (cur) {
      cur.unitQuantity = roundStockQty(cur.unitQuantity + unitQty);
      cur.baseQuantity = roundStockQty(cur.unitQuantity * cur.conversionFactor);
      cur.salePricePerUnit = roundMoneyUp(row.salePricePerUnit);
    } else {
      newMap.set(key, {
        key,
        productId: row.productId,
        unitName: cleanUnit,
        conversionFactor: conv,
        unitQuantity: unitQty,
        baseQuantity: roundStockQty(unitQty * conv),
        salePricePerUnit: roundMoneyUp(row.salePricePerUnit),
      });
    }
  }

  let effectiveExistingItems = existingItems;
  if (sale.itemCount > 0 && effectiveExistingItems.length < sale.itemCount) {
    const fetched = await fetchSaleItemsAndReferencedBatches(uid, sale.id);
    effectiveExistingItems = fetched.items;
  }

  // Group old items safely (supporting legacy single-row-per-product and new multi-unit keys)
  const oldItemsById = new Map<string, SaleItem>();
  const oldKeyMap = new Map<string, SaleItem>();
  const oldProductIds = new Set<string>();
  const referencedBatchIds = new Set<string>();

  for (const item of effectiveExistingItems) {
    oldItemsById.set(item.id, item);
    oldProductIds.add(item.productId);
    const uKey = `${item.productId}::${(item.unitName || '').trim().toLowerCase() || '__base__'}`;
    if (!oldKeyMap.has(uKey)) {
      oldKeyMap.set(uKey, item);
    }
    if (Array.isArray(item.batchAllocations)) {
      for (const alloc of item.batchAllocations) {
        if (alloc?.batchId) referencedBatchIds.add(alloc.batchId);
      }
    }
  }

  const allProductIds = Array.from(new Set([...oldProductIds, ...newProductIds]));

  // Pre-query active batches for involved products (chunked by 30) + any referenced batch IDs (may be exhausted)
  const batchIdSet = new Set<string>(referencedBatchIds);
  try {
    const pidChunks: string[][] = [];
    for (let i = 0; i < allProductIds.length; i += 30) {
      pidChunks.push(allProductIds.slice(i, i + 30));
    }
    const batchSnaps = await Promise.all(
      pidChunks.map((chunk) =>
        getDocs(
          query(
            shopCol(uid, 'inventoryBatches'),
            where('ownerUid', '==', uid),
            where('productId', 'in', chunk),
            where('status', '==', 'active')
          )
        )
      )
    );
    for (const snap of batchSnaps) {
      for (const d of snap.docs) {
        batchIdSet.add(d.id);
      }
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/inventoryBatches`);
  }
  const candidateBatchIds = Array.from(batchIdSet);

  try {
    let missingActiveProductIds: string[] = [];
    let deletedSaleItemIds: string[] = [];
    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          deletedSaleItemIds = [];
          const saleRef = shopDoc(uid, 'sales', sale.id);
          const ssRef = shopDoc(uid, 'staffSales', sale.id);
          const [saleSnap, ssSnap, prodSnaps, batchSnaps] = await Promise.all([
            tx.get(saleRef),
            tx.get(ssRef),
            Promise.all(allProductIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(candidateBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);
          if (!saleSnap.exists() || saleSnap.data()?.status === 'cancelled') {
            throw new Error('Sale no longer active.');
          }

          const productMap = new Map<string, Product>();
          for (let i = 0; i < allProductIds.length; i += 1) {
            const pSnap = prodSnaps[i];
            if (pSnap.exists()) {
              const rawProd = pSnap.data() as Omit<Product, 'id'>;
              if (rawProd.isActive === undefined) {
                missingActiveProductIds.push(allProductIds[i]);
              }
              productMap.set(allProductIds[i], { id: pSnap.id, ...rawProd });
            }
          }

      const batchMap = new Map<string, InventoryBatch>();
      const batchesByProduct = new Map<string, InventoryBatch[]>();
      for (const bSnap of batchSnaps) {
        if (!bSnap.exists()) continue;
        const bData = { id: bSnap.id, ...(bSnap.data() as Omit<InventoryBatch, 'id'>) };
        if (bData.status === 'cancelled') continue;
        batchMap.set(bData.id, bData);
        const arr = batchesByProduct.get(bData.productId) || [];
        arr.push(bData);
        batchesByProduct.set(bData.productId, arr);
      }

      // Compute total old vs new base quantities per product
      const oldBaseByProduct = new Map<string, number>();
      for (const item of effectiveExistingItems) {
        if (item.status === 'cancelled') continue;
        const baseQ = roundStockQty(item.baseQuantity ?? item.quantity * (item.conversionFactor || 1));
        oldBaseByProduct.set(item.productId, roundStockQty((oldBaseByProduct.get(item.productId) || 0) + baseQ));
      }

      const newBaseByProduct = new Map<string, number>();
      for (const line of newMap.values()) {
        newBaseByProduct.set(
          line.productId,
          roundStockQty((newBaseByProduct.get(line.productId) || 0) + line.baseQuantity)
        );
      }

      // Track original batch remaining qty to detect changes
      const originalBatchRemaining = new Map<string, { remainingBaseQty: number; status: InventoryBatch['status'] }>();
      for (const [bId, b] of batchMap.entries()) {
        originalBatchRemaining.set(bId, {
          remainingBaseQty: b.remainingBaseQty,
          status: b.status,
        });
      }

      // Restore batch allocations from active existing items in memory
      for (const item of effectiveExistingItems) {
        if (item.status === 'cancelled' || !Array.isArray(item.batchAllocations)) continue;
        for (const alloc of item.batchAllocations) {
          const b = batchMap.get(alloc.batchId);
          if (!b) continue;
          const nextRem = roundStockQty(Math.min(b.initialBaseQty, b.remainingBaseQty + alloc.consumedBaseQty));
          b.remainingBaseQty = nextRem;
          b.status = nextRem > 0 ? 'active' : 'exhausted';
        }
      }

      // Validate and apply stock delta per product
      for (const pid of allProductIds) {
        const oldBase = oldBaseByProduct.get(pid) ?? 0;
        const newBase = newBaseByProduct.get(pid) ?? 0;
        const stockDelta = roundStockQty(oldBase - newBase);
        if (stockDelta < 0) {
          const prod = productMap.get(pid);
          if (prod && prod.isActive === false) {
            throw new Error(
              `Selected product "${prod.name}" is inactive and cannot be added to this sale.`
            );
          }
        }
        if (stockDelta !== 0) {
          const prod = productMap.get(pid);
          if (!prod) {
            if (stockDelta < 0) {
              throw new Error('Product not found to deduct additional stock.');
            }
            continue;
          }
          const rawNextStock = roundStockQty(prod.currentStock + stockDelta);
          if (!allowStockOverride && rawNextStock < 0) {
            throw new Error(
              `Insufficient stock for "${prod.name}". Available: ${prod.currentStock}, Extra needed: ${Math.abs(stockDelta)}.`
            );
          }
          const nextStock = Math.max(0, rawNextStock);
          tx.update(shopDoc(uid, 'products', pid), {
            currentStock: nextStock,
            updatedAt: serverTimestamp(),
          });

          const movRef = doc(shopCol(uid, 'stockMovements'));
          tx.set(movRef, {
            ownerUid: uid,
            productId: pid,
            productName: clip(prod.name, 180),
            movementDate: updated.saleDate,
            movementType: 'sale_edit',
            quantityChange: roundStockQty(nextStock - prod.currentStock),
            previousStock: prod.currentStock,
            newStock: nextStock,
            referenceId: sale.id,
            notes: clip(`Edited sale ${sale.saleNumber}`, 500),
            createdAt: serverTimestamp(),
          });
        }
      }

      // Match reusable existing saleItem docs cleanly
      const reusedItemIds = new Set<string>();
      const matchedOldItemForKey = new Map<string, SaleItem>();

      for (const [key, line] of newMap.entries()) {
        const direct = oldKeyMap.get(key);
        if (direct && !reusedItemIds.has(direct.id)) {
          matchedOldItemForKey.set(key, direct);
          reusedItemIds.add(direct.id);
        } else {
          // Fallback for legacy item missing unitName
          const fallback = effectiveExistingItems.find(
            (i) => i.productId === line.productId && !reusedItemIds.has(i.id)
          );
          if (fallback) {
            matchedOldItemForKey.set(key, fallback);
            reusedItemIds.add(fallback.id);
          }
        }
      }

      // Delete any old items not reused
      for (const oldItem of oldItemsById.values()) {
        if (!reusedItemIds.has(oldItem.id)) {
          deletedSaleItemIds.push(oldItem.id);
          tx.delete(shopDoc(uid, 'saleItems', oldItem.id));
        }
      }

      let totalAmount = 0;
      let totalCost = 0;
      let totalQuantity = 0;

      for (const [key, line] of newMap.entries()) {
        const oldItem = matchedOldItemForKey.get(key);
        const prod = productMap.get(line.productId);
        const baseUnit = getEffectiveBaseUnit(prod);
        const unitLabel = line.unitName || oldItem?.unitName || baseUnit;
        const fallbackBaseCost = oldItem
          ? roundMoney(oldItem.purchasePriceAtSale)
          : roundMoney(prod?.purchasePrice ?? 0);

        let weightedBaseUnitCost = fallbackBaseCost;
        let lineCost = 0;
        let nextAllocations: BatchAllocation[] = [];

        const prodBatches = (batchesByProduct.get(line.productId) || []).filter(
          (b) => (b.purchaseDate || '') <= updated.saleDate || (oldItem?.batchAllocations || []).some((a) => a.batchId === b.id)
        );

        const oldHadBatches = Boolean(oldItem?.batchAllocations && oldItem.batchAllocations.length > 0);
        if (prodBatches.length > 0 && (oldHadBatches || !oldItem)) {
          const fifo = allocateFifoFromBatches(prodBatches, line.baseQuantity, fallbackBaseCost);
          weightedBaseUnitCost = fifo.weightedBaseUnitCost;
          lineCost = fifo.totalCost;
          nextAllocations = fifo.allocations.slice(0, 50);
        } else {
          // Legacy unbatched sale item: preserve historical purchasePriceAtSale per base unit
          weightedBaseUnitCost = fallbackBaseCost;
          lineCost = roundMoney(line.baseQuantity * weightedBaseUnitCost);
        }

        const lineTotal = roundMoneyUp(line.unitQuantity * line.salePricePerUnit);
        const lineProfit = roundMoney(lineTotal - lineCost);

        totalAmount = roundMoneyUp(totalAmount + lineTotal);
        totalCost = roundMoney(totalCost + lineCost);
        totalQuantity = roundStockQty(totalQuantity + line.baseQuantity);

        if (oldItem) {
          tx.update(shopDoc(uid, 'saleItems', oldItem.id), {
            saleDate: updated.saleDate,
            quantity: line.unitQuantity,
            unitName: clip(unitLabel, 40),
            unitQuantity: line.unitQuantity,
            conversionFactor: line.conversionFactor,
            baseQuantity: line.baseQuantity,
            salePricePerUnit: line.salePricePerUnit,
            purchasePriceAtSale: weightedBaseUnitCost,
            lineTotal,
            lineCost,
            lineProfit,
            batchAllocations: nextAllocations,
            updatedAt: serverTimestamp(),
          });
        } else if (prod) {
          const itemRef = doc(shopCol(uid, 'saleItems'));
          tx.set(itemRef, {
            ownerUid: uid,
            saleId: sale.id,
            saleDate: updated.saleDate,
            productId: line.productId,
            productName: clip(prod.name, 180),
            categoryId: clip(prod.categoryId, 128),
            categoryName: clip(prod.categoryName, 100),
            brandId: clip(prod.brandId, 128),
            brandName: clip(prod.brandName, 100),
            quantity: line.unitQuantity,
            unitName: clip(unitLabel, 40),
            unitQuantity: line.unitQuantity,
            conversionFactor: line.conversionFactor,
            baseQuantity: line.baseQuantity,
            salePricePerUnit: line.salePricePerUnit,
            purchasePriceAtSale: weightedBaseUnitCost,
            lineTotal,
            lineCost,
            lineProfit,
            batchAllocations: nextAllocations,
            ...(sale.staffId ? { staffId: sale.staffId } : {}),
            ...(sale.staffName ? { staffName: sale.staffName } : {}),
            status: 'completed',
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
      }

      // Persist all modified inventory batches
      for (const [bId, b] of batchMap.entries()) {
        const orig = originalBatchRemaining.get(bId);
        if (!orig) continue;
        if (orig.remainingBaseQty !== b.remainingBaseQty || orig.status !== b.status) {
          tx.update(shopDoc(uid, 'inventoryBatches', bId), {
            remainingBaseQty: b.remainingBaseQty,
            status: b.status,
            updatedAt: serverTimestamp(),
          });
        }
      }

      const totalProfit = roundMoney(totalAmount - totalCost);
      const cleanWhatsapp = normalizeCustomerWhatsapp(updated.customerWhatsapp);
      const existingSaleWhatsapp = saleSnap.data()?.customerWhatsapp;
      const whatsappPatch = cleanWhatsapp
        ? { customerWhatsapp: clip(cleanWhatsapp, 32) }
        : existingSaleWhatsapp !== undefined
        ? { customerWhatsapp: deleteField() }
        : {};

      tx.update(saleRef, {
        saleDate: updated.saleDate,
        paymentMethod: updated.paymentMethod,
        totalAmount,
        totalCost,
        totalProfit,
        totalQuantity,
        itemCount: newMap.size,
        ...whatsappPatch,
        notes: clip(updated.notes, 500),
        updatedAt: serverTimestamp(),
      });

      if (ssSnap.exists()) {
        const staffLines = Array.from(newMap.values()).map((line) => {
          const oldItem = matchedOldItemForKey.get(line.key);
          const prod = productMap.get(line.productId);
          const baseUnit = getEffectiveBaseUnit(prod);
          const productName = prod?.name || oldItem?.productName || 'Product';
          return {
            productId: line.productId,
            productName: clip(productName, 180),
            quantity: line.unitQuantity,
            unitName: clip(line.unitName || oldItem?.unitName || baseUnit, 40),
            unitQuantity: line.unitQuantity,
            conversionFactor: line.conversionFactor,
            baseQuantity: line.baseQuantity,
            salePricePerUnit: line.salePricePerUnit,
            lineTotal: roundMoneyUp(line.unitQuantity * line.salePricePerUnit),
          };
        });
        const existingSsWhatsapp = ssSnap.data()?.customerWhatsapp;
        const ssWhatsappPatch = cleanWhatsapp
          ? { customerWhatsapp: clip(cleanWhatsapp, 32) }
          : existingSsWhatsapp !== undefined
          ? { customerWhatsapp: deleteField() }
          : {};
        tx.update(ssRef, {
          saleDate: updated.saleDate,
          paymentMethod: updated.paymentMethod,
          totalAmount,
          totalQuantity,
          itemCount: staffLines.length,
          items: staffLines,
          ...ssWhatsappPatch,
          notes: clip(updated.notes, 500),
          updatedAt: serverTimestamp(),
        });
      }

          const logRef = doc(shopCol(uid, 'auditLogs'));
          tx.set(logRef, {
            ownerUid: uid,
            action: 'EDIT_SALE',
            entityType: 'sale',
            entityId: sale.id,
            summary: clip(`Edited sale ${sale.saleNumber}: New Total PKR ${totalAmount} · Profit PKR ${totalProfit}`, 400),
            createdAt: serverTimestamp(),
          });
        })
    );

    enqueueSheetsBackgroundTask({
      dedupeId: `${sale.id}:edit:${Date.now()}`,
      shopId: uid,
      entityType: 'sale',
      entityId: sale.id,
      action: 'EDIT_SALE',
      summary: `Edited sale ${sale.saleNumber}`,
      targetSheets: [
        'Sales',
        'Sales Details',
        'Products',
        'Inventory',
        'Stock Movements',
        'Daily Summary',
        'Monthly Summary',
        'Staff Performance',
      ],
      affectedDates: Array.from(new Set([sale.saleDate, updated.saleDate])),
      ...(deletedSaleItemIds.length > 0
        ? { deletedIds: { 'Sales Details': deletedSaleItemIds } }
        : {}),
    });

    enqueueCooccurrenceMutationReconcile(uid, sale.id);

    scheduleCatalogProjectionSync(uid, allProductIds);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('Insufficient stock') ||
        err.message.includes('Cancelled') ||
        err.message.includes('Selected product'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/sales/${sale.id}`);
  }
}

export async function cancelSale(uid: string, sale: Sale, reason = 'Cancelled by owner'): Promise<void> {
  if (sale.status === 'cancelled') return;

  const { items, uniqueProdIds, referencedBatchIds } = await fetchSaleItemsAndReferencedBatches(
    uid,
    sale.id
  );
  const todayIso = getKarachiDateIso();

  try {
    let missingActiveProductIds: string[] = [];
    await runTxWithLegacyProductActiveHeal(
      uid,
      () => missingActiveProductIds,
      () =>
        runTransaction(db, async (tx) => {
          missingActiveProductIds = [];
          const saleRef = shopDoc(uid, 'sales', sale.id);
          const ssRef = shopDoc(uid, 'staffSales', sale.id);

          const [saleSnap, ssSnap, prodDocs, batchDocs] = await Promise.all([
            tx.get(saleRef),
            tx.get(ssRef),
            Promise.all(uniqueProdIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(referencedBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);
          if (!saleSnap.exists() || saleSnap.data()?.status === 'cancelled') {
            throw new Error('Sale is already cancelled.');
          }

          const prodSnaps = new Map<string, Product>();
          for (let i = 0; i < uniqueProdIds.length; i += 1) {
            const pSnap = prodDocs[i];
            if (pSnap.exists()) {
              const rawProd = pSnap.data() as Omit<Product, 'id'>;
              if (rawProd.isActive === undefined) {
                missingActiveProductIds.push(uniqueProdIds[i]);
              }
              prodSnaps.set(uniqueProdIds[i], { id: pSnap.id, ...rawProd });
            }
          }

          const batchSnaps = new Map<string, InventoryBatch>();
          for (const bSnap of batchDocs) {
            if (bSnap.exists()) {
              batchSnaps.set(bSnap.id, { id: bSnap.id, ...(bSnap.data() as Omit<InventoryBatch, 'id'>) });
            }
          }

          stageCancelSaleLedgerWrites({
            tx,
            uid,
            saleId: sale.id,
            saleNumber: sale.saleNumber,
            saleTotalAmount: sale.totalAmount,
            existingNotes: sale.notes,
            reason,
            todayIso,
            items,
            saleRef,
            ssRef,
            ssExists: ssSnap.exists(),
            prodSnaps,
            batchSnaps,
          });
        })
    );

    enqueueSheetsBackgroundTask({
      dedupeId: `${sale.id}:cancel`,
      shopId: uid,
      entityType: 'sale',
      entityId: sale.id,
      action: 'CANCEL_SALE',
      summary: `Cancelled sale ${sale.saleNumber}`,
      targetSheets: [
        'Sales',
        'Sales Details',
        'Products',
        'Inventory',
        'Stock Movements',
        'Daily Summary',
        'Monthly Summary',
        'Staff Performance',
      ],
      affectedDates: Array.from(new Set([sale.saleDate, todayIso])),
    });

    enqueueCooccurrenceMutationReconcile(uid, sale.id);

    scheduleCatalogProjectionSync(uid, uniqueProdIds);
  } catch (err) {
    if (err instanceof Error && err.message.includes('already cancelled')) throw err;
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/sales/${sale.id}`);
  }
}
