import {
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  Customer,
  CustomerPaymentAllocation,
  PaymentMethod,
  Sale,
  SalePaymentStatus,
} from '../types/shop';
import { roundMoneyUp } from '../utils/formatters';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { clip, generateTxnNumber, shopCol, shopDoc } from './shopBase';

const MAX_ALLOCATIONS_PER_PAYMENT_TX = 100;

function normalizeCustomerNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function buildCustomerNameLookupCandidates(trimmedName: string): string[] {
  const clipped = clip(trimmedName, 150);
  const lower = clipped.toLowerCase();
  const upper = clipped.toUpperCase();
  const title = clipped.replace(
    /\S+/g,
    (word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()
  );
  return Array.from(new Set([clipped, lower, title, upper].filter(Boolean))).slice(0, 10);
}

export function toDeterministicCustomerPaymentId(clientRequestId?: string): string | null {
  const cleaned = (clientRequestId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '');
  if (!cleaned) return null;
  return `pay_${cleaned}`.slice(0, 96);
}

export interface CustomerInput {
  name: string;
  phone?: string;
  address?: string;
  creditLimit?: number;
  notes?: string;
  isActive?: boolean;
}

export interface CustomerMutationOptions {
  existingCustomers?: Array<Pick<Customer, 'id' | 'name'>>;
}

export async function createCustomer(
  uid: string,
  input: CustomerInput,
  options?: CustomerMutationOptions
): Promise<string> {
  const trimmedName = input.name.trim().replace(/\s+/g, ' ');
  if (!trimmedName) {
    throw new Error('Customer name is required.');
  }
  const clippedName = clip(trimmedName, 150);
  const rawLimit = input.creditLimit !== undefined ? Number(input.creditLimit) : 0;
  if (!Number.isFinite(rawLimit) || rawLimit < 0) {
    throw new Error('Credit limit cannot be negative.');
  }
  const cleanLimit = rawLimit > 0 ? roundMoneyUp(rawLimit) : 0;
  const targetKey = normalizeCustomerNameKey(clippedName);

  if (options?.existingCustomers?.length) {
    const cachedDup = options.existingCustomers.find(
      (c) => normalizeCustomerNameKey(c.name || '') === targetKey
    );
    if (cachedDup) {
      throw new Error(`Customer "${cachedDup.name}" already exists.`);
    }
  }

  try {
    const candidates = buildCustomerNameLookupCandidates(trimmedName);
    const snap = await getDocs(
      query(
        shopCol(uid, 'customers'),
        where('ownerUid', '==', uid),
        where('name', 'in', candidates),
        limit(5)
      )
    );
    const duplicate = snap.docs
      .map((d) => ({ id: d.id, ...(d.data() as Omit<Customer, 'id'>) }))
      .find((c) => normalizeCustomerNameKey(c.name || '') === targetKey);
    if (duplicate) {
      throw new Error(`Customer "${duplicate.name}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/customers`);
  }

  const ref = doc(shopCol(uid, 'customers'));
  try {
    await setDoc(ref, {
      ownerUid: uid,
      name: clippedName,
      phone: clip((input.phone || '').trim(), 40),
      address: clip((input.address || '').trim(), 300),
      ...(cleanLimit > 0 ? { creditLimit: cleanLimit } : {}),
      totalBilled: 0,
      totalPaid: 0,
      outstandingBalance: 0,
      notes: clip((input.notes || '').trim(), 500),
      isActive: input.isActive !== false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: ref.id,
      shopId: uid,
      entityType: 'customer',
      entityId: ref.id,
      action: 'CREATE_CUSTOMER',
      summary: clip(`Customer "${clippedName}"`, 180),
      targetSheets: ['Customers'],
    });
    return ref.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/customers/${ref.id}`);
  }
}

export async function updateCustomer(
  uid: string,
  id: string,
  input: CustomerInput,
  options?: CustomerMutationOptions
): Promise<void> {
  if (!id) {
    throw new Error('Invalid customer ID.');
  }
  const trimmedName = input.name.trim().replace(/\s+/g, ' ');
  if (!trimmedName) {
    throw new Error('Customer name is required.');
  }
  const clippedName = clip(trimmedName, 150);
  const rawLimit = input.creditLimit !== undefined ? Number(input.creditLimit) : 0;
  if (!Number.isFinite(rawLimit) || rawLimit < 0) {
    throw new Error('Credit limit cannot be negative.');
  }
  const cleanLimit = rawLimit > 0 ? roundMoneyUp(rawLimit) : 0;
  const targetKey = normalizeCustomerNameKey(clippedName);

  if (options?.existingCustomers?.length) {
    const cachedDup = options.existingCustomers.find(
      (c) => c.id !== id && normalizeCustomerNameKey(c.name || '') === targetKey
    );
    if (cachedDup) {
      throw new Error(`Another customer named "${cachedDup.name}" already exists.`);
    }
  }

  let currentCustomer: Customer | undefined;
  try {
    const candidates = buildCustomerNameLookupCandidates(trimmedName);
    const snap = await getDocs(
      query(
        shopCol(uid, 'customers'),
        where('ownerUid', '==', uid),
        where('name', 'in', candidates),
        limit(5)
      )
    );
    const matchedDocs: Customer[] = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<Customer, 'id'>),
    }));
    const duplicate = matchedDocs.find(
      (c) => c.id !== id && normalizeCustomerNameKey(c.name || '') === targetKey
    );
    if (duplicate) {
      throw new Error(`Another customer named "${duplicate.name}" already exists.`);
    }
    currentCustomer = matchedDocs.find((c) => c.id === id);
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/customers`);
  }

  const ref = shopDoc(uid, 'customers', id);
  if (!currentCustomer) {
    try {
      const custSnap = await getDoc(ref);
      if (!custSnap.exists()) {
        throw new Error('Customer record not found.');
      }
      currentCustomer = {
        id: custSnap.id,
        ...(custSnap.data() as Omit<Customer, 'id'>),
      };
    } catch (err) {
      if (err instanceof Error && err.message === 'Customer record not found.') {
        throw err;
      }
      handleFirestoreError(err, OperationType.GET, `shops/${uid}/customers/${id}`);
    }
  }

  const hadCreditLimit = Boolean(
    currentCustomer &&
      Object.prototype.hasOwnProperty.call(currentCustomer, 'creditLimit') &&
      currentCustomer.creditLimit !== undefined
  );

  try {
    await updateDoc(ref, {
      name: clippedName,
      phone: clip((input.phone || '').trim(), 40),
      address: clip((input.address || '').trim(), 300),
      ...(cleanLimit > 0
        ? { creditLimit: cleanLimit }
        : hadCreditLimit
        ? { creditLimit: deleteField() }
        : {}),
      notes: clip((input.notes || '').trim(), 500),
      isActive: input.isActive !== false,
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `${id}:update:${Date.now()}`,
      shopId: uid,
      entityType: 'customer',
      entityId: id,
      action: 'UPDATE_CUSTOMER',
      summary: clip(`Updated customer "${clippedName}"`, 180),
      targetSheets: ['Customers'],
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/customers/${id}`);
  }

  try {
    const logRef = doc(shopCol(uid, 'auditLogs'));
    await setDoc(logRef, {
      ownerUid: uid,
      action: 'CUSTOMER_UPDATE',
      entityType: 'customer',
      entityId: id,
      summary: clip(`Updated customer "${clippedName}"`, 400),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn('Customer update audit log skipped:', err);
  }
}

export async function deleteCustomer(
  uid: string,
  id: string,
  options?: { hasLinkedRecords?: boolean }
): Promise<void> {
  const ref = shopDoc(uid, 'customers', id);
  try {
    const custSnap = await getDoc(ref);
    if (!custSnap.exists()) return;
    const cust = custSnap.data() as Customer;
    if (
      roundMoneyUp(cust.outstandingBalance || 0) > 0 ||
      roundMoneyUp(cust.totalBilled || 0) > 0 ||
      roundMoneyUp(cust.totalPaid || 0) > 0
    ) {
      throw new Error(
        `Cannot delete customer "${cust.name || 'Customer'}" with recorded sales history or outstanding balance.`
      );
    }

    if (options?.hasLinkedRecords === true) {
      throw new Error(
        `Cannot delete customer "${cust.name || 'Customer'}" because existing sales or payments reference it.`
      );
    }

    const [salesSnap, paymentsSnap] = await Promise.all([
      getDocs(
        query(
          shopCol(uid, 'sales'),
          where('ownerUid', '==', uid),
          where('customerId', '==', id),
          limit(1)
        )
      ),
      getDocs(
        query(
          shopCol(uid, 'customerPayments'),
          where('ownerUid', '==', uid),
          where('customerId', '==', id),
          limit(1)
        )
      ),
    ]);
    if (!salesSnap.empty || !paymentsSnap.empty) {
      throw new Error(
        `Cannot delete customer "${cust.name || 'Customer'}" because existing sales or payments reference it.`
      );
    }

    await deleteDoc(ref);
    enqueueSheetsBackgroundTask({
      dedupeId: `${id}:delete`,
      shopId: uid,
      entityType: 'customer',
      entityId: id,
      action: 'DELETE_CUSTOMER',
      summary: clip(`Deleted customer "${cust.name || 'Customer'}"`, 180),
      targetSheets: ['Customers'],
      deletedIds: { Customers: [id] },
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Cannot delete customer')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/customers/${id}`);
  }
}

export interface RecordCustomerPaymentInput {
  customerId: string;
  paymentDate: string;
  amount: number;
  paymentMethod: PaymentMethod;
  saleId?: string;
  notes?: string;
  clientRequestId?: string;
  recordedBy?: string;
}

function resolveOpenSaleDue(s: Sale): number {
  if (s.status === 'cancelled') return 0;
  return s.balanceDue !== undefined
    ? roundMoneyUp(Math.max(0, s.balanceDue))
    : roundMoneyUp(Math.max(0, (s.totalAmount || 0) - (s.amountPaid ?? (s.totalAmount || 0))));
}

export async function recordCustomerPayment(
  uid: string,
  input: RecordCustomerPaymentInput
): Promise<string> {
  const customerId = (input.customerId || '').trim();
  if (!customerId) {
    throw new Error('Please select a customer.');
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test((input.paymentDate || '').trim())) {
    throw new Error('Please select a valid payment date.');
  }
  const rawAmount = Number(input.amount);
  if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
    throw new Error('Payment amount must be greater than zero.');
  }
  const paymentAmount = roundMoneyUp(rawAmount);
  if (paymentAmount <= 0) {
    throw new Error('Payment amount must be greater than zero.');
  }
  if (input.paymentMethod !== 'Cash' && input.paymentMethod !== 'Online') {
    throw new Error('Please select a valid payment method (Cash or Online).');
  }

  const targetSaleId = (input.saleId || '').trim();
  const deterministicId = toDeterministicCustomerPaymentId(input.clientRequestId);
  const customerRef = shopDoc(uid, 'customers', customerId);
  const basePaymentNumber = generateTxnNumber('CP');
  const cleanNotes = clip((input.notes || '').trim(), 500);
  const cleanClientRequestId = clip((input.clientRequestId || '').trim(), 96);
  const cleanRecordedBy = clip((input.recordedBy || '').trim(), 120);

  let candidateSaleIds: string[] = [];
  if (targetSaleId) {
    candidateSaleIds = [targetSaleId];
  } else {
    try {
      const openSnap = await getDocs(
        query(
          shopCol(uid, 'sales'),
          where('ownerUid', '==', uid),
          where('customerId', '==', customerId),
          where('balanceDue', '>', 0)
        )
      );
      const openSales = openSnap.docs
        .map((d) => ({ id: d.id, ...(d.data() as Omit<Sale, 'id'>) }))
        .filter((s) => resolveOpenSaleDue(s) > 0)
        .sort((a, b) => {
          const dateCmp = (a.saleDate || '').localeCompare(b.saleDate || '');
          if (dateCmp !== 0) return dateCmp;
          return (a.saleNumber || '').localeCompare(b.saleNumber || '');
        });

      // Select all open invoices needed in oldest-first order (plus a small buffer
      // for concurrent partial changes) rather than capping at 50 invoices.
      let coveredTotal = 0;
      const selected: string[] = [];
      let bufferCount = 0;
      for (const s of openSales) {
        const due = resolveOpenSaleDue(s);
        if (coveredTotal < paymentAmount) {
          selected.push(s.id);
          coveredTotal = roundMoneyUp(coveredTotal + due);
        } else if (bufferCount < 5) {
          selected.push(s.id);
          bufferCount += 1;
        } else {
          break;
        }
      }
      candidateSaleIds = selected;
    } catch (err) {
      handleFirestoreError(err, OperationType.LIST, `shops/${uid}/sales`);
    }
  }

  const saleChunks: string[][] = [];
  for (let i = 0; i < candidateSaleIds.length; i += MAX_ALLOCATIONS_PER_PAYMENT_TX) {
    saleChunks.push(candidateSaleIds.slice(i, i + MAX_ALLOCATIONS_PER_PAYMENT_TX));
  }
  if (saleChunks.length === 0) {
    saleChunks.push([]);
  }

  const totalChunks = saleChunks.length;
  let remainingOverall = paymentAmount;
  let primaryPaymentId = '';
  const pendingSheetsTasks: Array<{
    dedupeId: string;
    entityId: string;
    paymentNumber: string;
    customerName: string;
    amount: number;
  }> = [];

  for (let chunkIndex = 0; chunkIndex < totalChunks; chunkIndex += 1) {
    if (remainingOverall <= 0) break;
    const chunkSaleIds = saleChunks[chunkIndex];
    const chunkPaymentId = deterministicId
      ? chunkIndex === 0
        ? deterministicId
        : `${deterministicId}_c${chunkIndex}`.slice(0, 96)
      : undefined;
    const paymentRef = chunkPaymentId
      ? shopDoc(uid, 'customerPayments', chunkPaymentId)
      : doc(shopCol(uid, 'customerPayments'));
    if (chunkIndex === 0) {
      primaryPaymentId = paymentRef.id;
    }
    const chunkPaymentNumber =
      chunkIndex === 0 ? basePaymentNumber : clip(`${basePaymentNumber}-${chunkIndex + 1}`, 40);
    const chunkClientReqId =
      cleanClientRequestId
        ? chunkIndex === 0
          ? cleanClientRequestId
          : clip(`${cleanClientRequestId}_c${chunkIndex}`, 96)
        : '';

    let customerName = 'Customer';
    let alreadyRecorded = false;
    let appliedInChunk = 0;

    try {
      await runTransaction(db, async (tx) => {
        // Phase 1: ALL reads before ANY writes
        const [existingPaymentSnap, customerSnap, saleSnaps] = await Promise.all([
          deterministicId ? tx.get(paymentRef) : Promise.resolve(null),
          tx.get(customerRef),
          Promise.all(chunkSaleIds.map((sid) => tx.get(shopDoc(uid, 'sales', sid)))),
        ]);

        if (existingPaymentSnap && existingPaymentSnap.exists()) {
          alreadyRecorded = true;
          const prevRecorded = roundMoneyUp(Number(existingPaymentSnap.data()?.amount) || 0);
          appliedInChunk = prevRecorded > 0 ? prevRecorded : remainingOverall;
          return;
        }

        if (!customerSnap.exists()) {
          throw new Error('Selected customer record was not found.');
        }
        const customer = {
          id: customerSnap.id,
          ...(customerSnap.data() as Omit<Customer, 'id'>),
        };
        customerName = customer.name || 'Customer';

        const currentOutstanding = roundMoneyUp(Math.max(0, customer.outstandingBalance || 0));
        if (currentOutstanding <= 0) {
          throw new Error(`Customer "${customerName}" has no outstanding balance to collect.`);
        }
        if (remainingOverall > currentOutstanding) {
          throw new Error(
            `Payment amount (PKR ${remainingOverall}) cannot exceed customer outstanding balance (PKR ${currentOutstanding}).`
          );
        }

        const eligibleSales: Array<{
          ref: ReturnType<typeof doc>;
          sale: Sale;
          livePaid: number;
          liveDue: number;
        }> = [];

        for (const sSnap of saleSnaps) {
          if (!sSnap.exists()) {
            if (targetSaleId) {
              throw new Error('Selected invoice no longer exists.');
            }
            continue;
          }
          const liveSale = { id: sSnap.id, ...(sSnap.data() as Omit<Sale, 'id'>) };
          if (liveSale.status === 'cancelled') {
            if (targetSaleId) {
              throw new Error(
                `Invoice ${liveSale.saleNumber} is cancelled and cannot accept payments.`
              );
            }
            continue;
          }
          if (liveSale.customerId !== customerId) {
            if (targetSaleId) {
              throw new Error(
                `Invoice ${liveSale.saleNumber} does not belong to "${customerName}".`
              );
            }
            continue;
          }
          const liveTotal = roundMoneyUp(Math.max(0, liveSale.totalAmount || 0));
          const livePaid =
            liveSale.amountPaid !== undefined
              ? roundMoneyUp(Math.min(liveTotal, Math.max(0, liveSale.amountPaid)))
              : liveTotal;
          const liveDue =
            liveSale.balanceDue !== undefined
              ? roundMoneyUp(Math.max(0, liveSale.balanceDue))
              : roundMoneyUp(Math.max(0, liveTotal - livePaid));

          if (liveDue <= 0) {
            if (targetSaleId) {
              throw new Error(`Invoice ${liveSale.saleNumber} is already paid in full.`);
            }
            continue;
          }

          eligibleSales.push({
            ref: sSnap.ref,
            sale: liveSale,
            livePaid,
            liveDue,
          });
        }

        if (targetSaleId) {
          const targetEntry = eligibleSales[0];
          if (!targetEntry) {
            throw new Error('Selected invoice has no remaining balance.');
          }
          if (remainingOverall > targetEntry.liveDue) {
            throw new Error(
              `Payment amount (PKR ${remainingOverall}) cannot exceed remaining balance on ${targetEntry.sale.saleNumber} (PKR ${targetEntry.liveDue}).`
            );
          }
        } else {
          eligibleSales.sort((a, b) => {
            const dateCmp = (a.sale.saleDate || '').localeCompare(b.sale.saleDate || '');
            if (dateCmp !== 0) return dateCmp;
            return (a.sale.saleNumber || '').localeCompare(b.sale.saleNumber || '');
          });
        }

        const chunkAllocatable = eligibleSales.reduce(
          (sum, entry) => roundMoneyUp(sum + entry.liveDue),
          0
        );
        if (totalChunks === 1 && remainingOverall > chunkAllocatable) {
          throw new Error(
            `Payment amount (PKR ${remainingOverall}) exceeds open invoice balance (PKR ${chunkAllocatable}).`
          );
        }

        const targetForChunk =
          totalChunks === 1 ? remainingOverall : roundMoneyUp(Math.min(remainingOverall, chunkAllocatable));
        if (targetForChunk <= 0 || eligibleSales.length === 0) {
          throw new Error('Unable to allocate full customer payment to open invoices.');
        }

        let remainingToApply = targetForChunk;
        const allocations: CustomerPaymentAllocation[] = [];
        const saleUpdates: Array<{
          ref: ReturnType<typeof doc>;
          nextPaid: number;
          nextDue: number;
          nextStatus: SalePaymentStatus;
        }> = [];

        for (const entry of eligibleSales) {
          if (remainingToApply <= 0) break;
          if (allocations.length >= MAX_ALLOCATIONS_PER_PAYMENT_TX) break;
          const applyAmt = roundMoneyUp(Math.min(remainingToApply, entry.liveDue));
          if (applyAmt <= 0) continue;

          const nextPaid = roundMoneyUp(entry.livePaid + applyAmt);
          const nextDue = roundMoneyUp(Math.max(0, entry.liveDue - applyAmt));
          const nextStatus: SalePaymentStatus =
            nextDue === 0 ? 'paid' : nextPaid > 0 ? 'partial' : 'unpaid';

          allocations.push({
            saleId: entry.sale.id,
            saleNumber: entry.sale.saleNumber,
            amountApplied: applyAmt,
          });
          saleUpdates.push({
            ref: entry.ref,
            nextPaid,
            nextDue,
            nextStatus,
          });
          remainingToApply = roundMoneyUp(Math.max(0, remainingToApply - applyAmt));
        }

        const actualChunkAmount = roundMoneyUp(Math.max(0, targetForChunk - remainingToApply));
        if (actualChunkAmount <= 0 || allocations.length === 0 || (totalChunks === 1 && remainingToApply > 0)) {
          throw new Error('Unable to allocate full customer payment to open invoices.');
        }
        appliedInChunk = actualChunkAmount;

        // Phase 2: ALL writes after validation
        for (const upd of saleUpdates) {
          tx.update(upd.ref, {
            amountPaid: upd.nextPaid,
            balanceDue: upd.nextDue,
            paymentStatus: upd.nextStatus,
            updatedAt: serverTimestamp(),
          });
        }

        const nextCustomerPaid = roundMoneyUp((customer.totalPaid || 0) + actualChunkAmount);
        const nextCustomerOutstanding = roundMoneyUp(
          Math.max(0, currentOutstanding - actualChunkAmount)
        );
        tx.update(customerRef, {
          totalPaid: nextCustomerPaid,
          outstandingBalance: nextCustomerOutstanding,
          updatedAt: serverTimestamp(),
        });

        const primaryTargetSale = targetSaleId ? eligibleSales[0]?.sale : undefined;
        tx.set(paymentRef, {
          ownerUid: uid,
          paymentNumber: chunkPaymentNumber,
          paymentDate: input.paymentDate,
          customerId,
          customerName: clip(customerName, 150),
          amount: actualChunkAmount,
          paymentMethod: input.paymentMethod,
          ...(primaryTargetSale
            ? { saleId: primaryTargetSale.id, saleNumber: primaryTargetSale.saleNumber }
            : {}),
          allocations,
          notes: cleanNotes,
          ...(chunkClientReqId ? { clientRequestId: chunkClientReqId } : {}),
          ...(cleanRecordedBy ? { recordedBy: cleanRecordedBy } : {}),
          createdAt: serverTimestamp(),
        });

        const logRef = doc(shopCol(uid, 'auditLogs'));
        tx.set(logRef, {
          ownerUid: uid,
          action: 'RECORD_CUSTOMER_PAYMENT',
          entityType: 'customer_payment',
          entityId: paymentRef.id,
          summary: clip(
            `Collected PKR ${actualChunkAmount} (${input.paymentMethod}) from ${customerName}${
              primaryTargetSale
                ? ` for ${primaryTargetSale.saleNumber}`
                : ` across ${allocations.length} invoice(s)`
            }`,
            400
          ),
          createdAt: serverTimestamp(),
        });
      });

      remainingOverall = roundMoneyUp(Math.max(0, remainingOverall - appliedInChunk));
      if (!alreadyRecorded && appliedInChunk > 0) {
        pendingSheetsTasks.push({
          dedupeId: paymentRef.id,
          entityId: paymentRef.id,
          paymentNumber: chunkPaymentNumber,
          customerName,
          amount: appliedInChunk,
        });
      }
    } catch (err) {
      for (const task of pendingSheetsTasks) {
        enqueueSheetsBackgroundTask({
          dedupeId: task.dedupeId,
          shopId: uid,
          entityType: 'customer_payment',
          entityId: task.entityId,
          action: 'RECORD_CUSTOMER_PAYMENT',
          summary: clip(
            `Payment ${task.paymentNumber} (${task.customerName}: PKR ${task.amount})`,
            180
          ),
          targetSheets: ['Customers', 'Customer Payments', 'Sales', 'Daily Summary', 'Monthly Summary'],
          affectedDates: [input.paymentDate],
        });
      }
      if (
        err instanceof Error &&
        (err.message.includes('Payment amount') ||
          err.message.includes('Selected') ||
          err.message.includes('Customer') ||
          err.message.includes('Invoice') ||
          err.message.includes('Unable to allocate') ||
          err.message.includes('no outstanding balance') ||
          err.message.includes('already paid'))
      ) {
        throw err;
      }
      handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/customerPayments/${paymentRef.id}`);
    }
  }

  for (const task of pendingSheetsTasks) {
    enqueueSheetsBackgroundTask({
      dedupeId: task.dedupeId,
      shopId: uid,
      entityType: 'customer_payment',
      entityId: task.entityId,
      action: 'RECORD_CUSTOMER_PAYMENT',
      summary: clip(
        `Payment ${task.paymentNumber} (${task.customerName}: PKR ${task.amount})`,
        180
      ),
      targetSheets: ['Customers', 'Customer Payments', 'Sales', 'Daily Summary', 'Monthly Summary'],
      affectedDates: [input.paymentDate],
    });
  }

  if (remainingOverall > 0) {
    throw new Error('Unable to allocate full customer payment to open invoices.');
  }

  return primaryPaymentId;
}
