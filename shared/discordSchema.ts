import type { PaymentMethod, SalePaymentStatus, SaleType } from '../src/types/shop.ts';

export interface DiscordNotificationItem {
  productName: string;
  quantity: number;
  unitPrice: number;
  lineTotal: number;
  unit?: string;
}

export interface DiscordSaleNotificationPayload {
  type: 'sale';
  dedupeId: string;
  saleId: string;
  saleDate: string;
  saleDateTime: string;
  saleType?: SaleType;
  customerName?: string;
  staffName: string;
  paymentMethod: PaymentMethod;
  amountPaid?: number;
  balanceDue?: number;
  paymentStatus?: SalePaymentStatus;
  items: DiscordNotificationItem[];
  totalAmount: number;
  totalProfit?: number;
  notes?: string;
}

export interface DiscordPurchaseNotificationPayload {
  type: 'purchase';
  dedupeId: string;
  purchaseId: string;
  purchaseDate: string;
  supplierName: string;
  paymentMethod: PaymentMethod;
  items: DiscordNotificationItem[];
  totalAmount: number;
  amountPaid: number;
  balanceDue: number;
  notes?: string;
}

export interface DiscordExpenseNotificationPayload {
  type: 'expense';
  dedupeId: string;
  expenseId: string;
  expenseDate: string;
  title: string;
  categoryName: string;
  amount: number;
  paymentMethod: PaymentMethod;
  notes?: string;
}

export interface DiscordLowInventoryItem {
  productId: string;
  productName: string;
  brandName?: string;
  sku?: string;
  currentStock: number;
  minStockLevel: number;
  maxStockLevel?: number;
  unit: string;
  suggestedOrderQty?: number;
  supplierId?: string;
  supplierName: string;
  supplierPhone?: string;
  supplierEmail?: string;
  supplierAddress?: string;
  replenishmentMessage: string;
}

export interface DiscordLowInventoryNotificationPayload {
  type: 'low_inventory';
  dedupeId: string;
  triggeredAt: string;
  totalAffectedCount?: number;
  items: DiscordLowInventoryItem[];
}

export type DiscordTransactionNotificationPayload =
  | DiscordSaleNotificationPayload
  | DiscordPurchaseNotificationPayload
  | DiscordExpenseNotificationPayload
  | DiscordLowInventoryNotificationPayload;
