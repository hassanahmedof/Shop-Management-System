import {
  collection,
  doc,
  serverTimestamp,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../lib/firebase';
import type { Product } from '../types/shop';
import { isQuotaExhaustedError } from '../utils/userErrorMessage';

export const STOREFRONT_META_SIG_PREFIX = 'cm_storefront_meta_sig_v1_';

export function clip(val: string | undefined | null, maxLen: number): string {
  return (val || '').trim().slice(0, maxLen);
}

export function shopCol(uid: string, name: string) {
  return collection(db, 'shops', uid, name);
}

export function shopDoc(uid: string, name: string, id: string) {
  return doc(db, 'shops', uid, name, id);
}

export function isFirestorePermissionDenied(err: unknown): boolean {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : String(err || '');
  return (
    code === 'permission-denied' ||
    msg.includes('Missing or insufficient permissions') ||
    msg.includes('PERMISSION_DENIED')
  );
}

export async function healLegacyProductsActiveStatus(
  uid: string,
  productIds: string[]
): Promise<boolean> {
  const uniqueIds = Array.from(new Set(productIds.filter(Boolean)));
  if (uniqueIds.length === 0) return false;
  try {
    const CHUNK_SIZE = 350;
    for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
      const batch = writeBatch(db);
      const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
      for (const pid of chunk) {
        batch.update(shopDoc(uid, 'products', pid), {
          isActive: true,
          updatedAt: serverTimestamp(),
        });
      }
      await batch.commit();
    }
    return true;
  } catch (err) {
    console.warn('Legacy product isActive heal skipped:', err);
    return false;
  }
}

export async function ensureProductsActiveStatus(
  uid: string,
  existingProducts: Product[]
): Promise<void> {
  const missingIds = existingProducts
    .filter((p) => p.isActive === undefined)
    .map((p) => p.id);
  if (missingIds.length === 0) return;
  await healLegacyProductsActiveStatus(uid, missingIds);
}

export async function runTxWithLegacyProductActiveHeal<T>(
  uid: string,
  getMissingActiveProductIds: () => string[],
  executeTx: () => Promise<T>
): Promise<T> {
  try {
    return await executeTx();
  } catch (err) {
    const missingIds = getMissingActiveProductIds();
    if (isFirestorePermissionDenied(err) && missingIds.length > 0) {
      const healed = await healLegacyProductsActiveStatus(uid, missingIds);
      if (healed) {
        return await executeTx();
      }
    }
    throw err;
  }
}

export function generateTxnNumber(prefix: string): string {
  const now = new Date();
  const y = now.getFullYear().toString().slice(-2);
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `${prefix}-${y}${m}${d}-${rand}`;
}

export async function withOfflineRetry<T>(fn: () => Promise<T>, retries = 2): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (isQuotaExhaustedError(err)) {
        throw err;
      }
      const msg = err instanceof Error ? err.message.toLowerCase() : String(err).toLowerCase();
      const code =
        typeof err === 'object' && err !== null && 'code' in err ? String((err as { code: unknown }).code) : '';
      const isTransient =
        msg.includes('offline') ||
        msg.includes('unavailable') ||
        msg.includes('connection failed') ||
        code === 'unavailable';
      if (!isTransient || attempt === retries) {
        throw err;
      }
      await new Promise((resolve) => setTimeout(resolve, 750 * (attempt + 1)));
    }
  }
  throw lastErr;
}
