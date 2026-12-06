import {
  deleteDoc,
  doc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { Brand } from '../types/shop';
import { findExactBrandMatch } from '../utils/brands';
import {
  isImportedCategoryName,
  normalizeCategoryKey,
  resolveCanonicalCategoryName,
} from '../utils/packaging';
import { sanitizeBrandCategoryIds } from './catalogBackfillService';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import { scheduleCatalogProjectionSync } from './catalogProjectionService';
import { clip, shopCol, shopDoc } from './shopBase';

export async function createCategory(uid: string, name: string, description: string): Promise<string> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Category name is required.');
  }
  if (isImportedCategoryName(trimmed)) {
    throw new Error(
      '"Imported Products" is handled via the Product Origin (Local / Imported) field instead of a separate category.'
    );
  }

  const canonicalName = resolveCanonicalCategoryName(trimmed);
  const canonicalKey = normalizeCategoryKey(canonicalName);

  try {
    const snap = await getDocs(query(shopCol(uid, 'categories'), where('ownerUid', '==', uid)));
    const existingMatch = snap.docs.find((d) => {
      const existingName = String(d.data()?.name || '');
      return (
        normalizeCategoryKey(resolveCanonicalCategoryName(existingName)) === canonicalKey ||
        normalizeCategoryKey(existingName) === normalizeCategoryKey(trimmed)
      );
    });
    if (existingMatch) {
      const existingName = String(existingMatch.data()?.name || canonicalName);
      throw new Error(`Category "${existingName}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/categories`);
  }

  const ref = doc(shopCol(uid, 'categories'));
  try {
    await setDoc(ref, {
      ownerUid: uid,
      name: clip(canonicalName, 100),
      description: clip(description, 300),
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `cat_${ref.id}`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `cat_${ref.id}`,
      action: 'CREATE_CATEGORY',
      summary: clip(`Category "${canonicalName}"`, 180),
      targetSheets: ['Categories & Brands'],
    });
    return ref.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/categories/${ref.id}`);
  }
}

export async function updateCategory(uid: string, id: string, name: string, description: string): Promise<void> {
  const trimmed = name.trim();
  if (!trimmed) {
    throw new Error('Category name is required.');
  }
  if (isImportedCategoryName(trimmed)) {
    throw new Error(
      '"Imported Products" is handled via the Product Origin (Local / Imported) field instead of a separate category.'
    );
  }

  const canonicalName = resolveCanonicalCategoryName(trimmed);
  const canonicalKey = normalizeCategoryKey(canonicalName);

  try {
    const snap = await getDocs(query(shopCol(uid, 'categories'), where('ownerUid', '==', uid)));
    const duplicate = snap.docs.find((d) => {
      if (d.id === id) return false;
      const existingName = String(d.data()?.name || '');
      return normalizeCategoryKey(resolveCanonicalCategoryName(existingName)) === canonicalKey;
    });
    if (duplicate) {
      const existingName = String(duplicate.data()?.name || canonicalName);
      throw new Error(`Another category named "${existingName}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/categories`);
  }

  const ref = shopDoc(uid, 'categories', id);
  try {
    await updateDoc(ref, {
      name: clip(canonicalName, 100),
      description: clip(description, 300),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `cat_${id}:update:${Date.now()}`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `cat_${id}`,
      action: 'UPDATE_CATEGORY',
      summary: clip(`Updated category "${canonicalName}"`, 180),
      targetSheets: ['Categories & Brands'],
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/categories/${id}`);
  }
}

export async function deleteCategory(uid: string, id: string): Promise<void> {
  const ref = shopDoc(uid, 'categories', id);
  try {
    await deleteDoc(ref);
    enqueueSheetsBackgroundTask({
      dedupeId: `cat_${id}:delete`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `cat_${id}`,
      action: 'DELETE_CATEGORY',
      summary: 'Deleted category',
      targetSheets: ['Categories & Brands'],
      deletedIds: { 'Categories & Brands': [`cat_${id}`] },
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/categories/${id}`);
  }
}

export type BrandInput =
  | string
  | {
      name: string;
      categoryIds?: string[];
      isActive?: boolean;
    };

export async function createBrand(uid: string, input: BrandInput): Promise<string> {
  const rawName = typeof input === 'string' ? input : input.name;
  const trimmed = rawName.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    throw new Error('Brand name is required.');
  }

  try {
    const snap = await getDocs(query(shopCol(uid, 'brands'), where('ownerUid', '==', uid)));
    const existingBrands: Brand[] = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<Brand, 'id'>),
    }));
    const duplicate = findExactBrandMatch(trimmed, existingBrands);
    if (duplicate) {
      throw new Error(`Brand "${duplicate.name}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/brands`);
  }

  const categoryIds = typeof input === 'string' ? [] : sanitizeBrandCategoryIds(input.categoryIds);
  const isActive = typeof input === 'string' ? true : input.isActive !== false;

  const ref = doc(shopCol(uid, 'brands'));
  try {
    await setDoc(ref, {
      ownerUid: uid,
      name: clip(trimmed, 100),
      categoryIds,
      isActive,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `brand_${ref.id}`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `brand_${ref.id}`,
      action: 'CREATE_BRAND',
      summary: clip(`Brand "${trimmed}"`, 180),
      targetSheets: ['Categories & Brands'],
    });
    return ref.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/brands/${ref.id}`);
  }
}

export async function updateBrand(uid: string, id: string, input: BrandInput): Promise<void> {
  const rawName = typeof input === 'string' ? input : input.name;
  const trimmed = rawName.trim().replace(/\s+/g, ' ');
  if (!trimmed) {
    throw new Error('Brand name is required.');
  }

  let existingBrands: Brand[] = [];
  try {
    const snap = await getDocs(query(shopCol(uid, 'brands'), where('ownerUid', '==', uid)));
    existingBrands = snap.docs.map((d) => ({
      id: d.id,
      ...(d.data() as Omit<Brand, 'id'>),
    }));
    const duplicate = findExactBrandMatch(trimmed, existingBrands, id);
    if (duplicate) {
      throw new Error(`Another brand named "${duplicate.name}" already exists.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/brands`);
  }

  const currentBrand = existingBrands.find((b) => b.id === id);
  const clippedName = clip(trimmed, 100);
  const nameChanged = Boolean(currentBrand && currentBrand.name !== clippedName);

  const updatePayload: Record<string, unknown> = {
    name: clippedName,
    updatedAt: serverTimestamp(),
  };
  if (typeof input !== 'string') {
    if (input.categoryIds !== undefined) {
      updatePayload.categoryIds = sanitizeBrandCategoryIds(input.categoryIds);
    }
    if (input.isActive !== undefined) {
      updatePayload.isActive = Boolean(input.isActive);
    }
  }

  const ref = shopDoc(uid, 'brands', id);
  try {
    await updateDoc(ref, updatePayload);
    enqueueSheetsBackgroundTask({
      dedupeId: `brand_${id}:update:${Date.now()}`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `brand_${id}`,
      action: 'UPDATE_BRAND',
      summary: clip(`Updated brand "${clippedName}"`, 180),
      targetSheets: nameChanged ? ['Categories & Brands', 'Products', 'Inventory'] : ['Categories & Brands'],
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/brands/${id}`);
  }

  if (nameChanged) {
    try {
      const prodSnap = await getDocs(
        query(shopCol(uid, 'products'), where('ownerUid', '==', uid), where('brandId', '==', id))
      );
      if (!prodSnap.empty) {
        const CHUNK_SIZE = 400;
        for (let i = 0; i < prodSnap.docs.length; i += CHUNK_SIZE) {
          const batch = writeBatch(db);
          const chunk = prodSnap.docs.slice(i, i + CHUNK_SIZE);
          for (const prodDoc of chunk) {
            batch.update(prodDoc.ref, {
              brandName: clippedName,
              updatedAt: serverTimestamp(),
            });
          }
          await batch.commit();
        }
        scheduleCatalogProjectionSync(
          uid,
          prodSnap.docs.map((d) => d.id)
        );
      }
      const tplSnap = await getDocs(
        query(shopCol(uid, 'productTemplates'), where('ownerUid', '==', uid), where('brandId', '==', id))
      );
      if (!tplSnap.empty) {
        const CHUNK_SIZE = 400;
        for (let i = 0; i < tplSnap.docs.length; i += CHUNK_SIZE) {
          const batch = writeBatch(db);
          const chunk = tplSnap.docs.slice(i, i + CHUNK_SIZE);
          for (const tplDoc of chunk) {
            batch.update(tplDoc.ref, {
              brandName: clippedName,
              updatedAt: serverTimestamp(),
            });
          }
          await batch.commit();
        }
      }
    } catch (err) {
      console.warn('Brand rename product sync skipped:', err);
    }
  }
}

export async function toggleBrandStatus(uid: string, id: string, isActive: boolean): Promise<void> {
  const ref = shopDoc(uid, 'brands', id);
  try {
    await updateDoc(ref, {
      isActive: Boolean(isActive),
      updatedAt: serverTimestamp(),
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `brand_${id}:toggle:${Date.now()}`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `brand_${id}`,
      action: 'UPDATE_BRAND',
      summary: 'Updated brand status',
      targetSheets: ['Categories & Brands'],
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/brands/${id}`);
  }
}

export async function deleteBrand(uid: string, id: string): Promise<void> {
  const ref = shopDoc(uid, 'brands', id);
  try {
    await deleteDoc(ref);
    enqueueSheetsBackgroundTask({
      dedupeId: `brand_${id}:delete`,
      shopId: uid,
      entityType: 'category_brand',
      entityId: `brand_${id}`,
      action: 'DELETE_BRAND',
      summary: 'Deleted brand',
      targetSheets: ['Categories & Brands'],
      deletedIds: { 'Categories & Brands': [`brand_${id}`] },
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/brands/${id}`);
  }
}
