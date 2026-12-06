import {
  deleteDoc,
  doc,
  serverTimestamp,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { Expense, PaymentMethod } from '../types/shop';
import { roundMoneyUp } from '../utils/formatters';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { notifyDiscordTransaction } from './discordNotificationService';
import { clip, shopCol, shopDoc } from './shopBase';

export async function createExpenseCategory(uid: string, name: string): Promise<string> {
  const ref = doc(shopCol(uid, 'expenseCategories'));
  try {
    await setDoc(ref, {
      ownerUid: uid,
      name: clip(name, 100),
      isDefault: false,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    return ref.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/expenseCategories/${ref.id}`);
  }
}

export async function deleteExpenseCategory(uid: string, id: string): Promise<void> {
  const ref = shopDoc(uid, 'expenseCategories', id);
  try {
    await deleteDoc(ref);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/expenseCategories/${id}`);
  }
}

// ------------------------------------------------------------------
// Expense Management
// ------------------------------------------------------------------
export async function createExpense(
  uid: string,
  input: {
    title: string;
    categoryId: string;
    categoryName: string;
    amount: number;
    expenseDate: string;
    paymentMethod: PaymentMethod;
    notes: string;
  }
): Promise<string> {
  if (input.amount <= 0) throw new Error('Expense amount must be greater than zero.');
  const ref = doc(shopCol(uid, 'expenses'));
  try {
    const expenseAmount = roundMoneyUp(input.amount);
    const expenseTitle = clip(input.title, 150);
    const expenseCategoryName = clip(input.categoryName, 100);
    const expenseNotes = clip(input.notes, 500);

    const batch = writeBatch(db);
    batch.set(ref, {
      ownerUid: uid,
      title: expenseTitle,
      categoryId: clip(input.categoryId, 128),
      categoryName: expenseCategoryName,
      amount: expenseAmount,
      expenseDate: input.expenseDate,
      paymentMethod: input.paymentMethod,
      notes: expenseNotes,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    const logRef = doc(shopCol(uid, 'auditLogs'));
    batch.set(logRef, {
      ownerUid: uid,
      action: 'CREATE_EXPENSE',
      entityType: 'expense',
      entityId: ref.id,
      summary: clip(`Recorded expense "${input.title}" (${input.categoryName}): PKR ${expenseAmount}`, 400),
      createdAt: serverTimestamp(),
    });
    await batch.commit();

    void notifyDiscordTransaction(uid, {
      type: 'expense',
      dedupeId: ref.id,
      expenseId: ref.id,
      expenseDate: input.expenseDate,
      title: expenseTitle,
      categoryName: expenseCategoryName,
      amount: expenseAmount,
      paymentMethod: input.paymentMethod,
      notes: expenseNotes,
    });

    enqueueSheetsBackgroundTask({
      dedupeId: ref.id,
      shopId: uid,
      entityType: 'expense',
      entityId: ref.id,
      action: 'CREATE_EXPENSE',
      summary: clip(`Expense "${expenseTitle}"`, 180),
      targetSheets: ['Expenses', 'Daily Summary', 'Monthly Summary'],
      affectedDates: [input.expenseDate],
    });

    return ref.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/expenses/${ref.id}`);
  }
}

export async function updateExpense(
  uid: string,
  expenseId: string,
    input: {
      title: string;
      categoryId: string;
      categoryName: string;
      amount: number;
      expenseDate: string;
      paymentMethod: PaymentMethod;
      notes: string;
    },
    options?: { previousExpenseDate?: string }
  ): Promise<void> {
    if (input.amount <= 0) throw new Error('Expense amount must be greater than zero.');
    const ref = shopDoc(uid, 'expenses', expenseId);
    try {
      const expenseAmount = roundMoneyUp(input.amount);
      const batch = writeBatch(db);
      batch.update(ref, {
        title: clip(input.title, 150),
        categoryId: clip(input.categoryId, 128),
        categoryName: clip(input.categoryName, 100),
        amount: expenseAmount,
        expenseDate: input.expenseDate,
        paymentMethod: input.paymentMethod,
        notes: clip(input.notes, 500),
        updatedAt: serverTimestamp(),
      });
      const logRef = doc(shopCol(uid, 'auditLogs'));
      batch.set(logRef, {
        ownerUid: uid,
        action: 'UPDATE_EXPENSE',
        entityType: 'expense',
        entityId: expenseId,
        summary: clip(`Updated expense "${input.title}": PKR ${expenseAmount}`, 400),
        createdAt: serverTimestamp(),
      });
      await batch.commit();
      const affectedDates = Array.from(
        new Set([input.expenseDate, ...(options?.previousExpenseDate ? [options.previousExpenseDate] : [])])
      );
      enqueueSheetsBackgroundTask({
        dedupeId: `${expenseId}:update:${Date.now()}`,
        shopId: uid,
        entityType: 'expense',
        entityId: expenseId,
        action: 'UPDATE_EXPENSE',
        summary: clip(`Updated expense "${input.title}"`, 180),
        targetSheets: ['Expenses', 'Daily Summary', 'Monthly Summary'],
        affectedDates,
      });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/expenses/${expenseId}`);
  }
}

export async function deleteExpense(uid: string, expense: Expense): Promise<void> {
  const ref = shopDoc(uid, 'expenses', expense.id);
  try {
    const batch = writeBatch(db);
    batch.delete(ref);
    const logRef = doc(shopCol(uid, 'auditLogs'));
    batch.set(logRef, {
      ownerUid: uid,
      action: 'DELETE_EXPENSE',
      entityType: 'expense',
      entityId: expense.id,
      summary: clip(`Deleted expense "${expense.title}" (PKR ${expense.amount})`, 400),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
    enqueueSheetsBackgroundTask({
      dedupeId: `${expense.id}:delete`,
      shopId: uid,
      entityType: 'expense',
      entityId: expense.id,
      action: 'DELETE_EXPENSE',
      summary: clip(`Deleted expense "${expense.title}"`, 180),
      targetSheets: ['Expenses', 'Daily Summary', 'Monthly Summary'],
      affectedDates: [expense.expenseDate],
      deletedIds: { Expenses: [expense.id] },
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/expenses/${expense.id}`);
  }
}
