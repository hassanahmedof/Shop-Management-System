import type { User } from 'firebase/auth';
import {
  doc,
  getDoc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  where,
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

function getShopInitScopeId(): string {
  const dbAny = db as unknown as {
    app?: { options?: { projectId?: unknown } };
    _databaseId?: { projectId?: unknown; database?: unknown };
  } | null;
  const projectId =
    String(dbAny?.app?.options?.projectId || dbAny?._databaseId?.projectId || '').trim() ||
    'default-project';
  const databaseId =
    String(dbAny?._databaseId?.database || '').trim() || '(default)';
  return `${projectId}:${databaseId}`;
}

function getShopInitCacheKey(uid: string, shopId: string): string {
  return `${SHOP_INIT_CACHE_PREFIX}${uid}_${shopId}`;
}

function isShopInitVerifiedCached(uid: string, shopId: string): boolean {
  try {
    if (typeof localStorage === 'undefined') return false;
    const raw = localStorage.getItem(getShopInitCacheKey(uid, shopId));
    if (!raw) return false;
    const parsed = JSON.parse(raw) as { verifiedAt?: number; scope?: string } | null;
    if (parsed?.scope !== getShopInitScopeId()) return false;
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
      JSON.stringify({ verifiedAt: Date.now(), scope: getShopInitScopeId() })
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

function extractErrorCode(err: unknown): string {
  if (typeof err === 'object' && err !== null && 'code' in err) {
    return String((err as { code?: unknown }).code || '').trim();
  }
  return '';
}

function sanitizeErrorMessage(rawMessage: string, secrets: string[]): string {
  let msg = rawMessage || 'Firestore operation failed.';
  for (const secret of secrets) {
    if (secret && secret.length >= 6) {
      msg = msg.split(secret).join('[REDACTED]');
    }
  }
  return msg;
}

function rethrowShopInitFirestoreError(
  err: unknown,
  operationType: OperationType,
  path: string,
  secrets: string[] = []
): never {
  const code = extractErrorCode(err);
  const rawMessage = err instanceof Error ? err.message : String(err || 'Firestore operation failed.');
  const cleanMessage = sanitizeErrorMessage(rawMessage, secrets);
  const formattedMessage =
    code && !cleanMessage.includes(code) ? `[${code}] ${cleanMessage}` : cleanMessage;
  const wrapped = new Error(formattedMessage) as Error & { code?: string };
  if (code) {
    wrapped.code = code;
  }
  try {
    handleFirestoreError(wrapped, operationType, path);
  } catch (handledErr) {
    if (code && handledErr instanceof Error && !(handledErr as Error & { code?: string }).code) {
      (handledErr as Error & { code?: string }).code = code;
    }
    throw handledErr;
  }
}

function assertExistingDocOwnerUid(
  docPath: string,
  data: Record<string, unknown> | undefined,
  expectedOwnerUid: string
): void {
  const docOwnerUid = String(data?.ownerUid || '').trim();
  if (docOwnerUid !== expectedOwnerUid) {
    throw new Error(
      `Cannot initialize shop workspace: existing document at ${docPath} has missing or mismatched ownerUid.`
    );
  }
}

async function getExistingOwnedDocIds(
  uid: string,
  collectionName: string,
  secrets: string[]
): Promise<{ ids: Set<string>; readCount: number }> {
  const path = `shops/${uid}/${collectionName}`;
  try {
    const snap = await withOfflineRetry(() =>
      getDocs(query(shopCol(uid, collectionName), where('ownerUid', '==', uid)))
    );
    const ids = new Set<string>();
    for (const d of snap.docs) {
      ids.add(d.id);
    }
    return { ids, readCount: Math.max(1, snap.docs.length) };
  } catch (err) {
    rethrowShopInitFirestoreError(err, OperationType.LIST, path, secrets);
  }
}

async function commitMissingDocsInChunks<T extends { id: string }>(
  uid: string,
  collectionName: string,
  items: T[],
  buildPayload: (item: T) => Record<string, unknown>,
  secrets: string[]
): Promise<number> {
  if (items.length === 0) return 0;
  const targetPath =
    items.length === 1
      ? `shops/${uid}/${collectionName}/${items[0].id}`
      : `shops/${uid}/${collectionName}`;
  let written = 0;
  try {
    for (let i = 0; i < items.length; i += 350) {
      const chunk = items.slice(i, i + 350);
      const batch = writeBatch(db);
      for (const item of chunk) {
        batch.set(shopDoc(uid, collectionName, item.id), buildPayload(item));
      }
      await batch.commit();
      written += chunk.length;
    }
    return written;
  } catch (err) {
    rethrowShopInitFirestoreError(err, OperationType.CREATE, targetPath, secrets);
  }
}

/**
 * Ensures the user profile, root shop workspace, general settings, and default
 * catalog/expense categories exist on first login.
 * Never seeds fake sales, fake purchases, or fake products, and never overwrites
 * existing workspace documents.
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
  const displayName =
    clip(options?.ownerName, 120) ||
    clip(user.displayName, 120) ||
    clip(user.email?.split('@')[0], 120) ||
    (isAddedAdmin ? 'Shop Admin' : 'Shop Owner');
  const initialShopName = clip(options?.shopName, 150) || 'CareMart Hygiene & Baby Care';
  const email = clip((verifiedEmail || user.email || '').trim().toLowerCase(), 200);
  const secrets = ownerProof ? [ownerProof] : [];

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

    // ownerSetup and admins/{uid} are independent reads; fetch concurrently while preserving validation order.
    const [setupResult, adminResult] = await Promise.all([
      (async () => {
        docsRead += 1;
        try {
          const setupSnap = await withOfflineRetry(() => getDoc(setupRef));
          return { ok: true as const, snap: setupSnap };
        } catch (err) {
          return { ok: false as const, err };
        }
      })(),
      (async () => {
        docsRead += 1;
        try {
          const adminSnap = await withOfflineRetry(() => getDoc(adminRef));
          return { ok: true as const, snap: adminSnap };
        } catch (err) {
          return { ok: false as const, err };
        }
      })(),
    ]);

    if (!setupResult.ok) {
      rethrowShopInitFirestoreError(setupResult.err, OperationType.GET, 'appState/ownerSetup', secrets);
    }
    const setupExists = setupResult.snap.exists();
    const setupOwnerUid = setupExists
      ? String(setupResult.snap.data()?.ownerUid || '').trim()
      : '';

    if (setupExists) {
      if (!setupOwnerUid) {
        throw new Error('Shop owner setup record (appState/ownerSetup) is invalid or missing ownerUid.');
      }
      if (setupOwnerUid !== uid) {
        throw new Error('An Owner/Admin account is already configured for this shop.');
      }
    }

    if (!adminResult.ok) {
      rethrowShopInitFirestoreError(adminResult.err, OperationType.GET, `admins/${uid}`, secrets);
    }
    const adminExists = adminResult.snap.exists();
    if (adminExists) {
      const adminData = adminResult.snap.data() || {};
      const adminRole = String(adminData.role || '').trim();
      const adminUid = String(adminData.uid || '').trim();
      const adminEmail = String(adminData.email || '').trim().toLowerCase();
      if (adminRole !== 'owner' || (adminUid && adminUid !== uid) || adminEmail !== email) {
        throw new Error(
          `Access Denied. Owner authorization record (admins/${uid}) is invalid or does not match the signed-in account.`
        );
      }
    }

    if (!setupExists || !adminExists) {
      if (!adminExists && !ownerProof) {
        throw new Error('Access Denied. Server Owner authorization proof is required.');
      }
      const createTargetPath =
        !setupExists && !adminExists
          ? `appState/ownerSetup, admins/${uid}`
          : !setupExists
            ? 'appState/ownerSetup'
            : `admins/${uid}`;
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
        docsWritten += (!setupExists ? 1 : 0) + (!adminExists ? 1 : 0);
      } catch (err) {
        rethrowShopInitFirestoreError(err, OperationType.CREATE, createTargetPath, secrets);
      }
    }
  }

  const userRef = doc(db, 'users', uid);
  let userExists = false;
  try {
    docsRead += 1;
    const userSnap = await withOfflineRetry(() => getDoc(userRef));
    userExists = userSnap.exists();
    if (userExists) {
      const userData = userSnap.data() || {};
      const userDocUid = String(userData.uid || '').trim();
      const userDocRole = String(userData.role || '').trim();
      if (
        (userDocUid && userDocUid !== uid) ||
        (userDocRole && userDocRole !== 'owner' && userDocRole !== 'admin')
      ) {
        throw new Error(
          `Access Denied. User profile record (users/${uid}) is invalid or mismatched.`
        );
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('User profile record')) {
      throw err;
    }
    rethrowShopInitFirestoreError(err, OperationType.GET, `users/${uid}`, secrets);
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
      rethrowShopInitFirestoreError(err, OperationType.CREATE, `users/${uid}`, secrets);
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
  const settingsRef = shopDoc(uid, 'settings', 'general');
  // Neither allow get rule requires shopExists(uid), so both reads are independent and safe in parallel.
  const [shopResult, settingsResult] = await Promise.all([
    (async () => {
      docsRead += 1;
      try {
        const shopSnap = await withOfflineRetry(() => getDoc(rootShopRef));
        return { ok: true as const, snap: shopSnap };
      } catch (err) {
        return { ok: false as const, err };
      }
    })(),
    (async () => {
      docsRead += 1;
      try {
        const settingsSnap = await withOfflineRetry(() => getDoc(settingsRef));
        return { ok: true as const, snap: settingsSnap };
      } catch (err) {
        return { ok: false as const, err };
      }
    })(),
  ]);

  if (!shopResult.ok) {
    rethrowShopInitFirestoreError(shopResult.err, OperationType.GET, `shops/${uid}`, secrets);
  }
  const shopAlreadyExists = shopResult.snap.exists();
  if (shopAlreadyExists) {
    assertExistingDocOwnerUid(`shops/${uid}`, shopResult.snap.data(), uid);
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
      rethrowShopInitFirestoreError(err, OperationType.CREATE, `shops/${uid}`, secrets);
    }
  }

  if (!settingsResult.ok) {
    rethrowShopInitFirestoreError(
      settingsResult.err,
      OperationType.GET,
      `shops/${uid}/settings/general`,
      secrets
    );
  }
  const settingsExists = settingsResult.snap.exists();
  if (settingsExists) {
    assertExistingDocOwnerUid(`shops/${uid}/settings/general`, settingsResult.snap.data(), uid);
  }

  if (!settingsExists) {
    // Run all independent seed existence checks and template module import in parallel before any writes.
    const storefrontMetaRef = shopDoc(uid, 'storefront', 'meta');
    const [
      storefrontResult,
      existingCats,
      existingExpCats,
      existingBrands,
      existingTemplates,
      templatesModule,
    ] = await Promise.all([
      (async () => {
        docsRead += 1;
        try {
          const storefrontSnap = await withOfflineRetry(() => getDoc(storefrontMetaRef));
          return { ok: true as const, snap: storefrontSnap };
        } catch (err) {
          return { ok: false as const, err };
        }
      })(),
      getExistingOwnedDocIds(uid, 'categories', secrets),
      getExistingOwnedDocIds(uid, 'expenseCategories', secrets),
      getExistingOwnedDocIds(uid, 'brands', secrets),
      getExistingOwnedDocIds(uid, 'productTemplates', secrets),
      import('../utils/productTemplates'),
    ]);

    // 1. Validate/create storefront/meta before seeding subcollections
    if (!storefrontResult.ok) {
      rethrowShopInitFirestoreError(
        storefrontResult.err,
        OperationType.GET,
        `shops/${uid}/storefront/meta`,
        secrets
      );
    }
    const storefrontExists = storefrontResult.snap.exists();
    if (storefrontExists) {
      assertExistingDocOwnerUid(
        `shops/${uid}/storefront/meta`,
        storefrontResult.snap.data(),
        uid
      );
    }
    if (!storefrontExists) {
      try {
        await setDoc(storefrontMetaRef, {
          ownerUid: uid,
          shopName: initialShopName,
          phone: '',
          address: '',
          currency: 'PKR',
          updatedAt: serverTimestamp(),
        });
        docsWritten += 1;
      } catch (err) {
        rethrowShopInitFirestoreError(err, OperationType.CREATE, `shops/${uid}/storefront/meta`, secrets);
      }
    }

    // 2. Seed only missing default categories
    docsRead += existingCats.readCount;
    const missingCategories = DEFAULT_CATEGORIES.filter((cat) => !existingCats.ids.has(cat.id));
    docsWritten += await commitMissingDocsInChunks(
      uid,
      'categories',
      missingCategories,
      (cat) => ({
        ownerUid: uid,
        name: cat.name,
        description: cat.description,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
      secrets
    );

    // 3. Seed only missing default expense categories
    docsRead += existingExpCats.readCount;
    const missingExpCategories = DEFAULT_EXPENSE_CATEGORIES.filter(
      (expCat) => !existingExpCats.ids.has(expCat.id)
    );
    docsWritten += await commitMissingDocsInChunks(
      uid,
      'expenseCategories',
      missingExpCategories,
      (expCat) => ({
        ownerUid: uid,
        name: expCat.name,
        isDefault: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
      secrets
    );

    // 4. Seed only missing default brands
    docsRead += existingBrands.readCount;
    const missingBrands = DEFAULT_BRANDS.filter((brand) => !existingBrands.ids.has(brand.id));
    docsWritten += await commitMissingDocsInChunks(
      uid,
      'brands',
      missingBrands,
      (brand) => ({
        ownerUid: uid,
        name: clip(brand.name, 100),
        categoryIds: brand.categoryIds.slice(0, 25),
        isActive: true,
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      }),
      secrets
    );

    // 5. Seed only missing default product templates
    docsRead += existingTemplates.readCount;
    const { DEFAULT_PRODUCT_TEMPLATES } = templatesModule;
    const missingTemplates = DEFAULT_PRODUCT_TEMPLATES.filter(
      (tpl) => !existingTemplates.ids.has(tpl.id)
    );
    const catNameById = new Map(DEFAULT_CATEGORIES.map((c) => [c.id, c.name]));
    const brandNameById = new Map(DEFAULT_BRANDS.map((b) => [b.id, b.name]));
    docsWritten += await commitMissingDocsInChunks(
      uid,
      'productTemplates',
      missingTemplates,
      (tpl) =>
        buildProductTemplateWritePayload(uid, {
          ...tpl,
          categoryName: catNameById.get(tpl.categoryId) || 'Other Products',
          brandName: brandNameById.get(tpl.brandId) || 'Generic',
          isActive: true,
          isCustom: false,
        }),
      secrets
    );

    // 6. Create settings/general last so partial seed failures never mark workspace settings complete
    try {
      await setDoc(settingsRef, {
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
      docsWritten += 1;
    } catch (err) {
      rethrowShopInitFirestoreError(err, OperationType.CREATE, `shops/${uid}/settings/general`, secrets);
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
