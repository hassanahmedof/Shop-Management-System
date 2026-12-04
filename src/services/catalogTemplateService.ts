import {
  deleteDoc,
  doc,
  getDocs,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
} from 'firebase/firestore';
import { handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  Brand,
  Category,
  Product,
  ProductTemplate,
} from '../types/shop';
import { normalizeCategoryKey } from '../utils/packaging';
import {
  normalizeTemplateKey,
  resolveTemplateCategoryAndBrand,
} from '../utils/productTemplateHelpers';
import {
  type BrandBackfillStats,
  buildProductTemplateWritePayload,
  DEFAULT_CATEGORIES,
  ensureDefaultCategories,
  type ProductTemplateInput,
  runDefaultBrandsSync,
  runDefaultProductTemplatesSync,
  type TemplateBackfillStats,
} from './catalogBackfillService';
import { shopCol, shopDoc } from './shopBase';

export type { ProductTemplateInput, TemplateBackfillStats };

export interface CatalogAuditCategorySummary {
  categoryId: string;
  categoryName: string;
  description: string;
  isCanonical: boolean;
  liveBrandCount: number;
  brandsAdded: number;
  liveTemplateCount: number;
  activeTemplateCount: number;
  templatesAdded: number;
  templatesSkippedExisting: number;
  liveStoreProductCount: number;
  unconfirmedPackagingCount: number;
  unpricedTemplateCount: number;
  sampleBrands: string[];
}

export interface CatalogAuditReport {
  auditedAtIso: string;
  totalLiveCategories: number;
  canonicalCategoryCount: number;
  customCategoryCount: number;
  totalLiveBrands: number;
  brandsAdded: number;
  brandsCategoryMerged: number;
  totalLiveTemplates: number;
  totalActiveTemplates: number;
  templatesAdded: number;
  templatesSkippedExisting: number;
  totalLiveStoreProducts: number;
  totalUnconfirmedPackaging: number;
  totalUnpricedTemplates: number;
  categories: CatalogAuditCategorySummary[];
}

export async function runLiveCatalogAuditAndSync(
  uid: string,
  options?: { syncMissing?: boolean }
): Promise<CatalogAuditReport> {
  const syncMissing = options?.syncMissing !== false;

  const [catSnap0, brandSnap0, tplSnap0, prodSnap0] = await Promise.all([
    getDocs(query(shopCol(uid, 'categories'), where('ownerUid', '==', uid))),
    getDocs(query(shopCol(uid, 'brands'), where('ownerUid', '==', uid))),
    getDocs(query(shopCol(uid, 'productTemplates'), where('ownerUid', '==', uid))),
    getDocs(query(shopCol(uid, 'products'), where('ownerUid', '==', uid))),
  ]);

  let liveCats: Category[] = catSnap0.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<Category, 'id'>),
  }));
  let liveBrands: Brand[] = brandSnap0.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<Brand, 'id'>),
  }));
  let liveTemplates: ProductTemplate[] = tplSnap0.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<ProductTemplate, 'id'>),
  }));
  const liveProducts: Product[] = prodSnap0.docs.map((d) => ({
    id: d.id,
    ...(d.data() as Omit<Product, 'id'>),
  }));

  let brandStats: BrandBackfillStats = {
    brandsAdded: 0,
    brandsUpdated: 0,
    addedByCategory: {},
  };
  let tplStats: TemplateBackfillStats = {
    templatesAdded: 0,
    templatesUpdated: 0,
    templatesSkippedExisting: 0,
    addedByCategory: {},
    updatedByCategory: {},
    skippedByCategory: {},
  };

  if (syncMissing) {
    liveCats = await ensureDefaultCategories(uid, liveCats, liveProducts);

    brandStats = await runDefaultBrandsSync(uid, liveBrands, liveCats, { forceCheck: true });
    if (brandStats.syncedBrands) {
      liveBrands = brandStats.syncedBrands;
    }

    tplStats = await runDefaultProductTemplatesSync(
      uid,
      liveTemplates,
      liveCats,
      liveBrands,
      { forceCheck: true }
    );
    if (tplStats.templatesAdded > 0 || tplStats.templatesUpdated > 0) {
      const refreshedTplSnap = await getDocs(
        query(shopCol(uid, 'productTemplates'), where('ownerUid', '==', uid))
      );
      liveTemplates = refreshedTplSnap.docs.map((d) => ({
        id: d.id,
        ...(d.data() as Omit<ProductTemplate, 'id'>),
      }));
    }
  } else {
    // Audit-only counts: determine how many templates already exist vs canonical set
    const existingIds = new Set(liveTemplates.map((t) => t.id));
    const existingKeys = new Set(
      liveTemplates.map((t) => normalizeTemplateKey(t.categoryId, t.brandId, t.name, t.variant))
    );
    const { DEFAULT_PRODUCT_TEMPLATES } = await import('../utils/productTemplates');
    for (const def of DEFAULT_PRODUCT_TEMPLATES) {
      const resolved = resolveTemplateCategoryAndBrand(def, liveCats, liveBrands);
      const key = normalizeTemplateKey(resolved.categoryId, resolved.brandId, def.name, def.variant);
      if (existingIds.has(def.id) || existingKeys.has(key)) {
        tplStats.templatesSkippedExisting += 1;
        tplStats.skippedByCategory[resolved.categoryId] =
          (tplStats.skippedByCategory[resolved.categoryId] || 0) + 1;
      }
    }
  }

  const canonicalIdSet = new Set(DEFAULT_CATEGORIES.map((c) => c.id));
  const canonicalNameSet = new Set(DEFAULT_CATEGORIES.map((c) => normalizeCategoryKey(c.name)));

  const categorySummaries: CatalogAuditCategorySummary[] = [...liveCats]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((cat) => {
      const isCanonical =
        canonicalIdSet.has(cat.id) || canonicalNameSet.has(normalizeCategoryKey(cat.name));
      const catBrands = liveBrands.filter((b) => (b.categoryIds || []).includes(cat.id));
      const catTemplates = liveTemplates.filter(
        (t) =>
          t.categoryId === cat.id ||
          normalizeCategoryKey(t.categoryName) === normalizeCategoryKey(cat.name)
      );
      const catProducts = liveProducts.filter(
        (p) =>
          p.categoryId === cat.id ||
          normalizeCategoryKey(p.categoryName) === normalizeCategoryKey(cat.name)
      );
      const unconfirmedPackagingCount = catTemplates.filter((t) =>
        Boolean(t.hasUnconfirmedPackaging)
      ).length;
      const unpricedTemplateCount = catTemplates.filter(
        (t) => !t.suggestedSalePrice || t.suggestedSalePrice <= 0
      ).length;

      return {
        categoryId: cat.id,
        categoryName: cat.name,
        description: cat.description || '',
        isCanonical,
        liveBrandCount: catBrands.length,
        brandsAdded: brandStats.addedByCategory[cat.id] || 0,
        liveTemplateCount: catTemplates.length,
        activeTemplateCount: catTemplates.filter((t) => t.isActive !== false).length,
        templatesAdded: tplStats.addedByCategory[cat.id] || 0,
        templatesSkippedExisting: tplStats.skippedByCategory[cat.id] || 0,
        liveStoreProductCount: catProducts.length,
        unconfirmedPackagingCount,
        unpricedTemplateCount,
        sampleBrands: catBrands
          .map((b) => b.name)
          .sort((a, b) => a.localeCompare(b))
          .slice(0, 8),
      };
    });

  return {
    auditedAtIso: new Date().toISOString(),
    totalLiveCategories: liveCats.length,
    canonicalCategoryCount: categorySummaries.filter((c) => c.isCanonical).length,
    customCategoryCount: categorySummaries.filter((c) => !c.isCanonical).length,
    totalLiveBrands: liveBrands.length,
    brandsAdded: brandStats.brandsAdded,
    brandsCategoryMerged: brandStats.brandsUpdated,
    totalLiveTemplates: liveTemplates.length,
    totalActiveTemplates: liveTemplates.filter((t) => t.isActive !== false).length,
    templatesAdded: tplStats.templatesAdded,
    templatesSkippedExisting: tplStats.templatesSkippedExisting,
    totalLiveStoreProducts: liveProducts.length,
    totalUnconfirmedPackaging: liveTemplates.filter((t) => Boolean(t.hasUnconfirmedPackaging)).length,
    totalUnpricedTemplates: liveTemplates.filter(
      (t) => !t.suggestedSalePrice || t.suggestedSalePrice <= 0
    ).length,
    categories: categorySummaries,
  };
}

export async function createProductTemplate(
  uid: string,
  input: ProductTemplateInput
): Promise<string> {
  const trimmedName = input.name.trim().replace(/\s+/g, ' ');
  if (!trimmedName) {
    throw new Error('Template product name is required.');
  }

  const candidateKey = normalizeTemplateKey(
    input.categoryId,
    input.brandId,
    trimmedName,
    input.variant
  );

  try {
    const snap = await getDocs(
      query(shopCol(uid, 'productTemplates'), where('ownerUid', '==', uid))
    );
    const duplicate = snap.docs.find((d) => {
      const data = d.data() as ProductTemplate;
      return (
        normalizeTemplateKey(data.categoryId, data.brandId, data.name, data.variant) ===
        candidateKey
      );
    });
    if (duplicate) {
      const dData = duplicate.data() as ProductTemplate;
      throw new Error(`Catalog template "${dData.name}" already exists for this variant.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/productTemplates`);
  }

  const ref = doc(shopCol(uid, 'productTemplates'));
  try {
    await setDoc(
      ref,
      buildProductTemplateWritePayload(uid, {
        ...input,
        name: trimmedName,
        isCustom: input.isCustom !== false,
      })
    );
    return ref.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/productTemplates/${ref.id}`);
  }
}

export async function updateProductTemplate(
  uid: string,
  templateId: string,
  input: ProductTemplateInput
): Promise<void> {
  const trimmedName = input.name.trim().replace(/\s+/g, ' ');
  if (!trimmedName) {
    throw new Error('Template product name is required.');
  }

  const candidateKey = normalizeTemplateKey(
    input.categoryId,
    input.brandId,
    trimmedName,
    input.variant
  );

  try {
    const snap = await getDocs(
      query(shopCol(uid, 'productTemplates'), where('ownerUid', '==', uid))
    );
    const duplicate = snap.docs.find((d) => {
      if (d.id === templateId) return false;
      const data = d.data() as ProductTemplate;
      return (
        normalizeTemplateKey(data.categoryId, data.brandId, data.name, data.variant) ===
        candidateKey
      );
    });
    if (duplicate) {
      const dData = duplicate.data() as ProductTemplate;
      throw new Error(`Another catalog template named "${dData.name}" already exists for this variant.`);
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('already exists')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.LIST, `shops/${uid}/productTemplates`);
  }

  const ref = shopDoc(uid, 'productTemplates', templateId);
  try {
    await updateDoc(
      ref,
      buildProductTemplateWritePayload(uid, { ...input, name: trimmedName }, { isUpdate: true })
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/productTemplates/${templateId}`);
  }
}

export async function toggleProductTemplateStatus(
  uid: string,
  templateId: string,
  isActive: boolean
): Promise<void> {
  const ref = shopDoc(uid, 'productTemplates', templateId);
  try {
    await updateDoc(ref, {
      isActive: Boolean(isActive),
      updatedAt: serverTimestamp(),
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/productTemplates/${templateId}`);
  }
}

export async function deleteProductTemplate(uid: string, templateId: string): Promise<void> {
  const ref = shopDoc(uid, 'productTemplates', templateId);
  try {
    await deleteDoc(ref);
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/productTemplates/${templateId}`);
  }
}
