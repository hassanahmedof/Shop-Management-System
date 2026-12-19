import type { Product, Supplier } from '../types/shop';
import { roundMoneyUp } from './formatters';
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
  isMixedSuppliers?: boolean;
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
  isMixedSuppliers?: boolean;
  items: ReorderDraftItem[];
}): ReorderDraftPayload {
  const qtyByProductId = new Map<string, number>();
  for (const item of input.items) {
    if (!item.productId) continue;
    const rawQty = Number(item.suggestedBaseQty);
    if (!Number.isFinite(rawQty) || rawQty <= 0) continue;
    const safeQty = Math.max(0.001, rawQty);
    const prev = qtyByProductId.get(item.productId) || 0;
    qtyByProductId.set(item.productId, roundStockQty(Math.max(prev, safeQty)));
  }

  return {
    id: `reorder-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    supplierId: input.supplierId?.trim() || undefined,
    supplierName: input.supplierName?.trim() || undefined,
    notes: input.notes?.trim() || undefined,
    ...(input.isMixedSuppliers ? { isMixedSuppliers: true } : {}),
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

interface SupplierLookup {
  byId: Map<string, Supplier>;
  byName: Map<string, Supplier>;
}

function buildSupplierLookup(suppliers: readonly Supplier[]): SupplierLookup {
  const byId = new Map<string, Supplier>();
  const byName = new Map<string, Supplier>();
  for (const supplier of suppliers) {
    byId.set(supplier.id, supplier);
    const normalizedName = supplier.name.trim().toLowerCase();
    if (normalizedName && !byName.has(normalizedName)) {
      byName.set(normalizedName, supplier);
    }
  }
  return { byId, byName };
}

function resolveSupplierWithLookup(
  product: Pick<Product, 'supplierId' | 'supplierName'>,
  lookup: SupplierLookup
): { supplierId?: string; supplierName?: string } {
  const rawId = product.supplierId?.trim() || '';
  if (rawId) {
    const byId = lookup.byId.get(rawId);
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
    const byName = lookup.byName.get(rawName.toLowerCase());
    if (byName) {
      return { supplierId: byName.id, supplierName: byName.name };
    }
    return { supplierName: rawName };
  }

  return {};
}

export function groupReorderCandidatesBySupplier(
  rows: readonly ReorderCandidateRow[],
  suppliers: readonly Supplier[]
): SupplierReorderGroup[] {
  const lookup = buildSupplierLookup(suppliers);
  const groupMap = new Map<string, SupplierReorderGroup>();

  for (const row of rows) {
    const resolved = resolveSupplierWithLookup(row.product, lookup);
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
    group.totalEstimatedCost = roundMoneyUp(group.totalEstimatedCost + row.estimatedCost);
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
    conversionFactor,
    quantity,
    purchasePricePerUnit,
    salePricePerUnit,
    initialSalePricePerUnit: salePricePerUnit,
    expiryDate,
  };
}

export function estimateReorderLineCost(
  product: Product,
  suggestedBaseQty: number
): { line: ResolvedReorderDraftLine; estimatedCost: number } {
  const line = resolveReorderDraftLine(product, suggestedBaseQty);
  return {
    line,
    estimatedCost: roundMoneyUp(line.quantity * Math.max(0, line.purchasePricePerUnit)),
  };
}
