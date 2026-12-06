import {
  deleteDoc,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { Supplier } from '../types/shop';
import { roundMoney } from '../utils/formatters';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { clip, shopCol, shopDoc } from './shopBase';

function normalizeSupplierNameKey(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

function validateOptionalSupplierEmail(email?: string): string {
  const trimmed = (email || '').trim();
  if (trimmed && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
    throw new Error('Enter a valid supplier email address.');
  }
  return clip(trimmed, 200);
}

export async function createSupplier(
  uid: string,
  input: { name: string; phone: string; address: string; email?: string; notes: string }
): Promise<string> {
  const trimmedName = input.name.trim().replace(/\s+/g, ' ');
  if (!trimmedName) {
    throw new Error('Supplier name is required.');
  }
  const clippedName = clip(trimmedName, 150);
  const clippedEmail = validateOptionalSupplierEmail(input.email);

  try {
    const snap = await getDocs(query(shopCol(uid, 'suppliers'), where('ownerUid', '==', uid)));
    const existingSuppliers: Supplier[] = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<Supplier, 'id'>),
    }));
    const targetKey = normalizeSupplierNameKey(clippedName);
    const duplicate = existingSuppliers.find(
      (s) => normalizeSupplierNameKey(s.name || '') === targetKey
    );
    if (duplicate) {
      throw new Error(`Supplier "${duplicate.name}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/suppliers`);
  }

  const ref = doc(shopCol(uid, 'suppliers'));
  try {
    await setDoc(ref, {
      ownerUid: uid,
      name: clippedName,
      phone: clip((input.phone || '').trim(), 40),
      address: clip((input.address || '').trim(), 300),
      ...(clippedEmail ? { email: clippedEmail } : {}),
      totalPurchased: 0,
      totalPaid: 0,
      outstandingBalance: 0,
      notes: clip((input.notes || '').trim(), 500),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: ref.id,
      shopId: uid,
      entityType: 'supplier',
      entityId: ref.id,
      action: 'CREATE_SUPPLIER',
      summary: clip(`Supplier "${clippedName}"`, 180),
      targetSheets: ['Suppliers'],
    });
    return ref.id;
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    const msg = err instanceof Error ? err.message : String(err || '');
    if (
      clippedEmail &&
      (code === 'permission-denied' || msg.includes('Missing or insufficient permissions'))
    ) {
      throw new Error(
        'Cannot save supplier email because the updated firestore.rules have not been deployed to Firebase yet. Deploy firestore.rules in Firebase Console, or leave Email blank to save supplier details.'
      );
    }
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/suppliers/${ref.id}`);
  }
}

export async function updateSupplier(
  uid: string,
  id: string,
  input: { name: string; phone: string; address: string; email?: string; notes: string }
): Promise<void> {
  if (!id) {
    throw new Error('Invalid supplier ID.');
  }
  const trimmedName = input.name.trim().replace(/\s+/g, ' ');
  if (!trimmedName) {
    throw new Error('Supplier name is required.');
  }
  const clippedName = clip(trimmedName, 150);
  const clippedEmail = validateOptionalSupplierEmail(input.email);

  let existingSuppliers: Supplier[] = [];
  try {
    const snap = await getDocs(query(shopCol(uid, 'suppliers'), where('ownerUid', '==', uid)));
    existingSuppliers = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<Supplier, 'id'>),
    }));
    const targetKey = normalizeSupplierNameKey(clippedName);
    const duplicate = existingSuppliers.find(
      (s) => s.id !== id && normalizeSupplierNameKey(s.name || '') === targetKey
    );
    if (duplicate) {
      throw new Error(`Another supplier named "${duplicate.name}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/suppliers`);
  }

  const ref = shopDoc(uid, 'suppliers', id);
  let currentSupplier = existingSuppliers.find((s) => s.id === id);
  if (!currentSupplier) {
    try {
      const supSnap = await getDoc(ref);
      if (!supSnap.exists()) {
        throw new Error('Supplier record not found.');
      }
      currentSupplier = {
        id: supSnap.id,
        ...(supSnap.data() as Omit<Supplier, 'id'>),
      };
    } catch (err) {
      if (err instanceof Error && err.message === 'Supplier record not found.') {
        throw err;
      }
      handleFirestoreError(err, OperationType.GET, `shops/${uid}/suppliers/${id}`);
    }
  }

  const nameChanged = Boolean(currentSupplier && currentSupplier.name !== clippedName);
  const hasExistingEmailField = Boolean(
    currentSupplier && Object.prototype.hasOwnProperty.call(currentSupplier, 'email') && currentSupplier.email !== undefined
  );
  const includeEmailField = clippedEmail !== '' || hasExistingEmailField;

  try {
    await updateDoc(ref, {
      name: clippedName,
      phone: clip((input.phone || '').trim(), 40),
      address: clip((input.address || '').trim(), 300),
      ...(includeEmailField ? { email: clippedEmail } : {}),
      notes: clip((input.notes || '').trim(), 500),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `${id}:update:${Date.now()}`,
      shopId: uid,
      entityType: 'supplier',
      entityId: id,
      action: 'UPDATE_SUPPLIER',
      summary: clip(`Updated supplier "${clippedName}"`, 180),
      targetSheets: nameChanged ? ['Suppliers', 'Products'] : ['Suppliers'],
    });
  } catch (err) {
    const code =
      typeof err === 'object' && err !== null && 'code' in err
        ? String((err as { code?: unknown }).code || '')
        : '';
    const msg = err instanceof Error ? err.message : String(err || '');
    if (
      includeEmailField &&
      (code === 'permission-denied' || msg.includes('Missing or insufficient permissions'))
    ) {
      throw new Error(
        'Cannot save supplier email because the updated firestore.rules have not been deployed to Firebase yet. Deploy firestore.rules in Firebase Console, or leave Email blank to save supplier details.'
      );
    }
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/suppliers/${id}`);
  }

  try {
    const logRef = doc(shopCol(uid, 'auditLogs'));
    await setDoc(logRef, {
      ownerUid: uid,
      action: 'SUPPLIER_UPDATE',
      entityType: 'supplier',
      entityId: id,
      summary: clip(`Updated supplier "${clippedName}"`, 400),
      createdAt: serverTimestamp(),
    });
  } catch (err) {
    console.warn('Supplier update audit log skipped:', err);
  }

  if (nameChanged) {
    try {
      const prodSnap = await getDocs(
        query(shopCol(uid, 'products'), where('ownerUid', '==', uid), where('supplierId', '==', id))
      );
      if (!prodSnap.empty) {
        const CHUNK_SIZE = 400;
        for (let i = 0; i < prodSnap.docs.length; i += CHUNK_SIZE) {
          const batch = writeBatch(db);
          const chunk = prodSnap.docs.slice(i, i + CHUNK_SIZE);
          for (const prodDoc of chunk) {
            batch.update(prodDoc.ref, {
              supplierName: clippedName,
              updatedAt: serverTimestamp(),
            });
          }
          await batch.commit();
        }
      }
    } catch (err) {
      console.warn('Supplier rename product sync skipped:', err);
    }
  }
}

export async function deleteSupplier(
  uid: string,
  id: string,
  options?: { hasLinkedRecords?: boolean }
): Promise<void> {
  const ref = shopDoc(uid, 'suppliers', id);
  try {
    const supSnap = await getDoc(ref);
    if (!supSnap.exists()) return;
    const sup = supSnap.data() as Supplier;
    if (
      roundMoney(sup.outstandingBalance || 0) > 0 ||
      roundMoney(sup.totalPurchased || 0) > 0 ||
      roundMoney(sup.totalPaid || 0) > 0
    ) {
      throw new Error(
        `Cannot delete supplier "${sup.name || 'Supplier'}" with recorded purchase history or outstanding balance.`
      );
    }

    if (options?.hasLinkedRecords === true) {
      throw new Error(
        `Cannot delete supplier "${sup.name || 'Supplier'}" because existing products or purchases reference it.`
      );
    }

    const [prodSnap, purchSnap] = await Promise.all([
      getDocs(
        query(
          shopCol(uid, 'products'),
          where('ownerUid', '==', uid),
          where('supplierId', '==', id),
          limit(1)
        )
      ),
      getDocs(
        query(
          shopCol(uid, 'purchases'),
          where('ownerUid', '==', uid),
          where('supplierId', '==', id),
          limit(1)
        )
      ),
    ]);
    if (!prodSnap.empty || !purchSnap.empty) {
      throw new Error(
        `Cannot delete supplier "${sup.name || 'Supplier'}" because existing products or purchases reference it.`
      );
    }

    await deleteDoc(ref);
    enqueueSheetsBackgroundTask({
      dedupeId: `${id}:delete`,
      shopId: uid,
      entityType: 'supplier',
      entityId: id,
      action: 'DELETE_SUPPLIER',
      summary: clip(`Deleted supplier "${sup.name || 'Supplier'}"`, 180),
      targetSheets: ['Suppliers'],
      deletedIds: { Suppliers: [id] },
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Cannot delete supplier')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/suppliers/${id}`);
  }
}
