import {
  doc,
  getDocs,
  query,
  runTransaction,
  serverTimestamp,
  where,
} from 'firebase/firestore';
import { handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  Customer,
  InventoryBatch,
  PaymentMethod,
  Product,
  SaleItem,
  SalePaymentStatus,
  SaleType,
} from '../types/shop';
import {
  buildSaleDateTime,
  normalizeCustomerWhatsapp,
  roundMoney,
  roundMoneyUp,
  roundUnitPrice,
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
import { notifyDiscordTransaction } from './discordNotificationService';
import { clip, shopCol, shopDoc } from './shopBase';

export interface SaleLineDraft {
  productId: string;
  unitName?: string;
  conversionFactor?: number;
  quantity: number;
  salePricePerUnit: number;
}

export interface MergedSaleLine {
  key: string;
  productId: string;
  unitName: string;
  conversionFactor: number;
  unitQuantity: number;
  baseQuantity: number;
  salePricePerUnit: number;
}

export function normalizeAndMergeSaleLines(items: SaleLineDraft[]): {
  merged: Map<string, MergedSaleLine>;
  involvedProductIds: Set<string>;
} {
  if (!items.length) {
    throw new Error('Add at least one product to record a sale.');
  }

  const merged = new Map<string, MergedSaleLine>();
  const involvedProductIds = new Set<string>();

  for (const row of items) {
    const unitQty = roundStockQty(Number(row.quantity) || 0);
    const conv = roundStockQty(Number(row.conversionFactor) || 1);
    if (unitQty <= 0) throw new Error('Quantity must be greater than zero.');
    if (conv <= 0) throw new Error('Unit conversion factor must be greater than zero.');
    if (row.salePricePerUnit < 0) throw new Error('Selling price cannot be negative.');

    const cleanUnit = clip(row.unitName || '', 40);
    const key = `${row.productId}::${cleanUnit.toLowerCase() || '__base__'}`;
    involvedProductIds.add(row.productId);

    const existing = merged.get(key);
    if (existing) {
      existing.unitQuantity = roundStockQty(existing.unitQuantity + unitQty);
      existing.baseQuantity = roundStockQty(existing.unitQuantity * existing.conversionFactor);
      existing.salePricePerUnit = roundUnitPrice(row.salePricePerUnit);
    } else {
      merged.set(key, {
        key,
        productId: row.productId,
        unitName: cleanUnit,
        conversionFactor: conv,
        unitQuantity: unitQty,
        baseQuantity: roundStockQty(unitQty * conv),
        salePricePerUnit: roundUnitPrice(row.salePricePerUnit),
      });
    }
  }

  return { merged, involvedProductIds };
}

export interface StageSaleLedgerParams {
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0];
  uid: string;
  saleRef: ReturnType<typeof doc>;
  saleNumber: string;
  saleDate: string;
  saleType?: SaleType;
  paymentMethod: PaymentMethod;
  paymentMode?: SalePaymentStatus;
  requestedAmountPaid?: number;
  customer?: Customer | null;
  customerRef?: ReturnType<typeof doc>;
  customerWhatsapp?: string;
  notes: string;
  sellerId: string;
  sellerName: string;
  recordedByRole: 'owner' | 'website';
  allowStockOverride: boolean;
  merged: Map<string, MergedSaleLine>;
  productMap: Map<string, Product>;
  batchesByProduct: Map<string, InventoryBatch[]>;
  extraPlannedWrites?: number;
  auditAction?: string;
  auditSummary?: string;
}

export function stageValidatedSaleLedgerWrites(params: StageSaleLedgerParams): {
  totalAmount: number;
  totalCost: number;
  totalProfit: number;
  totalQuantity: number;
  amountPaid: number;
  balanceDue: number;
  paymentStatus: SalePaymentStatus;
  saleType: SaleType;
  itemCount: number;
  docsWritten: number;
  discordPayload: Parameters<typeof notifyDiscordTransaction>[1];
} {
  const {
    tx,
    uid,
    saleRef,
    saleNumber,
    saleDate,
    paymentMethod,
    paymentMode,
    requestedAmountPaid,
    customer,
    customerRef,
    customerWhatsapp,
    notes,
    sellerId,
    sellerName,
    recordedByRole,
    allowStockOverride,
    merged,
    productMap,
    batchesByProduct,
    extraPlannedWrites = 0,
    auditAction = 'CREATE_SALE',
    auditSummary,
  } = params;
  const effectiveSaleType = getEffectiveSaleType(params.saleType);

  const requestedBaseByProduct = new Map<string, number>();
  for (const line of merged.values()) {
    requestedBaseByProduct.set(
      line.productId,
      roundStockQty((requestedBaseByProduct.get(line.productId) || 0) + line.baseQuantity)
    );
  }

  for (const [pid, reqBase] of requestedBaseByProduct.entries()) {
    const product = productMap.get(pid)!;
    if (product.isActive === false) {
      throw new Error(`Selected product "${product.name}" is inactive and cannot be sold.`);
    }
    const baseUnit = getEffectiveBaseUnit(product);
    if (!allowStockOverride && product.currentStock < reqBase) {
      throw new Error(
        `Insufficient stock for "${product.name}". Available: ${product.currentStock} ${baseUnit}, Requested: ${reqBase} ${baseUnit}.`
      );
    }
  }

  const allowOwnerCustomPrice = recordedByRole === 'owner';
  for (const line of merged.values()) {
    const product = productMap.get(line.productId)!;
    const baseUnit = getEffectiveBaseUnit(product);
    assertSaleLineValidForSaleType(
      product,
      line.unitName || baseUnit,
      line.unitQuantity,
      effectiveSaleType,
      allowOwnerCustomPrice
        ? { allowCustomPrice: true, customUnitPrice: line.salePricePerUnit }
        : undefined
    );
    if (effectiveSaleType === 'wholesale' && roundUnitPrice(line.salePricePerUnit) <= 0) {
      throw new Error(
        `Wholesale selling price is missing or zero for "${product.name}" (${line.unitName || baseUnit}).`
      );
    }
  }

  let totalAmount = 0;
  let totalCost = 0;
  let totalQuantity = 0;
  const discordItems: Array<{
    productName: string;
    quantity: number;
    unitPrice: number;
    lineTotal: number;
    unit: string;
  }> = [];

  const runningStock = new Map<string, number>();
  for (const [pid, prod] of productMap.entries()) {
    runningStock.set(pid, roundStockQty(prod.currentStock));
  }

  const batchMutations = new Map<string, { remainingBaseQty: number; status: 'active' | 'exhausted' }>();

  for (const line of merged.values()) {
    const product = productMap.get(line.productId)!;
    const baseUnit = getEffectiveBaseUnit(product);
    const unitLabel = line.unitName || baseUnit;
    const productBatches = batchesByProduct.get(line.productId) || [];

    const fifo = allocateFifoFromBatches(
      productBatches,
      line.baseQuantity,
      product.purchasePrice
    );
    for (const mut of fifo.updatedBatches) {
      batchMutations.set(mut.batchId, {
        remainingBaseQty: mut.nextRemainingBaseQty,
        status: mut.nextStatus,
      });
    }

    const lineTotal = roundMoneyUp(line.unitQuantity * line.salePricePerUnit);
    const lineCost = fifo.totalCost;
    const lineProfit = roundMoney(lineTotal - lineCost);

    totalAmount = roundMoneyUp(totalAmount + lineTotal);
    totalCost = roundMoney(totalCost + lineCost);
    totalQuantity = roundStockQty(totalQuantity + line.baseQuantity);

    discordItems.push({
      productName: clip(product.name, 180),
      quantity: line.unitQuantity,
      unitPrice: line.salePricePerUnit,
      lineTotal,
      unit:
        line.conversionFactor > 1
          ? clip(`${unitLabel} (${line.conversionFactor} ${baseUnit})`, 40)
          : clip(unitLabel, 40),
    });

    const prevStock = runningStock.get(line.productId) ?? product.currentStock;
    const nextStock = roundStockQty(Math.max(0, prevStock - line.baseQuantity));
    runningStock.set(line.productId, nextStock);

    const itemRef = doc(shopCol(uid, 'saleItems'));
    tx.set(itemRef, {
      ownerUid: uid,
      saleId: saleRef.id,
      saleDate,
      saleType: effectiveSaleType,
      productId: line.productId,
      productName: clip(product.name, 180),
      categoryId: clip(product.categoryId, 128),
      categoryName: clip(product.categoryName, 100),
      brandId: clip(product.brandId, 128),
      brandName: clip(product.brandName, 100),
      quantity: line.unitQuantity,
      unitName: clip(unitLabel, 40),
      unitQuantity: line.unitQuantity,
      conversionFactor: line.conversionFactor,
      baseQuantity: line.baseQuantity,
      salePricePerUnit: line.salePricePerUnit,
      purchasePriceAtSale: fifo.weightedBaseUnitCost,
      lineTotal,
      lineCost,
      lineProfit,
      batchAllocations: fifo.allocations.slice(0, 50),
      staffId: sellerId,
      staffName: sellerName,
      status: 'completed',
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const movRef = doc(shopCol(uid, 'stockMovements'));
    tx.set(movRef, {
      ownerUid: uid,
      productId: line.productId,
      productName: clip(product.name, 180),
      movementDate: saleDate,
      movementType: 'sale',
      quantityChange: -line.baseQuantity,
      previousStock: prevStock,
      newStock: nextStock,
      unitName: clip(unitLabel, 40),
      unitQuantity: line.unitQuantity,
      conversionFactor: line.conversionFactor,
      baseQuantity: line.baseQuantity,
      referenceId: saleRef.id,
      notes: clip(`Sale ${saleNumber} (${line.unitQuantity} ${unitLabel})`, 500),
      createdAt: serverTimestamp(),
    });
  }

  let amountPaid = totalAmount;
  if (paymentMode === 'paid') {
    amountPaid = totalAmount;
  } else if (paymentMode === 'unpaid' || paymentMode === 'partial') {
    if (requestedAmountPaid !== undefined) {
      const rawPaid = Number(requestedAmountPaid);
      if (!Number.isFinite(rawPaid) || rawPaid < 0) {
        throw new Error('Amount paid cannot be negative.');
      }
      const roundedPaid = roundMoneyUp(rawPaid);
      if (roundedPaid > totalAmount) {
        throw new Error(
          `Amount paid (PKR ${roundedPaid}) cannot exceed sale total (PKR ${totalAmount}).`
        );
      }
      if (totalAmount > 0 && roundedPaid >= totalAmount) {
        throw new Error(
          `Amount paid (PKR ${roundedPaid}) equals sale total (PKR ${totalAmount}). Select Paid status for full settlement.`
        );
      }
      amountPaid = roundedPaid;
    } else {
      amountPaid = 0;
    }
  } else if (requestedAmountPaid !== undefined) {
    const rawPaid = Number(requestedAmountPaid);
    if (!Number.isFinite(rawPaid) || rawPaid < 0) {
      throw new Error('Amount paid cannot be negative.');
    }
    const roundedPaid = roundMoneyUp(rawPaid);
    if (roundedPaid > totalAmount) {
      throw new Error(
        `Amount paid (PKR ${roundedPaid}) cannot exceed sale total (PKR ${totalAmount}).`
      );
    }
    amountPaid = roundedPaid;
  }
  const balanceDue = roundMoneyUp(Math.max(0, totalAmount - amountPaid));
  const paymentStatus: SalePaymentStatus = balanceDue === 0 ? 'paid' : 'unpaid';

  const hasCustomerWrite = Boolean(customer && customerRef);
  if (balanceDue > 0 && !hasCustomerWrite) {
    throw new Error('Please select a customer for unpaid credit sales.');
  }
  const existingCustomerPhone = customer?.phoneNormalized || customer?.phone;
  if (balanceDue > 0) {
    const phoneErr = validateRequiredCustomerPhone(customerWhatsapp, existingCustomerPhone);
    if (phoneErr) {
      throw new Error(phoneErr);
    }
  } else {
    const optPhoneErr = validateOptionalCustomerWhatsapp(customerWhatsapp);
    if (optPhoneErr) {
      throw new Error(optPhoneErr);
    }
  }

  let nextCustomerBilled = 0;
  let nextCustomerPaid = 0;
  let nextCustomerOutstanding = 0;
  if (customer && customerRef) {
    if (customer.isActive === false) {
      throw new Error(`Customer "${customer.name}" is inactive and cannot be assigned to new sales.`);
    }
    const curOutstanding = roundMoneyUp(Math.max(0, customer.outstandingBalance || 0));
    nextCustomerOutstanding = roundMoneyUp(curOutstanding + balanceDue);
    if (
      balanceDue > 0 &&
      customer.creditLimit !== undefined &&
      customer.creditLimit > 0 &&
      nextCustomerOutstanding > roundMoneyUp(customer.creditLimit)
    ) {
      throw new Error(
        `Credit limit exceeded for "${customer.name}". Current balance: PKR ${curOutstanding}, New balance due: PKR ${balanceDue}, Credit limit: PKR ${roundMoneyUp(customer.creditLimit)}.`
      );
    }
    nextCustomerBilled = roundMoneyUp((customer.totalBilled || 0) + totalAmount);
    nextCustomerPaid = roundMoneyUp((customer.totalPaid || 0) + amountPaid);
  }

  const coreTxWrites =
    2 * merged.size + runningStock.size + batchMutations.size + 2 + (hasCustomerWrite ? 1 : 0);
  const plannedTxWrites = coreTxWrites + extraPlannedWrites;
  if (plannedTxWrites > 500) {
    throw new Error(
      `This sale requires ${plannedTxWrites} database writes (including ${batchMutations.size} FIFO batch updates), exceeding Firestore's 500-write atomic transaction limit. Please split it into smaller bills.`
    );
  }

  for (const [pid, nextStock] of runningStock.entries()) {
    tx.update(shopDoc(uid, 'products', pid), {
      currentStock: nextStock,
      updatedAt: serverTimestamp(),
    });
  }

  for (const [batchId, mut] of batchMutations.entries()) {
    tx.update(shopDoc(uid, 'inventoryBatches', batchId), {
      remainingBaseQty: mut.remainingBaseQty,
      status: mut.status,
      updatedAt: serverTimestamp(),
    });
  }

  if (customer && customerRef) {
    tx.update(customerRef, {
      totalBilled: nextCustomerBilled,
      totalPaid: nextCustomerPaid,
      outstandingBalance: nextCustomerOutstanding,
      updatedAt: serverTimestamp(),
    });
  }

  const totalProfit = roundMoney(totalAmount - totalCost);
  const saleDateTime = buildSaleDateTime(saleDate, new Date());
  const cleanWhatsapp =
    normalizeCustomerWhatsapp(customerWhatsapp) ||
    normalizeCustomerWhatsapp(existingCustomerPhone);

  tx.set(saleRef, {
    ownerUid: uid,
    saleNumber,
    saleDate,
    saleDateTime,
    saleType: effectiveSaleType,
    paymentMethod,
    ...(customer ? { customerId: customer.id, customerName: clip(customer.name, 150) } : {}),
    amountPaid,
    balanceDue,
    paymentStatus,
    totalAmount,
    totalCost,
    totalProfit,
    totalQuantity,
    itemCount: merged.size,
    staffId: sellerId,
    staffName: sellerName,
    recordedByRole,
    ...(cleanWhatsapp
      ? {
          customerWhatsapp: clip(cleanWhatsapp, 32),
          customerWhatsappNormalized: clip(cleanWhatsapp, 32),
        }
      : {}),
    notes: clip(notes, 500),
    status: 'completed',
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  const logRef = doc(shopCol(uid, 'auditLogs'));
  tx.set(logRef, {
    ownerUid: uid,
    action: auditAction,
    entityType: 'sale',
    entityId: saleRef.id,
    summary: clip(
      auditSummary ||
        `Recorded ${effectiveSaleType} sale ${saleNumber} (${paymentMethod}${balanceDue > 0 ? ` · Due PKR ${balanceDue}` : ''}) by ${sellerName}: PKR ${totalAmount} · Profit PKR ${totalProfit}`,
      400
    ),
    createdAt: serverTimestamp(),
  });

  return {
    totalAmount,
    totalCost,
    totalProfit,
    totalQuantity,
    amountPaid,
    balanceDue,
    paymentStatus,
    saleType: effectiveSaleType,
    itemCount: merged.size,
    docsWritten: coreTxWrites,
    discordPayload: {
      type: 'sale',
      dedupeId: saleRef.id,
      saleId: saleNumber,
      saleDate,
      saleDateTime,
      saleType: effectiveSaleType,
      staffName: sellerName,
      ...(customer ? { customerName: clip(customer.name, 150) } : {}),
      paymentMethod,
      amountPaid,
      balanceDue,
      paymentStatus,
      items: discordItems,
      totalAmount,
      totalProfit,
      notes: clip(notes, 500),
    },
  };
}

export async function fetchSaleItemsAndReferencedBatches(
  uid: string,
  saleId: string
): Promise<{
  items: SaleItem[];
  uniqueProdIds: string[];
  referencedBatchIds: string[];
}> {
  const itemsQuery = query(
    shopCol(uid, 'saleItems'),
    where('ownerUid', '==', uid),
    where('saleId', '==', saleId)
  );
  let items: SaleItem[] = [];
  try {
    const snap = await getDocs(itemsQuery);
    items = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<SaleItem, 'id'>) }))
      .filter((item) => item.saleId === saleId);
  } catch (err) {
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/saleItems`);
  }

  const referencedBatchIds = new Set<string>();
  const uniqueProdIds = new Set<string>();
  for (const item of items) {
    uniqueProdIds.add(item.productId);
    if (item.status !== 'cancelled' && Array.isArray(item.batchAllocations)) {
      for (const alloc of item.batchAllocations) {
        if (alloc?.batchId) referencedBatchIds.add(alloc.batchId);
      }
    }
  }

  return {
    items,
    uniqueProdIds: Array.from(uniqueProdIds),
    referencedBatchIds: Array.from(referencedBatchIds),
  };
}

export function stageCancelSaleLedgerWrites(params: {
  tx: Parameters<Parameters<typeof runTransaction>[1]>[0];
  uid: string;
  saleId: string;
  saleNumber: string;
  saleTotalAmount: number;
  saleAmountPaid?: number;
  saleBalanceDue?: number;
  customerRef?: ReturnType<typeof doc>;
  customer?: Customer | null;
  existingNotes: string;
  reason: string;
  todayIso: string;
  items: SaleItem[];
  saleRef: ReturnType<typeof doc>;
  ssRef?: ReturnType<typeof doc>;
  ssExists?: boolean;
  prodSnaps: Map<string, Product>;
  batchSnaps: Map<string, InventoryBatch>;
  auditAction?: string;
  auditSummary?: string;
}): void {
  const {
    tx,
    uid,
    saleId,
    saleNumber,
    saleTotalAmount,
    saleAmountPaid,
    saleBalanceDue,
    customerRef,
    customer,
    existingNotes,
    reason,
    todayIso,
    items,
    saleRef,
    ssRef,
    ssExists = false,
    prodSnaps,
    batchSnaps,
    auditAction = 'CANCEL_SALE',
    auditSummary,
  } = params;

  const runningStock = new Map<string, number>();
  for (const [pid, prod] of prodSnaps.entries()) {
    runningStock.set(pid, roundStockQty(prod.currentStock));
  }

  const batchRestoreAccum = new Map<string, number>();

  for (const item of items) {
    if (item.status !== 'cancelled') {
      tx.update(shopDoc(uid, 'saleItems', item.id), {
        status: 'cancelled',
        updatedAt: serverTimestamp(),
      });

      const restoreBase = roundStockQty(
        item.baseQuantity ?? item.quantity * (item.conversionFactor || 1)
      );
      const cur = runningStock.get(item.productId);
      if (cur !== undefined) {
        const next = roundStockQty(cur + restoreBase);
        runningStock.set(item.productId, next);
        const movRef = doc(shopCol(uid, 'stockMovements'));
        tx.set(movRef, {
          ownerUid: uid,
          productId: item.productId,
          productName: clip(item.productName, 180),
          movementDate: todayIso,
          movementType: 'sale_cancel',
          quantityChange: restoreBase,
          previousStock: cur,
          newStock: next,
          unitName: clip(item.unitName || '', 40),
          unitQuantity: item.unitQuantity ?? item.quantity,
          conversionFactor: item.conversionFactor ?? 1,
          baseQuantity: restoreBase,
          referenceId: saleId,
          notes: clip(`Returned from cancelled sale ${saleNumber}`, 500),
          createdAt: serverTimestamp(),
        });
      }

      if (Array.isArray(item.batchAllocations)) {
        for (const alloc of item.batchAllocations) {
          if (!alloc?.batchId || !alloc.consumedBaseQty) continue;
          batchRestoreAccum.set(
            alloc.batchId,
            roundStockQty((batchRestoreAccum.get(alloc.batchId) || 0) + alloc.consumedBaseQty)
          );
        }
      }
    }
  }

  for (const [bId, addQty] of batchRestoreAccum.entries()) {
    const batch = batchSnaps.get(bId);
    if (!batch || batch.status === 'cancelled') continue;
    const nextRem = roundStockQty(Math.min(batch.initialBaseQty, batch.remainingBaseQty + addQty));
    tx.update(shopDoc(uid, 'inventoryBatches', bId), {
      remainingBaseQty: nextRem,
      status: nextRem > 0 ? 'active' : 'exhausted',
      updatedAt: serverTimestamp(),
    });
  }

  for (const [pid, nextStock] of runningStock.entries()) {
    tx.update(shopDoc(uid, 'products', pid), {
      currentStock: nextStock,
      updatedAt: serverTimestamp(),
    });
  }

  if (customer && customerRef) {
    const reverseBilled = roundMoneyUp(Math.max(0, saleTotalAmount || 0));
    const reversePaid = roundMoneyUp(
      saleAmountPaid !== undefined ? Math.max(0, saleAmountPaid) : reverseBilled
    );
    const reverseDue = roundMoneyUp(
      saleBalanceDue !== undefined ? Math.max(0, saleBalanceDue) : Math.max(0, reverseBilled - reversePaid)
    );
    tx.update(customerRef, {
      totalBilled: roundMoneyUp(Math.max(0, (customer.totalBilled || 0) - reverseBilled)),
      totalPaid: roundMoneyUp(Math.max(0, (customer.totalPaid || 0) - reversePaid)),
      outstandingBalance: roundMoneyUp(
        Math.max(0, (customer.outstandingBalance || 0) - reverseDue)
      ),
      updatedAt: serverTimestamp(),
    });
  }

  const combinedNotes = existingNotes ? `${existingNotes} | Cancelled: ${reason}` : `Cancelled: ${reason}`;
  tx.update(saleRef, {
    status: 'cancelled',
    amountPaid: 0,
    balanceDue: 0,
    notes: clip(combinedNotes, 500),
    updatedAt: serverTimestamp(),
  });

  if (ssExists && ssRef) {
    tx.update(ssRef, {
      status: 'cancelled',
      notes: clip(combinedNotes, 500),
      updatedAt: serverTimestamp(),
    });
  }

  const logRef = doc(shopCol(uid, 'auditLogs'));
  tx.set(logRef, {
    ownerUid: uid,
    action: auditAction,
    entityType: 'sale',
    entityId: saleId,
    summary: clip(
      auditSummary ||
        `Cancelled sale ${saleNumber} (PKR ${saleTotalAmount}) and restored inventory`,
      400
    ),
    createdAt: serverTimestamp(),
  });
}
