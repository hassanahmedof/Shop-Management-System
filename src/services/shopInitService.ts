import type { User } from 'firebase/auth';
import {
  doc,
  getDoc,
  serverTimestamp,
  setDoc,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type { ShopSettings } from '../types/shop';
import { getKarachiDateIso } from '../utils/formatters';
import { recordPerfMetric, startPerfTimer } from '../utils/perfMonitor';
import {
  buildProductTemplateWritePayload,
  DEFAULT_BRANDS,
  DEFAULT_CATEGORIES,
} from './catalogBackfillService';
import {
  clip,
  shopCol,
  shopDoc,
  STOREFRONT_META_SIG_PREFIX,
  withOfflineRetry,
} from './shopBase';

const DEFAULT_EXPENSE_CATEGORIES: Array<{ id: string; name: string }> = [
  { id: 'exp_rent', name: 'Shop Rent' },
  { id: 'exp_electricity', name: 'Electricity' },
  { id: 'exp_water', name: 'Water' },
  { id: 'exp_internet', name: 'Internet' },
  { id: 'exp_salaries', name: 'Salaries' },
  { id: 'exp_transport', name: 'Transportation' },
  { id: 'exp_delivery', name: 'Delivery' },
  { id: 'exp_packaging', name: 'Packaging' },
  { id: 'exp_maintenance', name: 'Maintenance' },
  { id: 'exp_other', name: 'Other Expenses' },
];

const SHOP_INIT_CACHE_PREFIX = 'cm_shop_init_verified_v1_';
export const SHOP_INIT_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

function getShopInitCacheKey(uid: string, shopId: string): string {
  return `${SHOP_INIT_CACHE_PREFIX}${uid}_${shopId}`;
}

function isShopInitVerifiedCached(uid: string, shopId: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(getShopInitCacheKey(uid, shopId));
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { verifiedAt?: number } | null;
    const verifiedAt = Number(parsed?.verifiedAt || 0);
    if (!Number.isFinite(verifiedAt) || verifiedAt <= 0) return false;
    return Date.now() - verifiedAt < SHOP_INIT_CACHE_TTL_MS;
  } catch {
    return false;
  }
}

function markShopInitVerifiedCached(uid: string, shopId: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    localStorage.setItem(
      getShopInitCacheKey(uid, shopId),
      JSON.stringify({ verifiedAt: Date.now() })
    );
  } catch {
    // Ignore storage errors
  }
}

export function resetShopInitializationCache(uid?: string, shopId?: string): void {
  try {
    if (typeof localStorage === 'undefined') return;
    if (uid && shopId) {
      localStorage.removeItem(getShopInitCacheKey(uid, shopId));
      return;
    }
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k && k.startsWith(SHOP_INIT_CACHE_PREFIX)) {
        if (!uid || k.startsWith(`${SHOP_INIT_CACHE_PREFIX}${uid}_`)) {
          keysToRemove.push(k);
        }
      }
    }
    for (const k of keysToRemove) {
      localStorage.removeItem(k);
    }
  } catch {
    // Ignore storage errors
  }
}

/**
 * Ensures the user profile, root shop workspace, general settings, and default
 * catalog/expense categories exist on first login.
 * Never seeds fake sales, fake purchases, or fake products.
 */
export async function ensureShopInitialized(
  user: User,
  ownerProof?: string,
  verifiedEmail?: string,
  options?: { shopName?: string; ownerName?: string; shopId?: string; forceVerify?: boolean }
): Promise<void> {
  const stopInitTimer = startPerfTimer();
  const uid = user.uid;
  const targetShopId = options?.shopId || uid;
  const isAddedAdmin = targetShopId !== uid;
  const displayName = clip(
    options?.ownerName || user.displayName || user.email?.split('@')[0] || (isAddedAdmin ? 'Shop Admin' : 'Shop Owner'),
    120
  );
  const initialShopName = clip(options?.shopName || 'CareMart Hygiene & Baby Care', 150);
  const email = clip((verifiedEmail || user.email || '').trim().toLowerCase(), 200);

  if (!email) {
    throw new Error('Access Denied. Verified email address is required.');
  }

  const bypassCache = Boolean(options?.forceVerify || options?.shopName || options?.ownerName);
  if (!bypassCache && isShopInitVerifiedCached(uid, targetShopId)) {
    recordPerfMetric(
      'startup',
      'ensure_shop_initialized',
      stopInitTimer(),
      { cacheHit: true, isAddedAdmin },
      { docsRead: 0, docsWritten: 0 }
    );
    return;
  }

  let docsRead = 0;
  let docsWritten = 0;

  if (!isAddedAdmin) {
    const setupRef = doc(db, 'appState', 'ownerSetup');
    const adminRef = doc(db, 'admins', uid);

    let setupExists = false;
    let setupOwnerUid = '';
    try {
      docsRead += 1;
      const setupSnap = await withOfflineRetry(() => getDoc(setupRef));
      setupExists = setupSnap.exists();
      if (setupExists) {
        setupOwnerUid = String(setupSnap.data()?.ownerUid || '');
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, 'appState/ownerSetup');
    }

    if (setupExists && setupOwnerUid && setupOwnerUid !== uid) {
      throw new Error('An Owner/Admin account is already configured for this shop.');
    }

    let adminExists = false;
    try {
      docsRead += 1;
      const adminSnap = await withOfflineRetry(() => getDoc(adminRef));
      adminExists = adminSnap.exists();
    } catch (err) {
      handleFirestoreError(err, OperationType.GET, `admins/${uid}`);
    }

    if (!setupExists || !adminExists) {
      if (!adminExists && !ownerProof) {
        throw new Error('Access Denied. Server Owner authorization proof is required.');
      }
      try {
        await withOfflineRetry(async () => {
          const batch = writeBatch(db);
          if (!setupExists) {
            batch.set(setupRef, {
              ownerUid: uid,
              initialized: true,
              createdAt: serverTimestamp(),
            });
          }
          if (!adminExists) {
            batch.set(adminRef, {
              uid,
              email,
              role: 'owner',
              ownerProof,
              createdAt: serverTimestamp(),
              updatedAt: serverTimestamp(),
            });
          }
          await batch.commit();
        });
      } catch (err) {
        handleFirestoreError(
          err,
          OperationType.CREATE,
          !setupExists ? 'appState/ownerSetup' : `admins/${uid}`
        );
      }
    }
  }

  const userRef = doc(db, 'users', uid);
  let userExists = false;
  try {
    docsRead += 1;
    const userSnap = await withOfflineRetry(() => getDoc(userRef));
    userExists = userSnap.exists();
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `users/${uid}`);
  }
  if (!userExists) {
    try {
      docsWritten += 1;
      await setDoc(userRef, {
        uid,
        displayName,
        email,
        role: isAddedAdmin ? 'admin' : 'owner',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `users/${uid}`);
    }
  }

  if (isAddedAdmin) {
    markShopInitVerifiedCached(uid, targetShopId);
    recordPerfMetric(
      'startup',
      'ensure_shop_initialized',
      stopInitTimer(),
      { cacheHit: false, isAddedAdmin: true },
      { docsRead, docsWritten }
    );
    return;
  }

  const rootShopRef = doc(db, 'shops', uid);
  let shopAlreadyExists = false;
  try {
    docsRead += 1;
    const shopSnap = await withOfflineRetry(() => getDoc(rootShopRef));
    shopAlreadyExists = shopSnap.exists();
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `shops/${uid}`);
  }
  if (!shopAlreadyExists) {
    try {
      docsWritten += 1;
      await setDoc(rootShopRef, {
        ownerUid: uid,
        shopName: initialShopName,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    } catch (err) {
      handleFirestoreError(err, OperationType.CREATE, `shops/${uid}`);
    }
  }

  const settingsRef = shopDoc(uid, 'settings', 'general');
  let settingsExists = false;
  try {
    docsRead += 1;
    const settingsSnap = await withOfflineRetry(() => getDoc(settingsRef));
    settingsExists = settingsSnap.exists();
  } catch (err) {
    handleFirestoreError(err, OperationType.GET, `shops/${uid}/settings/general`);
  }
  if (!settingsExists) {
    try {
      const batch = writeBatch(db);
      batch.set(settingsRef, {
        ownerUid: uid,
        shopName: initialShopName,
        ownerName: displayName,
        phone: '',
        address: '',
        currency: 'PKR',
        timezone: 'Asia/Karachi',
        dateFormat: 'DD-MM-YYYY',
        language: 'English',
        expiryAlertDays: 30,
        autoBackupEnabled: true,
        lastBackupAt: '',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });

      batch.set(shopDoc(uid, 'storefront', 'meta'), {
        ownerUid: uid,
        shopName: initialShopName,
        phone: '',
        address: '',
        currency: 'PKR',
        updatedAt: serverTimestamp(),
      });

      for (const cat of DEFAULT_CATEGORIES) {
        batch.set(shopDoc(uid, 'categories', cat.id), {
          ownerUid: uid,
          name: cat.name,
          description: cat.description,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      for (const expCat of DEFAULT_EXPENSE_CATEGORIES) {
        batch.set(shopDoc(uid, 'expenseCategories', expCat.id), {
          ownerUid: uid,
          name: expCat.name,
          isDefault: true,
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        });
      }

      await batch.commit();

      // Chunk brand writes (<= 350 ops/batch) to stay safely under Firestore's 500-write batch limit
      for (let i = 0; i < DEFAULT_BRANDS.length; i += 350) {
        const brandBatch = writeBatch(db);
        const brandChunk = DEFAULT_BRANDS.slice(i, i + 350);
        for (const brand of brandChunk) {
          brandBatch.set(shopDoc(uid, 'brands', brand.id), {
            ownerUid: uid,
            name: clip(brand.name, 100),
            categoryIds: brand.categoryIds.slice(0, 25),
            isActive: true,
            createdAt: serverTimestamp(),
            updatedAt: serverTimestamp(),
          });
        }
        await brandBatch.commit();
      }

      // Seed default product suggestion catalog right after base workspace entities
      const { DEFAULT_PRODUCT_TEMPLATES } = await import('../utils/productTemplates');
      const templateChunks: (typeof DEFAULT_PRODUCT_TEMPLATES)[] = [];
      for (let i = 0; i < DEFAULT_PRODUCT_TEMPLATES.length; i += 350) {
        templateChunks.push(DEFAULT_PRODUCT_TEMPLATES.slice(i, i + 350));
      }
      const catNameById = new Map(DEFAULT_CATEGORIES.map((c) => [c.id, c.name]));
      const brandNameById = new Map(DEFAULT_BRANDS.map((b) => [b.id, b.name]));
      for (const chunk of templateChunks) {
        const tplBatch = writeBatch(db);
        for (const tpl of chunk) {
          tplBatch.set(
            shopDoc(uid, 'productTemplates', tpl.id),
            buildProductTemplateWritePayload(uid, {
              ...tpl,
              categoryName: catNameById.get(tpl.categoryId) || 'Other Products',
              brandName: brandNameById.get(tpl.brandId) || 'Generic',
              isActive: true,
              isCustom: false,
            })
          );
        }
        await tplBatch.commit();
      }
    } catch (err) {
      handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/settings/general`);
    }
  }

  markShopInitVerifiedCached(uid, targetShopId);
  recordPerfMetric(
    'startup',
    'ensure_shop_initialized',
    stopInitTimer(),
    { cacheHit: false, isAddedAdmin: false },
    { docsRead, docsWritten }
  );
}

// ------------------------------------------------------------------
// Settings & Backups
// ------------------------------------------------------------------
export async function updateShopSettings(
  uid: string,
  input: Pick<ShopSettings, 'shopName' | 'ownerName' | 'phone' | 'address' | 'expiryAlertDays' | 'autoBackupEnabled'>
): Promise<void> {
  const ref = shopDoc(uid, 'settings', 'general');
  try {
    const batch = writeBatch(db);
    batch.update(ref, {
      shopName: clip(input.shopName, 150),
      ownerName: clip(input.ownerName, 120),
      phone: clip(input.phone, 40),
      address: clip(input.address, 300),
      expiryAlertDays: Math.min(365, Math.max(1, Number(input.expiryAlertDays) || 30)),
      autoBackupEnabled: Boolean(input.autoBackupEnabled),
      updatedAt: serverTimestamp(),
    });
    batch.update(doc(db, 'shops', uid), {
      shopName: clip(input.shopName, 150),
      updatedAt: serverTimestamp(),
    });
    batch.set(shopDoc(uid, 'storefront', 'meta'), {
      ownerUid: uid,
      shopName: clip(input.shopName, 150),
      phone: clip(input.phone, 40),
      address: clip(input.address, 300),
      currency: 'PKR',
      updatedAt: serverTimestamp(),
    });
    const logRef = doc(shopCol(uid, 'auditLogs'));
    batch.set(logRef, {
      ownerUid: uid,
      action: 'UPDATE_SETTINGS',
      entityType: 'settings',
      entityId: 'general',
      summary: clip(`Updated shop settings (${input.shopName})`, 400),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
    try {
      if (typeof localStorage !== 'undefined') {
        localStorage.setItem(
          `${STOREFRONT_META_SIG_PREFIX}${uid}`,
          JSON.stringify({
            ownerUid: uid,
            shopName: clip(input.shopName, 150) || 'CareMart Shop',
            phone: clip(input.phone, 40),
            address: clip(input.address, 300),
            currency: 'PKR',
          })
        );
      }
    } catch {
      // Ignore storage errors
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/settings/general`);
  }
}

export async function recordBackupSnapshot(
  uid: string,
  backupType: 'automatic' | 'manual',
  recordCount: number,
  notes: string
): Promise<void> {
  const backupRef = doc(shopCol(uid, 'backups'));
  const settingsRef = shopDoc(uid, 'settings', 'general');
  const nowIso = getKarachiDateIso();

  try {
    const batch = writeBatch(db);
    batch.set(backupRef, {
      ownerUid: uid,
      backupType,
      recordCount,
      notes: clip(notes, 300),
      createdAt: serverTimestamp(),
    });
    batch.update(settingsRef, {
      lastBackupAt: nowIso,
      updatedAt: serverTimestamp(),
    });
    await batch.commit();
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `shops/${uid}/backups/${backupRef.id}`);
  }
}

export async function recordOwnerLoginAudit(
  shopId: string,
  emailOrUsername: string,
  actorUid?: string
): Promise<void> {
  const logRef = doc(shopCol(shopId, 'auditLogs'));
  await setDoc(logRef, {
    ownerUid: shopId,
    action: 'OWNER_LOGIN',
    entityType: 'auth',
    entityId: clip(actorUid || shopId, 128),
    summary: clip(`Owner/Admin signed in (${emailOrUsername || 'Admin account'})`, 400),
    createdAt: serverTimestamp(),
  });
}
