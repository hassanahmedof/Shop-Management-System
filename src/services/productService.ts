import {
  deleteField,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  where,
  writeBatch,
} from 'firebase/firestore';
import { db, handleFirestoreError, OperationType } from '../lib/firebase';
import type {
  OriginType,
  Product,
  ProductPackagingUnit,
} from '../types/shop';
import {
  calcProfitMarginPct,
  getKarachiDateIso,
  roundMoney,
  roundMoneyUp,
} from '../utils/formatters';
import {
  normalizePackagingUnits,
  roundStockQty,
  sanitizePositiveRuleQty,
  toStorefrontPackagingUnits,
} from '../utils/packaging';
import { enqueueSheetsBackgroundTask } from './backgroundTaskQueue';
import {
  enqueueCatalogProjectionRetry,
  getStorefrontCatalogEnabled,
  syncCatalogProjectionsForProducts,
} from './catalogProjectionService';
import { clip, shopCol, shopDoc } from './shopBase';

// ------------------------------------------------------------------
// Products CRUD
// ------------------------------------------------------------------
export interface ProductInput {
  name: string;
  categoryId: string;
  categoryName: string;
  brandId: string;
  brandName: string;
  purchasePrice: number;
  salePrice: number;
  wholesalePrice: number;
  wholesaleMinQty?: number;
  wholesaleMultipleQty?: number;
  currentStock: number;
  minStockLevel: number;
  maxStockLevel: number;
  unit: string;
  baseUnit?: string;
  packagingUnits?: ProductPackagingUnit[];
  originType?: OriginType;
  bottleSize?: string;
  storageLocation?: string;
  isReturnable?: boolean;
  returnableUnitName?: string;
  depositPerReturnable?: number;
  emptyContainersOnHand?: number;
  supplierId: string;
  supplierName: string;
  expiryDate: string;
  image?: string;
  isActive: boolean;
}

export async function createProduct(uid: string, input: ProductInput): Promise<string> {
  const prodRef = doc(shopCol(uid, 'products'));
  const baseUnit = clip(input.baseUnit || input.unit || 'Piece', 40) || 'Piece';
  const packagingUnits = normalizePackagingUnits(input.packagingUnits, baseUnit);
  const purchasePrice = Math.max(0, roundMoney(input.purchasePrice));
  const salePrice = Math.max(0, roundMoneyUp(input.salePrice));
  const wholesalePrice = Math.max(0, roundMoneyUp(input.wholesalePrice));
  const wholesaleMinQty = sanitizePositiveRuleQty(input.wholesaleMinQty);
  const wholesaleMultipleQty = sanitizePositiveRuleQty(input.wholesaleMultipleQty);
  const profitMarginPct = calcProfitMarginPct(purchasePrice, salePrice);
  const initialStock = roundStockQty(Math.max(0, Number(input.currentStock) || 0));
  const cleanImage = clip(input.image, 500);
  const todayIso = getKarachiDateIso();

  try {
    const batch = writeBatch(db);
    batch.set(prodRef, {
      ownerUid: uid,
      name: clip(input.name, 180),
      categoryId: clip(input.categoryId, 128),
      categoryName: clip(input.categoryName, 100),
      brandId: clip(input.brandId, 128),
      brandName: clip(input.brandName, 100),
      purchasePrice,
      salePrice,
      wholesalePrice,
      ...(wholesaleMinQty !== undefined ? { wholesaleMinQty } : {}),
      ...(wholesaleMultipleQty !== undefined ? { wholesaleMultipleQty } : {}),
      currentStock: initialStock,
      minStockLevel: roundStockQty(Math.max(0, Number(input.minStockLevel) || 0)),
      maxStockLevel: roundStockQty(Math.max(0, Number(input.maxStockLevel) || 0)),
      unit: baseUnit,
      baseUnit,
      packagingUnits,
      originType: (input.originType === 'local' || input.originType === 'imported'
        ? input.originType
        : '') as OriginType,
      bottleSize: clip(input.bottleSize, 40),
      storageLocation: clip(input.storageLocation, 80),
      isReturnable: Boolean(input.isReturnable),
      returnableUnitName: clip(input.returnableUnitName, 40),
      depositPerReturnable: Math.max(0, roundMoneyUp(Number(input.depositPerReturnable) || 0)),
      emptyContainersOnHand: roundStockQty(Math.max(0, Number(input.emptyContainersOnHand) || 0)),
      supplierId: clip(input.supplierId, 128),
      supplierName: clip(input.supplierName, 150),
      expiryDate: clip(input.expiryDate, 20),
      profitMarginPct,
      ...(cleanImage ? { image: cleanImage } : {}),
      isActive: input.isActive,
      createdAt: serverTimestamp(),
      updatedAt: serverTimestamp(),
    });

    const storefrontEnabled = getStorefrontCatalogEnabled(uid);
    if (storefrontEnabled) {
      batch.set(shopDoc(uid, 'storefrontCatalog', prodRef.id), {
        ownerUid: uid,
        productId: prodRef.id,
        name: clip(input.name, 180),
        category: clip(input.categoryName, 100),
        brand: clip(input.brandName, 100),
        salePrice,
        currentStock: initialStock,
        unit: baseUnit,
        baseUnit,
        packagingUnits: toStorefrontPackagingUnits(packagingUnits, baseUnit),
        image: cleanImage,
        isActive: Boolean(input.isActive),
        updatedAt: serverTimestamp(),
      });
    }

    if (initialStock > 0) {
      const movRef = doc(shopCol(uid, 'stockMovements'));
      batch.set(movRef, {
        ownerUid: uid,
        productId: prodRef.id,
        productName: clip(input.name, 180),
        movementDate: todayIso,
        movementType: 'initial_stock',
        quantityChange: initialStock,
        previousStock: 0,
        newStock: initialStock,
        unitName: baseUnit,
        unitQuantity: initialStock,
        conversionFactor: 1,
        baseQuantity: initialStock,
        referenceId: prodRef.id,
        notes: 'Initial opening stock on product creation',
        createdAt: serverTimestamp(),
      });

      const batchRef = doc(shopCol(uid, 'inventoryBatches'));
      batch.set(batchRef, {
        ownerUid: uid,
        productId: prodRef.id,
        productName: clip(input.name, 180),
        purchaseId: 'opening',
        purchaseNumber: 'OPENING',
        purchaseDate: todayIso,
        supplierId: clip(input.supplierId, 128),
        supplierName: clip(input.supplierName || 'Opening Stock', 150),
        initialBaseQty: initialStock,
        remainingBaseQty: initialStock,
        unitCostInBase: purchasePrice,
        expiryDate: clip(input.expiryDate, 20),
        status: 'active',
        createdAt: serverTimestamp(),
        updatedAt: serverTimestamp(),
      });
    }

    const logRef = doc(shopCol(uid, 'auditLogs'));
    batch.set(logRef, {
      ownerUid: uid,
      action: 'CREATE_PRODUCT',
      entityType: 'product',
      entityId: prodRef.id,
      summary: clip(`Added product ${input.name} (Stock: ${initialStock} ${baseUnit})`, 400),
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    const createdProduct: Product = {
      id: prodRef.id,
      ownerUid: uid,
      name: clip(input.name, 180),
      categoryId: clip(input.categoryId, 128),
      categoryName: clip(input.categoryName, 100),
      brandId: clip(input.brandId, 128),
      brandName: clip(input.brandName, 100),
      purchasePrice,
      salePrice,
      wholesalePrice,
      ...(wholesaleMinQty !== undefined ? { wholesaleMinQty } : {}),
      ...(wholesaleMultipleQty !== undefined ? { wholesaleMultipleQty } : {}),
      currentStock: initialStock,
      minStockLevel: roundStockQty(Math.max(0, Number(input.minStockLevel) || 0)),
      maxStockLevel: roundStockQty(Math.max(0, Number(input.maxStockLevel) || 0)),
      unit: baseUnit,
      baseUnit,
      packagingUnits,
      originType: (input.originType === 'local' || input.originType === 'imported'
        ? input.originType
        : '') as OriginType,
      bottleSize: clip(input.bottleSize, 40),
      storageLocation: clip(input.storageLocation, 80),
      isReturnable: Boolean(input.isReturnable),
      returnableUnitName: clip(input.returnableUnitName, 40),
      depositPerReturnable: Math.max(0, roundMoneyUp(Number(input.depositPerReturnable) || 0)),
      emptyContainersOnHand: roundStockQty(Math.max(0, Number(input.emptyContainersOnHand) || 0)),
      supplierId: clip(input.supplierId, 128),
      supplierName: clip(input.supplierName, 150),
      expiryDate: clip(input.expiryDate, 20),
      profitMarginPct,
      ...(cleanImage ? { image: cleanImage } : {}),
      isActive: input.isActive,
    };
    void syncCatalogProjectionsForProducts(uid, [prodRef.id], {
      preloadedProducts: [createdProduct],
      syncStorefront: false,
    }).catch((projErr) => {
      enqueueCatalogProjectionRetry(uid, [prodRef.id]);
      console.warn('Background catalog projection sync failed after product creation:', projErr);
    });
    enqueueSheetsBackgroundTask({
      dedupeId: prodRef.id,
      shopId: uid,
      entityType: 'product',
      entityId: prodRef.id,
      action: 'CREATE_PRODUCT',
      summary: clip(`Product "${input.name}"`, 180),
      targetSheets: ['Products', 'Inventory', 'Daily Summary'],
      affectedDates: [getKarachiDateIso()],
    });
    return prodRef.id;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `shops/${uid}/products/${prodRef.id}`);
  }
}

export async function updateProduct(
  uid: string,
  productId: string,
  input: Omit<ProductInput, 'currentStock'>
): Promise<void> {
  const prodRef = shopDoc(uid, 'products', productId);
  const baseUnit = clip(input.baseUnit || input.unit || 'Piece', 40) || 'Piece';
  const packagingUnits = normalizePackagingUnits(input.packagingUnits, baseUnit);
  const purchasePrice = Math.max(0, roundMoney(input.purchasePrice));
  const salePrice = Math.max(0, roundMoneyUp(input.salePrice));
  const wholesalePrice = Math.max(0, roundMoneyUp(input.wholesalePrice));
  const wholesaleMinQty = sanitizePositiveRuleQty(input.wholesaleMinQty);
  const wholesaleMultipleQty = sanitizePositiveRuleQty(input.wholesaleMultipleQty);
  const profitMarginPct = calcProfitMarginPct(purchasePrice, salePrice);
  const cleanImage = input.image !== undefined ? clip(input.image, 500) : undefined;
  const nextIsActive = input.isActive !== false;
  try {
    const batch = writeBatch(db);
    batch.update(prodRef, {
      name: clip(input.name, 180),
      categoryId: clip(input.categoryId, 128),
      categoryName: clip(input.categoryName, 100),
      brandId: clip(input.brandId, 128),
      brandName: clip(input.brandName, 100),
      purchasePrice,
      salePrice,
      wholesalePrice,
      wholesaleMinQty: wholesaleMinQty !== undefined ? wholesaleMinQty : deleteField(),
      wholesaleMultipleQty: wholesaleMultipleQty !== undefined ? wholesaleMultipleQty : deleteField(),
      minStockLevel: roundStockQty(Math.max(0, Number(input.minStockLevel) || 0)),
      maxStockLevel: roundStockQty(Math.max(0, Number(input.maxStockLevel) || 0)),
      unit: baseUnit,
      baseUnit,
      packagingUnits,
      originType: (input.originType === 'local' || input.originType === 'imported'
        ? input.originType
        : '') as OriginType,
      bottleSize: clip(input.bottleSize, 40),
      storageLocation: clip(input.storageLocation, 80),
      isReturnable: Boolean(input.isReturnable),
      returnableUnitName: clip(input.returnableUnitName, 40),
      depositPerReturnable: Math.max(0, roundMoneyUp(Number(input.depositPerReturnable) || 0)),
      emptyContainersOnHand: roundStockQty(Math.max(0, Number(input.emptyContainersOnHand) || 0)),
      supplierId: clip(input.supplierId, 128),
      supplierName: clip(input.supplierName, 150),
      expiryDate: clip(input.expiryDate, 20),
      profitMarginPct,
      ...(cleanImage !== undefined ? { image: cleanImage } : {}),
      isActive: nextIsActive,
      updatedAt: serverTimestamp(),
    });

    const logRef = doc(shopCol(uid, 'auditLogs'));
    batch.set(logRef, {
      ownerUid: uid,
      action: 'UPDATE_PRODUCT',
      entityType: 'product',
      entityId: productId,
      summary: clip(
        `Updated product ${input.name} (Buy: ${purchasePrice}/${baseUnit}, Sell: ${salePrice}/${baseUnit}, Status: ${nextIsActive ? 'Active' : 'Inactive'})`,
        400
      ),
      createdAt: serverTimestamp(),
    });

    await batch.commit();
    void syncCatalogProjectionsForProducts(uid, [productId]).catch((projErr) => {
      enqueueCatalogProjectionRetry(uid, [productId]);
      console.warn('Background catalog projection sync failed after product update:', projErr);
    });
    enqueueSheetsBackgroundTask({
      dedupeId: `${productId}:update:${Date.now()}`,
      shopId: uid,
      entityType: 'product',
      entityId: productId,
      action: 'UPDATE_PRODUCT',
      summary: clip(`Updated product "${input.name}"`, 180),
      targetSheets: ['Products', 'Inventory', 'Daily Summary'],
      affectedDates: [getKarachiDateIso()],
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `shops/${uid}/products/${productId}`);
  }
}

export async function deleteProduct(
  uid: string,
  product: Product,
  options?: { hasHistoricalTransactions?: boolean }
): Promise<void> {
  const prodRef = shopDoc(uid, 'products', product.id);
  const staffCatRef = shopDoc(uid, 'staffCatalog', product.id);
  const storefrontCatRef = shopDoc(uid, 'storefrontCatalog', product.id);
  try {
    const [prodSnap, staffCatSnap, storefrontCatSnap, activeBatchSnap, exhaustedBatchSnap] = await Promise.all([
      getDoc(prodRef),
      getDoc(staffCatRef),
      getDoc(storefrontCatRef),
      getDocs(
        query(
          shopCol(uid, 'inventoryBatches'),
          where('ownerUid', '==', uid),
          where('productId', '==', product.id),
          where('status', '==', 'active'),
          limit(1)
        )
      ),
      getDocs(
        query(
          shopCol(uid, 'inventoryBatches'),
          where('ownerUid', '==', uid),
          where('productId', '==', product.id),
          where('status', '==', 'exhausted'),
          limit(1)
        )
      ),
    ]);

    if (!prodSnap.exists()) return;
    const freshProd = prodSnap.data() as Product;
    const displayName = freshProd.name || product.name;

    if (roundStockQty(freshProd.currentStock || 0) > 0) {
      throw new Error(
        `Cannot delete "${displayName}" while stock remains (${freshProd.currentStock}). Adjust stock to 0 or edit the product to Archive/Deactivate it instead.`
      );
    }

    if (!activeBatchSnap.empty || !exhaustedBatchSnap.empty) {
      throw new Error(
        `Cannot delete "${displayName}" because it has linked inventory batches. Edit the product and set it Inactive (Archive) instead.`
      );
    }

    if (options?.hasHistoricalTransactions === true) {
      throw new Error(
        `Cannot delete "${displayName}" because it appears in historical sales or purchases. Edit the product and set it Inactive (Archive) instead.`
      );
    }

    const [saleItemSnap, purchaseItemSnap] = await Promise.all([
      getDocs(
        query(
          shopCol(uid, 'saleItems'),
          where('ownerUid', '==', uid),
          where('productId', '==', product.id),
          limit(1)
        )
      ),
      getDocs(
        query(
          shopCol(uid, 'purchaseItems'),
          where('ownerUid', '==', uid),
          where('productId', '==', product.id),
          limit(1)
        )
      ),
    ]);
    if (!saleItemSnap.empty || !purchaseItemSnap.empty) {
      throw new Error(
        `Cannot delete "${displayName}" because it appears in historical sales or purchases. Edit the product and set it Inactive (Archive) instead.`
      );
    }

    const batch = writeBatch(db);
    batch.delete(prodRef);
    if (staffCatSnap.exists()) {
      batch.delete(staffCatRef);
    }
    if (storefrontCatSnap.exists()) {
      batch.delete(storefrontCatRef);
    }
    const logRef = doc(shopCol(uid, 'auditLogs'));
    batch.set(logRef, {
      ownerUid: uid,
      action: 'DELETE_PRODUCT',
      entityType: 'product',
      entityId: product.id,
      summary: clip(`Deleted product ${displayName}`, 400),
      createdAt: serverTimestamp(),
    });
    await batch.commit();
    enqueueSheetsBackgroundTask({
      dedupeId: `${product.id}:delete`,
      shopId: uid,
      entityType: 'product',
      entityId: product.id,
      action: 'DELETE_PRODUCT',
      summary: clip(`Deleted product "${displayName}"`, 180),
      targetSheets: ['Products', 'Inventory', 'Daily Summary'],
      affectedDates: [getKarachiDateIso()],
      deletedIds: {
        Products: [product.id],
        Inventory: [product.id],
      },
    });
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('Cannot delete ')) {
      throw err;
    }
    handleFirestoreError(err, OperationType.DELETE, `shops/${uid}/products/${product.id}`);
  }
}
