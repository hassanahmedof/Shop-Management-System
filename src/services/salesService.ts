import {
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  orderBy,
  query,
  type QueryConstraint,
  type QueryDocumentSnapshot,
  type QuerySnapshot,
  runTransaction,
  serverTimestamp,
  startAfter,
  where,
} from 'firebase/firestore';
import { auth, db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  BatchAllocation,
  Customer,
  CustomerPayment,
  InventoryBatch,
  PaymentMethod,
  Product,
  Sale,
  SaleItem,
  SalePaymentStatus,
  SaleType,
} from '../types/shop';
import {
  buildSaleDateTime,
  formatDateDDMMYYYY,
  getKarachiDateIso,
  normalizeCustomerWhatsapp,
  roundMoney,
  roundMoneyUp,
  validateOptionalCustomerWhatsapp,
  validateRequiredCustomerPhone,
} from '../utils/formatters';
import {
  allocateFifoFromBatches,
  assertSaleLineValidForSaleType,
  getEffectiveBaseUnit,
  getEffectiveSaleType,
  roundStockQty,
} from '../utils/packaging';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import { formatOwnerAdminLabel, OWNER_PRIMARY_ID } from '../utils/sellerAttribution';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import { resolveOrCreateCustomerForSale } from './customerService';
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

function toDeterministicSaleId(clientRequestId?: string): string | null {
  const cleaned = (clientRequestId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) return null;
  return `sale_${cleaned}`.slice(0, 96);
}

function extractComparableSalePaymentState(sale: Pick<Sale, 'totalAmount' | 'amountPaid' | 'balanceDue' | 'paymentStatus'>) {
  const billed = roundMoneyUp(Math.max(0, sale.totalAmount || 0));
  const paid =
    sale.amountPaid !== undefined
      ? roundMoneyUp(Math.min(billed, Math.max(0, sale.amountPaid)))
      : billed;
  const due =
    sale.balanceDue !== undefined
      ? roundMoneyUp(Math.max(0, sale.balanceDue))
      : roundMoneyUp(Math.max(0, billed - paid));
  const status: SalePaymentStatus =
    sale.paymentStatus || (due === 0 ? 'paid' : paid > 0 ? 'partial' : 'unpaid');
  return { billed, paid, due, status };
}

async function hasCollectedPaymentsForSale(
  uid: string,
  customerId: string | undefined,
  saleId: string,
  saleHint?: Pick<Sale, 'totalAmount' | 'amountPaid' | 'balanceDue' | 'paymentStatus'>
): Promise<boolean> {
  const cleanCustId = (customerId || '').trim();
  if (!cleanCustId) return false;
  try {
    // Fast 1-read short-circuit: if sale is still completely unpaid live (amountPaid === 0),
    // no customer payment allocation can have been recorded against it.
    if (
      saleHint &&
      saleHint.amountPaid !== undefined &&
      roundMoneyUp(Math.max(0, saleHint.amountPaid)) <= 0
    ) {
      const liveSnap = await getDoc(shopDoc(uid, 'sales', saleId));
      if (!liveSnap.exists()) return false;
      const liveState = extractComparableSalePaymentState(liveSnap.data() as Sale);
      if (liveState.paid <= 0) {
        return false;
      }
    }

    // Targeted direct saleId match (1 read max when payment targeted this invoice)
    const targetedSnap = await getDocs(
      query(
        shopCol(uid, 'customerPayments'),
        where('ownerUid', '==', uid),
        where('saleId', '==', saleId),
        limit(1)
      )
    );
    if (!targetedSnap.empty) {
      return true;
    }

    // Bounded paginated scan ordered most-recent first for FIFO multi-invoice allocations
    const PAGE_SIZE = 100;
    let cursor: QueryDocumentSnapshot | null = null;
    while (true) {
      const constraints: QueryConstraint[] = [
        where('ownerUid', '==', uid),
        where('customerId', '==', cleanCustId),
        orderBy('paymentDate', 'desc'),
        ...(cursor ? [startAfter(cursor)] : []),
        limit(PAGE_SIZE),
      ];
      const snap: QuerySnapshot = await getDocs(query(shopCol(uid, 'customerPayments'), ...constraints));
      if (snap.empty) return false;
      for (const d of snap.docs) {
        const p = d.data() as CustomerPayment;
        if (
          p.saleId === saleId ||
          (Array.isArray(p.allocations) && p.allocations.some((a) => a.saleId === saleId))
        ) {
          return true;
        }
      }
      if (snap.docs.length < PAGE_SIZE) {
        return false;
      }
      cursor = snap.docs[snap.docs.length - 1];
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/customerPayments`);
  }
}

export async function createSale(
  uid: string,
  input: {
    saleDate: string;
    saleType?: SaleType;
    paymentMethod: PaymentMethod;
    customerId?: string;
    customerName?: string;
    paymentMode?: SalePaymentStatus;
    amountPaid?: number;
    customerWhatsapp?: string;
    notes: string;
    items: SaleLineDraft[];
    clientRequestId?: string;
  },
  options?: {
    allowStockOverride?: boolean;
    activeBatchIds?: string[];
    expectedStockByProduct?: Record<string, number>;
    hasMoreActiveBatchesByProduct?: Record<string, boolean>;
    existingCustomers?: Customer[];
    recordedBy?: {
      staffId?: string;
      staffName?: string;
    };
  }
): Promise<string> {
  if (!input.items.length) {
    throw new Error('Add at least one product to record a sale.');
  }
  const effectiveSaleType = getEffectiveSaleType(input.saleType);
  const initialCustomerId = (input.customerId || '').trim();
  const isCreditSale = input.paymentMode === 'unpaid' || input.paymentMode === 'partial';

  let cleanCustomerId = initialCustomerId;
  let effectiveWhatsapp = input.customerWhatsapp;
  if (!cleanCustomerId && (input.customerWhatsapp?.trim() || input.customerName?.trim())) {
    const resolved = await resolveOrCreateCustomerForSale(
      uid,
      {
        customerName: input.customerName,
        customerWhatsapp: input.customerWhatsapp,
        isCreditSale,
      },
      { existingCustomers: options?.existingCustomers }
    );
    if (resolved.customerId) {
      cleanCustomerId = resolved.customerId;
    }
    if (!effectiveWhatsapp && resolved.whatsappToSave) {
      effectiveWhatsapp = resolved.whatsappToSave;
    }
  }

  if (isCreditSale && !cleanCustomerId) {
    throw new Error('Please select a customer for unpaid credit sales.');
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

  const deterministicId = toDeterministicSaleId(input.clientRequestId);
  const saleRef = deterministicId
    ? shopDoc(uid, 'sales', deterministicId)
    : doc(shopCol(uid, 'sales'));
  const customerRef = cleanCustomerId ? shopDoc(uid, 'customers', cleanCustomerId) : undefined;
  const saleNumber = generateTxnNumber('SL');
  const stopTx = startPerfTimer();

  try {
    let discordPayload: Parameters<typeof notifyDiscordTransaction>[1] | null = null;
    let txDocsWritten = 0;
    let alreadyRecorded = false;

    let missingActiveProductIds: string[] = [];

    const executeSaleTx = async (batchIdsToLock: string[], verifyFastPathSafety: boolean) => {
      await runTransaction(db, async (tx) => {
        missingActiveProductIds = [];
        alreadyRecorded = false;
        txAttempts += 1;
        const stopTxReads = startPerfTimer();
        // Phase 1: ALL reads before ANY writes (parallelized via Promise.all)
        const [existingSaleSnap, customerSnap, prodSnaps, batchSnaps] = await Promise.all([
          deterministicId ? tx.get(saleRef) : Promise.resolve(null),
          customerRef ? tx.get(customerRef) : Promise.resolve(null),
          Promise.all(involvedPids.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
          Promise.all(batchIdsToLock.map((batchId) => tx.get(shopDoc(uid, 'inventoryBatches', batchId)))),
        ]);
        const txReadsElapsedMs = stopTxReads();
        totalTxReadsMs += txReadsElapsedMs;
        const attemptReadsCount =
          involvedPids.length +
          batchIdsToLock.length +
          (deterministicId ? 1 : 0) +
          (customerRef ? 1 : 0);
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

        if (existingSaleSnap && existingSaleSnap.exists()) {
          alreadyRecorded = true;
          return;
        }

        let customer: Customer | null = null;
        if (customerRef) {
          if (!customerSnap || !customerSnap.exists()) {
            throw new Error('Selected customer record was not found.');
          }
          customer = {
            id: customerSnap.id,
            ...(customerSnap.data() as Omit<Customer, 'id'>),
          };
        }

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
          saleType: effectiveSaleType,
          paymentMethod: input.paymentMethod,
          paymentMode: input.paymentMode,
          requestedAmountPaid: input.amountPaid,
          customer,
          customerRef,
          customerWhatsapp: effectiveWhatsapp,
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

    if (alreadyRecorded) {
      return saleRef.id;
    }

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
        ...(cleanCustomerId ? (['Customers'] as const) : []),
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
        err.message.includes('Selected customer') ||
        err.message.includes('Please select a customer') ||
        err.message.includes('Wholesale') ||
        err.message.includes('wholesale') ||
        err.message.includes('Credit limit') ||
        err.message.includes('Amount paid') ||
        err.message.includes('is not enabled for sale') ||
        err.message.includes('is inactive') ||
        err.message.includes('WhatsApp') ||
        err.message.includes('phone') ||
        err.message.includes('Phone') ||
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
    saleType?: SaleType;
    paymentMethod: PaymentMethod;
    customerId?: string;
    paymentMode?: SalePaymentStatus;
    amountPaid?: number;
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
  if (roundMoneyUp(sale.returnedAmount || 0) > 0) {
    throw new Error(
      'Cannot edit this sale because sales returns have already been recorded against it.'
    );
  }
  if (!updated.items.length) {
    throw new Error('A sale must contain at least one product.');
  }

  if (await hasCollectedPaymentsForSale(uid, sale.customerId, sale.id, sale)) {
    throw new Error(
      'Cannot edit this sale because customer receivable payments have already been collected against it.'
    );
  }
  const expectedPaymentState = extractComparableSalePaymentState(sale);

  const nextSaleType = getEffectiveSaleType(updated.saleType ?? sale.saleType);
  const oldCustomerId = (sale.customerId || '').trim();
  const targetCustomerId =
    updated.customerId !== undefined ? updated.customerId.trim() : oldCustomerId;
  if (
    (updated.paymentMode === 'unpaid' || updated.paymentMode === 'partial') &&
    !targetCustomerId
  ) {
    throw new Error('Please select a customer for unpaid credit sales.');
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

  const customerReadIds = Array.from(new Set([oldCustomerId, targetCustomerId].filter(Boolean)));
  let stagedWrites: Array<{ op: 'set' | 'update' | 'delete'; path: string; fields: string[] }> = [];
  const recordWrite = (
    op: 'set' | 'update' | 'delete',
    path: string,
    payload?: Record<string, unknown>
  ) => {
    stagedWrites.push({
      op,
      path,
      fields: payload ? Object.keys(payload) : [],
    });
  };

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
          stagedWrites = [];
          const saleRef = shopDoc(uid, 'sales', sale.id);
          const ssRef = shopDoc(uid, 'staffSales', sale.id);
          const [saleSnap, ssSnap, custSnaps, prodSnaps, batchSnaps] = await Promise.all([
            tx.get(saleRef),
            tx.get(ssRef),
            Promise.all(customerReadIds.map((cid) => tx.get(shopDoc(uid, 'customers', cid)))),
            Promise.all(allProductIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(candidateBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);
          if (!saleSnap.exists() || saleSnap.data()?.status === 'cancelled') {
            throw new Error('Sale no longer active.');
          }

          const liveSale = { id: saleSnap.id, ...(saleSnap.data() as Omit<Sale, 'id'>) };
          if (roundMoneyUp(liveSale.returnedAmount || 0) > 0) {
            throw new Error(
              'Cannot edit this sale because sales returns have already been recorded against it.'
            );
          }
          const liveOldCustomerId = (liveSale.customerId || '').trim();
          const livePaymentState = extractComparableSalePaymentState(liveSale);
          if (
            liveOldCustomerId !== oldCustomerId ||
            livePaymentState.billed !== expectedPaymentState.billed ||
            livePaymentState.paid !== expectedPaymentState.paid ||
            livePaymentState.due !== expectedPaymentState.due ||
            livePaymentState.status !== expectedPaymentState.status
          ) {
            throw new Error(
              'Sale payment or customer state changed concurrently. Please refresh and try again.'
            );
          }

          const customerMap = new Map<string, Customer>();
          for (let i = 0; i < customerReadIds.length; i += 1) {
            const cid = customerReadIds[i];
            const cSnap = custSnaps[i];
            if (cSnap.exists()) {
              customerMap.set(cid, { id: cSnap.id, ...(cSnap.data() as Omit<Customer, 'id'>) });
            } else if (cid === targetCustomerId) {
              throw new Error('Selected customer record was not found.');
            }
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

          for (const line of newMap.values()) {
            const prod = productMap.get(line.productId);
            if (prod) {
              assertSaleLineValidForSaleType(
                prod,
                line.unitName || getEffectiveBaseUnit(prod),
                line.unitQuantity,
                nextSaleType,
                { allowCustomPrice: true, customUnitPrice: line.salePricePerUnit }
              );
            }
            if (nextSaleType === 'wholesale' && roundMoneyUp(line.salePricePerUnit) <= 0) {
              throw new Error(
                `Wholesale selling price is missing or zero for "${prod?.name || 'Product'}" (${line.unitName || getEffectiveBaseUnit(prod)}).`
              );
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
          const prodPayload = {
            currentStock: nextStock,
            updatedAt: serverTimestamp(),
          };
          recordWrite('update', `shops/${uid}/products/${pid}`, prodPayload);
          tx.update(shopDoc(uid, 'products', pid), prodPayload);

          const movRef = doc(shopCol(uid, 'stockMovements'));
          const movPayload = {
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
          };
          recordWrite('set', `shops/${uid}/stockMovements/${movRef.id}`, movPayload);
          tx.set(movRef, movPayload);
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
          recordWrite('delete', `shops/${uid}/saleItems/${oldItem.id}`);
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
          const itemUpdatePayload = {
            saleDate: updated.saleDate,
            saleType: nextSaleType,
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
          };
          recordWrite('update', `shops/${uid}/saleItems/${oldItem.id}`, itemUpdatePayload);
          tx.update(shopDoc(uid, 'saleItems', oldItem.id), itemUpdatePayload);
        } else if (prod) {
          const itemRef = doc(shopCol(uid, 'saleItems'));
          const itemCreatePayload = {
            ownerUid: uid,
            saleId: sale.id,
            saleDate: updated.saleDate,
            saleType: nextSaleType,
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
          };
          recordWrite('set', `shops/${uid}/saleItems/${itemRef.id}`, itemCreatePayload);
          tx.set(itemRef, itemCreatePayload);
        }
      }

      // Persist all modified inventory batches
      for (const [bId, b] of batchMap.entries()) {
        const orig = originalBatchRemaining.get(bId);
        if (!orig) continue;
        if (orig.remainingBaseQty !== b.remainingBaseQty || orig.status !== b.status) {
          const batchPayload = {
            remainingBaseQty: b.remainingBaseQty,
            status: b.status,
            updatedAt: serverTimestamp(),
          };
          recordWrite('update', `shops/${uid}/inventoryBatches/${bId}`, batchPayload);
          tx.update(shopDoc(uid, 'inventoryBatches', bId), batchPayload);
        }
      }

      const liveCreditApplied = roundMoneyUp(Math.max(0, liveSale.creditApplied || 0));
      if (liveCreditApplied > 0 && targetCustomerId !== liveOldCustomerId) {
        throw new Error(
          'Cannot change the customer on a sale that has customer credit applied.'
        );
      }
      if (liveCreditApplied > 0 && totalAmount < liveCreditApplied) {
        throw new Error(
          `Sale total (PKR ${totalAmount}) cannot be less than applied customer credit (PKR ${liveCreditApplied}).`
        );
      }

      const oldBilled = roundMoneyUp(Math.max(0, liveSale.totalAmount || 0));
      const oldPaid =
        liveSale.amountPaid !== undefined
          ? roundMoneyUp(
              Math.min(Math.max(0, oldBilled - liveCreditApplied), Math.max(0, liveSale.amountPaid))
            )
          : roundMoneyUp(Math.max(0, oldBilled - liveCreditApplied));
      const oldDue =
        liveSale.balanceDue !== undefined
          ? roundMoneyUp(Math.max(0, liveSale.balanceDue))
          : roundMoneyUp(Math.max(0, oldBilled - oldPaid - liveCreditApplied));

      const maxPayableAfterCredit = roundMoneyUp(Math.max(0, totalAmount - liveCreditApplied));
      let nextPaid = maxPayableAfterCredit;
      if (updated.paymentMode === 'paid') {
        nextPaid = maxPayableAfterCredit;
      } else if (updated.paymentMode === 'unpaid' || updated.paymentMode === 'partial') {
        if (updated.amountPaid !== undefined) {
          const rawPaid = Number(updated.amountPaid);
          if (!Number.isFinite(rawPaid) || rawPaid < 0) {
            throw new Error('Amount paid cannot be negative.');
          }
          const roundedPaid = roundMoneyUp(rawPaid);
          if (roundedPaid > maxPayableAfterCredit) {
            throw new Error(
              liveCreditApplied > 0
                ? `Amount paid (PKR ${roundedPaid}) cannot exceed remaining total after credit (PKR ${maxPayableAfterCredit}).`
                : `Amount paid (PKR ${roundedPaid}) cannot exceed sale total (PKR ${totalAmount}).`
            );
          }
          if (maxPayableAfterCredit > 0 && roundedPaid >= maxPayableAfterCredit) {
            throw new Error(
              liveCreditApplied > 0
                ? `Amount paid (PKR ${roundedPaid}) equals remaining total after credit (PKR ${maxPayableAfterCredit}). Select Paid status for full settlement.`
                : `Amount paid (PKR ${roundedPaid}) equals sale total (PKR ${totalAmount}). Select Paid status for full settlement.`
            );
          }
          nextPaid = roundedPaid;
        } else {
          nextPaid = 0;
        }
      } else if (updated.amountPaid !== undefined) {
        const rawPaid = Number(updated.amountPaid);
        if (!Number.isFinite(rawPaid) || rawPaid < 0) {
          throw new Error('Amount paid cannot be negative.');
        }
        const roundedPaid = roundMoneyUp(rawPaid);
        if (roundedPaid > maxPayableAfterCredit) {
          throw new Error(
            liveCreditApplied > 0
              ? `Amount paid (PKR ${roundedPaid}) cannot exceed remaining total after credit (PKR ${maxPayableAfterCredit}).`
              : `Amount paid (PKR ${roundedPaid}) cannot exceed sale total (PKR ${totalAmount}).`
          );
        }
        nextPaid = roundedPaid;
      } else if (liveSale.paymentStatus === 'unpaid') {
        nextPaid = 0;
      } else if (liveSale.paymentStatus === 'partial') {
        nextPaid = roundMoneyUp(Math.min(maxPayableAfterCredit, oldPaid));
      }

      const nextDue = roundMoneyUp(Math.max(0, totalAmount - nextPaid - liveCreditApplied));
      const nextPaymentStatus: SalePaymentStatus = nextDue === 0 ? 'paid' : 'unpaid';

      if (nextDue > 0 && !targetCustomerId) {
        throw new Error('Please select a customer for unpaid credit sales.');
      }

      const targetCustomer = targetCustomerId ? customerMap.get(targetCustomerId) || null : null;
      const oldCustomer = oldCustomerId ? customerMap.get(oldCustomerId) || null : null;
      const targetCustPhone = targetCustomer?.phoneNormalized || targetCustomer?.phone;

      if (nextDue > 0) {
        const phoneErr = validateRequiredCustomerPhone(
          updated.customerWhatsapp,
          targetCustPhone
        );
        if (phoneErr) {
          throw new Error(phoneErr);
        }
      } else {
        const optPhoneErr = validateOptionalCustomerWhatsapp(updated.customerWhatsapp);
        if (optPhoneErr) {
          throw new Error(optPhoneErr);
        }
      }

      if (targetCustomer && targetCustomerId !== oldCustomerId && targetCustomer.isActive === false) {
        throw new Error(
          `Customer "${targetCustomer.name}" is inactive and cannot be assigned to new sales.`
        );
      }

      if (oldCustomerId && oldCustomerId === targetCustomerId && targetCustomer) {
        const nextCustOut = roundMoneyUp(
          Math.max(0, (targetCustomer.outstandingBalance || 0) - oldDue) + nextDue
        );
        if (
          nextDue > 0 &&
          targetCustomer.creditLimit !== undefined &&
          targetCustomer.creditLimit > 0 &&
          nextCustOut > roundMoneyUp(targetCustomer.creditLimit)
        ) {
          throw new Error(
            `Credit limit exceeded for "${targetCustomer.name}". Current balance: PKR ${Math.max(0, (targetCustomer.outstandingBalance || 0) - oldDue)}, New balance due: PKR ${nextDue}, Credit limit: PKR ${roundMoneyUp(targetCustomer.creditLimit)}.`
          );
        }
        const sameCustPayload = {
          totalBilled: roundMoneyUp(Math.max(0, (targetCustomer.totalBilled || 0) - oldBilled) + totalAmount),
          totalPaid: roundMoneyUp(Math.max(0, (targetCustomer.totalPaid || 0) - oldPaid) + nextPaid),
          outstandingBalance: nextCustOut,
          updatedAt: serverTimestamp(),
        };
        recordWrite('update', `shops/${uid}/customers/${targetCustomer.id}`, sameCustPayload);
        tx.update(shopDoc(uid, 'customers', targetCustomer.id), sameCustPayload);
      } else {
        if (oldCustomer) {
          const oldCustPayload = {
            totalBilled: roundMoneyUp(Math.max(0, (oldCustomer.totalBilled || 0) - oldBilled)),
            totalPaid: roundMoneyUp(Math.max(0, (oldCustomer.totalPaid || 0) - oldPaid)),
            outstandingBalance: roundMoneyUp(Math.max(0, (oldCustomer.outstandingBalance || 0) - oldDue)),
            updatedAt: serverTimestamp(),
          };
          recordWrite('update', `shops/${uid}/customers/${oldCustomer.id}`, oldCustPayload);
          tx.update(shopDoc(uid, 'customers', oldCustomer.id), oldCustPayload);
        }
        if (targetCustomer) {
          const nextCustOut = roundMoneyUp((targetCustomer.outstandingBalance || 0) + nextDue);
          if (
            nextDue > 0 &&
            targetCustomer.creditLimit !== undefined &&
            targetCustomer.creditLimit > 0 &&
            nextCustOut > roundMoneyUp(targetCustomer.creditLimit)
          ) {
            throw new Error(
              `Credit limit exceeded for "${targetCustomer.name}". Current balance: PKR ${roundMoneyUp(targetCustomer.outstandingBalance || 0)}, New balance due: PKR ${nextDue}, Credit limit: PKR ${roundMoneyUp(targetCustomer.creditLimit)}.`
            );
          }
          const newCustPayload = {
            totalBilled: roundMoneyUp((targetCustomer.totalBilled || 0) + totalAmount),
            totalPaid: roundMoneyUp((targetCustomer.totalPaid || 0) + nextPaid),
            outstandingBalance: nextCustOut,
            updatedAt: serverTimestamp(),
          };
          recordWrite('update', `shops/${uid}/customers/${targetCustomer.id}`, newCustPayload);
          tx.update(shopDoc(uid, 'customers', targetCustomer.id), newCustPayload);
        }
      }

      const totalProfit = roundMoney(totalAmount - totalCost);
      const cleanWhatsapp =
        normalizeCustomerWhatsapp(updated.customerWhatsapp) ||
        normalizeCustomerWhatsapp(targetCustPhone);
      const existingSaleWhatsapp = liveSale.customerWhatsapp;
      const existingSaleWhatsappNorm = liveSale.customerWhatsappNormalized;
      const whatsappPatch = cleanWhatsapp
        ? {
            customerWhatsapp: clip(cleanWhatsapp, 32),
            customerWhatsappNormalized: clip(cleanWhatsapp, 32),
          }
        : {
            ...(existingSaleWhatsapp !== undefined ? { customerWhatsapp: deleteField() } : {}),
            ...(existingSaleWhatsappNorm !== undefined
              ? { customerWhatsappNormalized: deleteField() }
              : {}),
          };
      const customerPatch = targetCustomer
        ? { customerId: targetCustomer.id, customerName: clip(targetCustomer.name, 150) }
        : {
            ...(liveSale.customerId !== undefined ? { customerId: deleteField() } : {}),
            ...(liveSale.customerName !== undefined ? { customerName: deleteField() } : {}),
          };

      const expectedDatePrefix = formatDateDDMMYYYY(updated.saleDate);
      const saleDateChanged = updated.saleDate !== liveSale.saleDate;
      const existingSaleDateTime = liveSale.saleDateTime || sale.saleDateTime || '';
      const shouldUpdateSaleDateTime =
        saleDateChanged || !existingSaleDateTime.startsWith(expectedDatePrefix);
      const nextSaleDateTime = shouldUpdateSaleDateTime
        ? buildSaleDateTime(updated.saleDate, existingSaleDateTime || new Date())
        : undefined;

      const saleUpdatePayload = {
        saleDate: updated.saleDate,
        ...(nextSaleDateTime ? { saleDateTime: nextSaleDateTime } : {}),
        saleType: nextSaleType,
        paymentMethod: updated.paymentMethod,
        ...customerPatch,
        amountPaid: nextPaid,
        balanceDue: nextDue,
        paymentStatus: nextPaymentStatus,
        totalAmount,
        totalCost,
        totalProfit,
        totalQuantity,
        itemCount: newMap.size,
        ...whatsappPatch,
        notes: clip(updated.notes, 500),
        updatedAt: serverTimestamp(),
      };
      recordWrite('update', `shops/${uid}/sales/${sale.id}`, saleUpdatePayload);
      tx.update(saleRef, saleUpdatePayload);

      if (ssSnap.exists()) {
        const staffLines = Array.from(newMap.values()).map((line) => {
          const oldItem = matchedOldItemForKey.get(line.key);
          const prod = productMap.get(line.productId);
          const baseUnit = getEffectiveBaseUnit(prod);
          const productName = prod?.name || oldItem?.productName || 'Product';
          return {
            productId: line.productId,
            productName: clip(productName, 180),
            saleType: nextSaleType,
            quantity: line.unitQuantity,
            unitName: clip(line.unitName || oldItem?.unitName || baseUnit, 40),
            unitQuantity: line.unitQuantity,
            conversionFactor: line.conversionFactor,
            baseQuantity: line.baseQuantity,
            salePricePerUnit: line.salePricePerUnit,
            lineTotal: roundMoneyUp(line.unitQuantity * line.salePricePerUnit),
          };
        });
        const existingSsData = ssSnap.data();
        const existingSsWhatsapp = existingSsData?.customerWhatsapp;
        const ssWhatsappPatch = cleanWhatsapp
          ? { customerWhatsapp: clip(cleanWhatsapp, 32) }
          : existingSsWhatsapp !== undefined
          ? { customerWhatsapp: deleteField() }
          : {};
        const existingSsDateTime =
          typeof existingSsData?.saleDateTime === 'string' ? existingSsData.saleDateTime : '';
        const shouldUpdateSsDateTime =
          saleDateChanged ||
          (existingSsData?.saleDate && existingSsData.saleDate !== updated.saleDate) ||
          !existingSsDateTime.startsWith(expectedDatePrefix);
        const ssSaleDateTime = shouldUpdateSsDateTime
          ? buildSaleDateTime(
              updated.saleDate,
              existingSsDateTime || liveSale.saleDateTime || sale.saleDateTime || new Date()
            )
          : undefined;
        const staffSalePayload = {
          saleDate: updated.saleDate,
          ...(ssSaleDateTime ? { saleDateTime: ssSaleDateTime } : {}),
          saleType: nextSaleType,
          paymentMethod: updated.paymentMethod,
          totalAmount,
          totalQuantity,
          itemCount: staffLines.length,
          items: staffLines,
          ...ssWhatsappPatch,
          notes: clip(updated.notes, 500),
          updatedAt: serverTimestamp(),
        };
        recordWrite('update', `shops/${uid}/staffSales/${sale.id}`, staffSalePayload);
        tx.update(ssRef, staffSalePayload);
      }

          const logRef = doc(shopCol(uid, 'auditLogs'));
          const logPayload = {
            ownerUid: uid,
            action: 'EDIT_SALE',
            entityType: 'sale',
            entityId: sale.id,
            summary: clip(`Edited ${nextSaleType} sale ${sale.saleNumber}: New Total PKR ${totalAmount} · Profit PKR ${totalProfit}`, 400),
            createdAt: serverTimestamp(),
          };
          recordWrite('set', `shops/${uid}/auditLogs/${logRef.id}`, logPayload);
          tx.set(logRef, logPayload);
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
        ...(oldCustomerId || targetCustomerId ? (['Customers'] as const) : []),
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
        err.message.includes('Selected product') ||
        err.message.includes('Selected customer') ||
        err.message.includes('Please select a customer') ||
        err.message.includes('Wholesale') ||
        err.message.includes('wholesale') ||
        err.message.includes('Credit limit') ||
        err.message.includes('Amount paid') ||
        err.message.includes('is not enabled for sale') ||
        err.message.includes('is inactive') ||
        err.message.includes('WhatsApp') ||
        err.message.includes('phone') ||
        err.message.includes('Phone') ||
        err.message.includes('changed concurrently') ||
        err.message.includes('already been collected') ||
        err.message.includes('sales returns') ||
        err.message.includes('customer credit'))
    ) {
      throw err;
    }
    if (stagedWrites.length > 0) {
      const errCode =
        typeof err === 'object' && err !== null && 'code' in err
          ? String((err as { code?: unknown }).code || '')
          : '';
      console.error('[editSale] Transaction failed', {
        saleId: sale.id,
        code: errCode || 'unknown',
        error: err instanceof Error ? err.message : String(err),
        stagedWrites,
      });
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/sales/${sale.id}`);
  }
}

export async function cancelSale(uid: string, sale: Sale, reason = 'Cancelled by owner'): Promise<void> {
  if (sale.status === 'cancelled') return;
  if (roundMoneyUp(sale.returnedAmount || 0) > 0) {
    throw new Error(
      'Cannot cancel this sale because sales returns have already been recorded against it.'
    );
  }

  const cleanCustomerId = (sale.customerId || '').trim();
  if (await hasCollectedPaymentsForSale(uid, cleanCustomerId, sale.id, sale)) {
    throw new Error(
      'Cannot cancel this sale because customer receivable payments have already been collected against it.'
    );
  }
  const expectedPaymentState = extractComparableSalePaymentState(sale);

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
          const customerRef = cleanCustomerId ? shopDoc(uid, 'customers', cleanCustomerId) : undefined;

          const [saleSnap, ssSnap, customerSnap, prodDocs, batchDocs] = await Promise.all([
            tx.get(saleRef),
            tx.get(ssRef),
            customerRef ? tx.get(customerRef) : Promise.resolve(null),
            Promise.all(uniqueProdIds.map((pid) => tx.get(shopDoc(uid, 'products', pid)))),
            Promise.all(referencedBatchIds.map((bId) => tx.get(shopDoc(uid, 'inventoryBatches', bId)))),
          ]);
          if (!saleSnap.exists() || saleSnap.data()?.status === 'cancelled') {
            throw new Error('Sale is already cancelled.');
          }
          const liveSale = { id: saleSnap.id, ...(saleSnap.data() as Omit<Sale, 'id'>) };
          if (roundMoneyUp(liveSale.returnedAmount || 0) > 0) {
            throw new Error(
              'Cannot cancel this sale because sales returns have already been recorded against it.'
            );
          }
          const livePaymentState = extractComparableSalePaymentState(liveSale);
          if (
            (liveSale.customerId || '').trim() !== cleanCustomerId ||
            livePaymentState.billed !== expectedPaymentState.billed ||
            livePaymentState.paid !== expectedPaymentState.paid ||
            livePaymentState.due !== expectedPaymentState.due ||
            livePaymentState.status !== expectedPaymentState.status
          ) {
            throw new Error(
              'Sale payment or customer state changed concurrently. Please refresh and try again.'
            );
          }

          const customer =
            customerSnap && customerSnap.exists()
              ? { id: customerSnap.id, ...(customerSnap.data() as Omit<Customer, 'id'>) }
              : null;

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
            saleTotalAmount: liveSale.totalAmount,
            saleAmountPaid: liveSale.amountPaid,
            saleBalanceDue: liveSale.balanceDue,
            customerRef,
            customer,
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
        ...(cleanCustomerId ? (['Customers'] as const) : []),
      ],
      affectedDates: Array.from(new Set([sale.saleDate, todayIso])),
    });

    enqueueCooccurrenceMutationReconcile(uid, sale.id);

    scheduleCatalogProjectionSync(uid, uniqueProdIds);
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.includes('already cancelled') ||
        err.message.includes('already been collected') ||
        err.message.includes('sales returns') ||
        err.message.includes('changed concurrently'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/sales/${sale.id}`);
  }
}
