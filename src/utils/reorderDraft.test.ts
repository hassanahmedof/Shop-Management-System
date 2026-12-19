import { describe, expect, it, vi } from 'vitest';
import type { Product, Supplier } from '../types/shop';
import * as packaging from './packaging';
import {
  buildReorderDraftPayload,
  estimateReorderLineCost,
  groupReorderCandidatesBySupplier,
  resolveReorderDraftLine,
  resolveSupplierIdForDraft,
} from './reorderDraft';

function makeSupplier(overrides: Partial<Supplier> & Pick<Supplier, 'id' | 'name'>): Supplier {
  return {
    ownerUid: 'owner_1',
    phone: '',
    address: '',
    notes: '',
    totalPurchased: 0,
    totalPaid: 0,
    outstandingBalance: 0,
    ...overrides,
  };
}

function makeProduct(overrides: Partial<Product> & Pick<Product, 'id' | 'name'>): Product {
  return {
    ownerUid: 'owner_1',
    categoryId: 'cat_1',
    categoryName: 'Beverages',
    brandId: 'brand_1',
    brandName: 'Brand',
    purchasePrice: 100,
    salePrice: 120,
    wholesalePrice: 110,
    currentStock: 2,
    minStockLevel: 10,
    maxStockLevel: 20,
    unit: 'Piece',
    baseUnit: 'Piece',
    supplierId: '',
    supplierName: '',
    expiryDate: '',
    profitMarginPct: 20,
    isActive: true,
    ...overrides,
  };
}

describe('reorderDraft utils', () => {
  const suppliers: Supplier[] = [
    makeSupplier({ id: 'sup_alpha', name: 'Alpha Distributors' }),
    makeSupplier({ id: 'sup_beta', name: 'Beta Wholesale' }),
  ];

  it('groups reorder candidates by supplier ID or name match, sorts assigned & out-of-stock first', () => {
    const p1 = makeProduct({
      id: 'p1',
      name: 'Juice 1L',
      currentStock: 0,
      supplierId: 'sup_beta',
      supplierName: 'Beta Wholesale',
    });
    const p2 = makeProduct({
      id: 'p2',
      name: 'Water 500ml',
      currentStock: 3,
      supplierId: '',
      supplierName: 'alpha distributors',
    });
    const p3 = makeProduct({
      id: 'p3',
      name: 'Loose Soap',
      currentStock: 0,
      supplierId: '',
      supplierName: '',
    });

    const groups = groupReorderCandidatesBySupplier(
      [
        { product: p3, threshold: 10, suggestedOrderQty: 20, estimatedCost: 5000 },
        { product: p2, threshold: 10, suggestedOrderQty: 17, estimatedCost: 1700 },
        { product: p1, threshold: 10, suggestedOrderQty: 20, estimatedCost: 2000 },
      ],
      suppliers
    );

    expect(groups.map((g) => g.supplierName)).toEqual([
      'Beta Wholesale',
      'Alpha Distributors',
      'Unassigned Supplier',
    ]);
    expect(groups[0]).toMatchObject({
      supplierId: 'sup_beta',
      itemCount: 1,
      outOfStockCount: 1,
      totalEstimatedCost: 2000,
    });
    expect(groups[1]).toMatchObject({
      supplierId: 'sup_alpha',
      itemCount: 1,
      outOfStockCount: 0,
      totalEstimatedCost: 1700,
    });
    expect(groups[2]).toMatchObject({
      supplierId: undefined,
      itemCount: 1,
      outOfStockCount: 1,
      totalEstimatedCost: 5000,
    });
  });

  it('deduplicates product IDs in buildReorderDraftPayload keeping max suggested qty and skipping invalid values', () => {
    const draft = buildReorderDraftPayload({
      supplierId: 'sup_alpha',
      supplierName: 'Alpha Distributors',
      items: [
        { productId: 'p1', suggestedBaseQty: 5 },
        { productId: 'p1', suggestedBaseQty: 12 },
        { productId: 'p2', suggestedBaseQty: 8 },
        { productId: 'p_zero', suggestedBaseQty: 0 },
        { productId: 'p_neg', suggestedBaseQty: -4 },
        { productId: 'p_nan', suggestedBaseQty: Number.NaN },
        { productId: 'p_inf', suggestedBaseQty: Number.POSITIVE_INFINITY },
      ],
    });

    expect(draft.id).toMatch(/^reorder-/);
    expect(draft.items).toEqual([
      { productId: 'p1', suggestedBaseQty: 12 },
      { productId: 'p2', suggestedBaseQty: 8 },
    ]);
  });

  it('converts suggested base qty into default purchase unit rounding cartons up', () => {
    const cartonProduct = makeProduct({
      id: 'p_carton',
      name: 'Tea Pack',
      purchasePrice: 200,
      salePrice: 250,
      baseUnit: 'Pack',
      unit: 'Pack',
      expiryDate: '2027-06-15',
      packagingUnits: [
        {
          unitName: 'Carton',
          containsQty: 12,
          parentUnitName: 'Pack',
          conversionQty: 12,
          purchasePrice: 2300,
          salePrice: 2900,
          wholesalePrice: 2700,
          allowPurchase: true,
          allowSale: true,
          isDefaultPurchase: true,
          isDefaultSale: false,
        },
      ],
    });

    const line = resolveReorderDraftLine(cartonProduct, 15);
    expect(line).toEqual({
      productId: 'p_carton',
      unitName: 'Carton',
      conversionFactor: 12,
      quantity: 2,
      purchasePricePerUnit: 2300,
      salePricePerUnit: 2900,
      initialSalePricePerUnit: 2900,
      expiryDate: '2027-06-15',
    });

    const estimate = estimateReorderLineCost(cartonProduct, 15);
    expect(estimate.estimatedCost).toBe(4600);
    expect(estimate.line).toEqual(line);
  });

  it('preserves fractional quantities for loose weight units and matches supplier by name', () => {
    const sugar = makeProduct({
      id: 'p_sugar',
      name: 'Sugar Loose',
      unit: 'kg',
      baseUnit: 'kg',
      purchasePrice: 140,
      salePrice: 160,
      expiryDate: 'invalid',
    });

    const line = resolveReorderDraftLine(sugar, 3.5);
    expect(line.unitName).toBe('kg');
    expect(line.quantity).toBe(3.5);
    expect(line.expiryDate).toBe('');

    expect(
      resolveSupplierIdForDraft({ supplierName: 'beta wholesale' }, suppliers)
    ).toBe('sup_beta');
    expect(
      resolveSupplierIdForDraft({ supplierId: 'sup_alpha' }, suppliers)
    ).toBe('sup_alpha');
  });

  it('returns clamped conversionFactor when packaging unit conversionQty is below 0.001', () => {
    const spy = vi.spyOn(packaging, 'getDefaultPurchaseUnit').mockReturnValueOnce({
      unitName: 'Pack',
      conversionQty: 0.0001,
      purchasePrice: 50,
      salePrice: 70,
      isBase: false,
      isDefaultPurchase: true,
    });
    const tinyFactorProduct = makeProduct({
      id: 'p_tiny',
      name: 'Sample Pack',
      unit: 'Piece',
      baseUnit: 'Piece',
      purchasePrice: 50,
      salePrice: 70,
    });

    try {
      const line = resolveReorderDraftLine(tinyFactorProduct, 2);
      expect(line.conversionFactor).toBe(0.001);
      expect(line.quantity).toBe(2000);
    } finally {
      spy.mockRestore();
    }
  });

  it('preserves isMixedSuppliers flag when building a merged Draft All payload', () => {
    const mixed = buildReorderDraftPayload({
      isMixedSuppliers: true,
      items: [{ productId: 'p1', suggestedBaseQty: 5 }],
    });
    expect(mixed.isMixedSuppliers).toBe(true);

    const single = buildReorderDraftPayload({
      supplierId: 'sup_alpha',
      supplierName: 'Alpha Distributors',
      items: [{ productId: 'p1', suggestedBaseQty: 5 }],
    });
    expect(single.isMixedSuppliers).toBeUndefined();
  });
});
