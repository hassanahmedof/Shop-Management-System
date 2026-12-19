import type { Product, Supplier } from '../types/shop';
import { roundMoney, roundMoneyUp } from './formatters';
import { getDefaultPurchaseUnit, isFractionalUnit, roundStockQty } from './packaging';

export interface ReorderDraftItem {
  productId: string;
  suggestedBaseQty: number;
}

export interface ReorderDraftPayload {
  id: string;
  supplierId?: string;
  supplierName?: string;
  notes?: string;
  items: ReorderDraftItem[];
}

export interface ReorderCandidateRow {
  product: Product;
  threshold: number;
  suggestedOrderQty: number;
  estimatedCost: number;
}

export interface SupplierReorderGroup {
  key: string;
  supplierId?: string;
  supplierName: string;
  itemCount: number;
  outOfStockCount: number;
  totalEstimatedCost: number;
  rows: ReorderCandidateRow[];
}

export interface ResolvedReorderDraftLine {
  productId: string;
  unitName: string;
  conversionFactor: number;
  quantity: number;
  purchasePricePerUnit: number;
  salePricePerUnit: number;
  initialSalePricePerUnit: number;
  expiryDate: string;
}

const UNASSIGNED_SUPPLIER_KEY = 'unassigned';
const UNASSIGNED_SUPPLIER_LABEL = 'Unassigned Supplier';

export function buildReorderDraftPayload(input: {
  supplierId?: string;
  supplierName?: string;
  notes?: string;
  items: ReorderDraftItem[];
}): ReorderDraftPayload {
  const qtyByProductId = new Map<string, number>();
  for (const item of input.items) {
    if (!item.productId) continue;
    const safeQty = Math.max(0.001, Number(item.suggestedBaseQty) || 0);
    if (!Number.isFinite(safeQty) || safeQty <= 0) continue;
    const prev = qtyByProductId.get(item.productId) || 0;
    qtyByProductId.set(item.productId, roundStockQty(Math.max(prev, safeQty)));
  }

  return {
    id: `reorder-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    supplierId: input.supplierId?.trim() || undefined,
    supplierName: input.supplierName?.trim() || undefined,
    notes: input.notes?.trim() || undefined,
    items: Array.from(qtyByProductId.entries()).map(([productId, suggestedBaseQty]) => ({
      productId,
      suggestedBaseQty,
    })),
  };
}

export function resolveSupplierIdForProduct(
  product: Pick<Product, 'supplierId' | 'supplierName'>,
  suppliers: readonly Supplier[]
): { supplierId?: string; supplierName?: string } {
  const rawId = product.supplierId?.trim() || '';
  if (rawId) {
    const byId = suppliers.find((s) => s.id === rawId);
    if (byId) {
      return { supplierId: byId.id, supplierName: byId.name };
    }
    return {
      supplierId: rawId,
      supplierName: product.supplierName?.trim() || undefined,
    };
  }

  const rawName = product.supplierName?.trim() || '';
  if (rawName) {
    const lower = rawName.toLowerCase();
    const byName = suppliers.find((s) => s.name.trim().toLowerCase() === lower);
    if (byName) {
      return { supplierId: byName.id, supplierName: byName.name };
    }
    return { supplierName: rawName };
  }

  return {};
}

export function resolveSupplierIdForDraft(
  draft: Pick<ReorderDraftPayload, 'supplierId' | 'supplierName'>,
  suppliers: readonly Supplier[]
): string {
  const rawId = draft.supplierId?.trim() || '';
  if (rawId && suppliers.some((s) => s.id === rawId)) {
    return rawId;
  }

  const rawName = draft.supplierName?.trim().toLowerCase() || '';
  if (rawName) {
    const match = suppliers.find((s) => s.name.trim().toLowerCase() === rawName);
    if (match) return match.id;
  }

  return '';
}

export function groupReorderCandidatesBySupplier(
  rows: readonly ReorderCandidateRow[],
  suppliers: readonly Supplier[]
): SupplierReorderGroup[] {
  const groupMap = new Map<string, SupplierReorderGroup>();

  for (const row of rows) {
    const resolved = resolveSupplierIdForProduct(row.product, suppliers);
    const key = resolved.supplierId
      ? `id:${resolved.supplierId}`
      : resolved.supplierName
        ? `name:${resolved.supplierName.toLowerCase()}`
        : UNASSIGNED_SUPPLIER_KEY;
    const label = resolved.supplierName || UNASSIGNED_SUPPLIER_LABEL;

    let group = groupMap.get(key);
    if (!group) {
      group = {
        key,
        supplierId: resolved.supplierId,
        supplierName: label,
        itemCount: 0,
        outOfStockCount: 0,
        totalEstimatedCost: 0,
        rows: [],
      };
      groupMap.set(key, group);
    }

    group.rows.push(row);
    group.itemCount += 1;
    if (row.product.currentStock <= 0) {
      group.outOfStockCount += 1;
    }
    group.totalEstimatedCost = roundMoney(group.totalEstimatedCost + row.estimatedCost);
  }

  return Array.from(groupMap.values()).sort((a, b) => {
    const aUnassigned = a.key === UNASSIGNED_SUPPLIER_KEY;
    const bUnassigned = b.key === UNASSIGNED_SUPPLIER_KEY;
    if (aUnassigned !== bUnassigned) return aUnassigned ? 1 : -1;
    if (b.outOfStockCount !== a.outOfStockCount) return b.outOfStockCount - a.outOfStockCount;
    if (b.totalEstimatedCost !== a.totalEstimatedCost) {
      return b.totalEstimatedCost - a.totalEstimatedCost;
    }
    return a.supplierName.localeCompare(b.supplierName);
  });
}

export function resolveReorderDraftLine(
  product: Product,
  suggestedBaseQty: number
): ResolvedReorderDraftLine {
  const defUnit = getDefaultPurchaseUnit(product);
  const conversionFactor = Math.max(0.001, Number(defUnit.conversionQty) || 1);
  const safeBaseQty = Math.max(0.001, Number(suggestedBaseQty) || 1);

  let quantity: number;
  if (conversionFactor <= 1 && isFractionalUnit(defUnit.unitName)) {
    quantity = roundStockQty(safeBaseQty);
  } else {
    quantity = Math.max(1, Math.ceil(safeBaseQty / conversionFactor));
  }

  const purchasePricePerUnit = roundMoneyUp(Math.max(0, Number(defUnit.purchasePrice) || 0));
  const salePricePerUnit = roundMoneyUp(Math.max(0, Number(defUnit.salePrice) || 0));
  const expiryDate =
    product.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(product.expiryDate)
      ? product.expiryDate
      : '';

  return {
    productId: product.id,
    unitName: defUnit.unitName,
    conversionFactor: defUnit.conversionQty || 1,
    quantity,
    purchasePricePerUnit,
    salePricePerUnit,
    initialSalePricePerUnit: salePricePerUnit,
    expiryDate,
  };
}
