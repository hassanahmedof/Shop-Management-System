// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { roundMoneyUp, roundUnitPrice } from './money';
import { calcProfitMarginPct, roundMoney, roundMoneyUp as reExportedRoundMoneyUp } from '../src/utils/formatters';
import {
  getAllowedPurchaseUnits,
  getAllowedSaleUnits,
  normalizePackagingUnits,
  toStaffPackagingUnits,
  toStorefrontPackagingUnits,
} from '../src/utils/packaging';
import type { Product } from '../src/types/shop';

describe('roundMoneyUp central helper & internal roundMoney separation', () => {
  it('always rounds positive fractional PKR amounts UP to the next whole rupee', () => {
    expect(roundMoneyUp(101.0)).toBe(101);
    expect(roundMoneyUp(101.01)).toBe(102);
    expect(roundMoneyUp(101.5)).toBe(102);
    expect(roundMoneyUp(101.99)).toBe(102);
    expect(roundMoneyUp(0.01)).toBe(1);
    expect(roundMoneyUp(0)).toBe(0);
    expect(reExportedRoundMoneyUp(101.01)).toBe(102);
  });

  it('guards against IEEE-754 floating-point noise without falsely bumping up an extra rupee', () => {
    expect(roundMoneyUp(3 * (100 / 3))).toBe(100);
    expect(roundMoneyUp(100.00000000000001)).toBe(100);
    expect(roundMoneyUp(0.1 + 0.2)).toBe(1);
    expect(roundMoneyUp(10 * 10.1)).toBe(101);
    expect(roundMoneyUp(Number.NaN)).toBe(0);
    expect(roundMoneyUp(Number.POSITIVE_INFINITY)).toBe(0);
    expect(roundMoneyUp(-0)).toBe(0);
    expect(roundMoneyUp(-101.0)).toBe(-101);
    expect(roundMoneyUp(-101.2)).toBe(-102);
  });

  it('preserves 2-decimal precision on internal accounting roundMoney() and calcProfitMarginPct()', () => {
    expect(roundMoney(1000 / 45)).toBe(22.22);
    expect(roundMoney(1.5 * 22.22)).toBe(33.33);
    expect(calcProfitMarginPct(22.22, 102)).toBe(78.22);
  });

  it('rounds customer-facing packaging prices UP while preserving base internal purchasePrice precision', () => {
    const rawProduct: Product = {
      id: 'prod_pkg_round',
      ownerUid: 'shop_1',
      name: 'Precision Cost Milk',
      categoryId: 'cat_1',
      categoryName: 'Dairy',
      brandId: 'brand_1',
      brandName: 'Brand',
      purchasePrice: 22.22,
      salePrice: 101.2,
      wholesalePrice: 95.01,
      currentStock: 45,
      minStockLevel: 5,
      maxStockLevel: 100,
      unit: 'Piece',
      baseUnit: 'Piece',
      packagingUnits: [
        {
          unitName: 'Piece',
          conversionQty: 1,
          allowPurchase: true,
          allowSale: true,
          purchasePrice: 22.22,
          salePrice: 101.2,
          wholesalePrice: 95.01,
        },
        {
          unitName: 'Carton',
          conversionQty: 45,
          containsQty: 45,
          parentUnitName: 'Piece',
          allowPurchase: true,
          allowSale: true,
          purchasePrice: 999.9,
          salePrice: 4500.5,
          wholesalePrice: 4275.01,
        },
      ],
      supplierId: 'sup_1',
      supplierName: 'Supplier',
      expiryDate: '',
      profitMarginPct: 78.04,
      isActive: true,
    };

    const normalized = normalizePackagingUnits(rawProduct.packagingUnits, 'Piece');
    expect(normalized).toHaveLength(1);
    expect(normalized[0].unitName).toBe('Carton');
    expect(normalized[0].salePrice).toBe(4501);
    expect(normalized[0].wholesalePrice).toBe(4276);
    expect(normalized[0].purchasePrice).toBe(1000);

    const saleUnits = getAllowedSaleUnits(rawProduct);
    expect(saleUnits.find((u) => u.unitName === 'Piece')).toMatchObject({
      salePrice: 102,
      wholesalePrice: 96,
      purchasePrice: 22.22,
    });
    expect(saleUnits.find((u) => u.unitName === 'Carton')).toMatchObject({
      salePrice: 4501,
      wholesalePrice: 4276,
    });

    const purchaseUnits = getAllowedPurchaseUnits(rawProduct);
    expect(purchaseUnits.find((u) => u.unitName === 'Piece')).toMatchObject({
      purchasePrice: 22.22,
      salePrice: 102,
    });
    expect(purchaseUnits.find((u) => u.unitName === 'Carton')).toMatchObject({
      purchasePrice: 1000,
      salePrice: 4501,
    });

    const staffUnits = toStaffPackagingUnits(normalized, 'Piece');
    expect(staffUnits[0].salePrice).toBe(4501);
    expect(staffUnits[0].wholesalePrice).toBe(4276);

    const storefrontUnits = toStorefrontPackagingUnits(normalized, 'Piece');
    expect(storefrontUnits[0].salePrice).toBe(4501);
  });

  it('preserves up to 3 decimals on unit prices while rounding line totals up to whole PKR', () => {
    const unitPrice = roundUnitPrice(84.375);
    expect(unitPrice).toBe(84.375);
    expect(roundUnitPrice(84.3754)).toBe(84.375);
    expect(roundUnitPrice(84.3756)).toBe(84.376);
    expect(roundUnitPrice(Number.NaN)).toBe(0);

    expect(roundMoneyUp(32 * unitPrice)).toBe(2700);
    expect(roundMoneyUp(2 * unitPrice)).toBe(169);
    expect(roundMoneyUp(1 * unitPrice)).toBe(85);
  });
});
