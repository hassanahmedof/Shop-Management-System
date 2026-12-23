import { Ban, CheckCircle2, ChevronDown, ChevronRight, Edit3, Filter, Plus, RotateCcw, Search, Ticket, Trash2, Wallet, X } from 'lucide-react';
import { memo, useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { CompactExpandableRow, CompactSection } from '../components/CompactSection';
import { SearchableSelect, type SearchableSelectOption } from '../components/SearchableSelect';
import { SupplierEditModal } from '../components/SupplierEditModal';
import { useAuth } from '../contexts/AuthContext';
import { useShopData } from '../contexts/ShopDataContext';
import { useToast } from '../contexts/ToastContext';
import { fetchPurchaseItemsByPurchaseId } from '../services/ledgerQueryService';
import {
  computePurchaseBatchRemainingSummary,
  createPurchaseReturn,
} from '../services/purchaseReturnService';
import {
  computeTopActivityValues,
  queryOwnerCollectionSlice,
} from '../services/recordSearchService';
import {
  cancelPurchase,
  createPurchase,
  settlePurchaseBalance,
  type PurchaseLineDraft,
} from '../services/purchasesService';
import { createSupplier } from '../services/supplierService';
import type { PaymentMethod, Product, Purchase, PurchaseItem, Supplier } from '../types/shop';
import {
  formatDateDDMMYYYY,
  formatNumber,
  formatPKR,
  getKarachiDateIso,
  roundMoney,
  roundMoneyUp,
} from '../utils/formatters';
import {
  formatStockBreakdown,
  getAllowedPurchaseUnits,
  getDefaultPurchaseUnit,
  getEffectiveBaseUnit,
  isFractionalUnit,
  pluralizeUnit,
  roundStockQty,
} from '../utils/packaging';
import {
  resolveReorderDraftLine,
  resolveSupplierIdForDraft,
  type ReorderDraftPayload,
} from '../utils/reorderDraft';
import {
  getSafeUserErrorMessage,
  isPermissionDeniedError,
  isQuotaExhaustedError,
} from '../utils/userErrorMessage';

interface PurchaseRowDraft {
  key: string;
  productId: string;
  unitName: string;
  conversionFactor: number;
  quantity: string;
  purchasePricePerUnit: string;
  salePricePerUnit: string;
  initialSalePricePerUnit: number;
  expiryDate: string;
}

const EMPTY_PRODUCTS: Product[] = [];
const EMPTY_SUPPLIERS: Supplier[] = [];
const EMPTY_PURCHASE_ITEMS: PurchaseItem[] = [];
const EMPTY_PURCHASE_UNITS: ReturnType<typeof getAllowedPurchaseUnits> = [];

interface PurchaseDraftRowProps {
  row: PurchaseRowDraft;
  selectedProd?: Product;
  allowedUnits: ReturnType<typeof getAllowedPurchaseUnits>;
  isExpanded: boolean;
  frequentProductIds: string[];
  productOptions: SearchableSelectOption[];
  onToggleExpand: (rowKey: string) => void;
  onRemove: (rowKey: string) => void;
  onSelectProduct: (rowKey: string, productId: string) => void;
  onChangeUnit: (rowKey: string, unitName: string) => void;
  onChangeField: (
    rowKey: string,
    field: 'quantity' | 'purchasePricePerUnit' | 'salePricePerUnit' | 'expiryDate',
    value: string
  ) => void;
  onBlurMoney: (
    rowKey: string,
    field: 'purchasePricePerUnit' | 'salePricePerUnit',
    rawValue: string
  ) => void;
  onRefreshProducts: () => Promise<void>;
}

const PurchaseDraftRow = memo(function PurchaseDraftRow({
  row,
  selectedProd,
  allowedUnits,
  isExpanded,
  frequentProductIds,
  productOptions,
  onToggleExpand,
  onRemove,
  onSelectProduct,
  onChangeUnit,
  onChangeField,
  onBlurMoney,
  onRefreshProducts,
}: PurchaseDraftRowProps) {
  const baseUnit = getEffectiveBaseUnit(selectedProd);
  const displayUnit = row.unitName || baseUnit;
  const qty = Number(row.quantity) || 0;
  const rawCostStr = row.purchasePricePerUnit.trim();
  const parsedCost = rawCostStr === '' ? NaN : Number(rawCostStr);
  const cost = Number.isFinite(parsedCost) ? roundMoneyUp(parsedCost) : 0;
  const costInvalid =
    Boolean(selectedProd) && (!Number.isFinite(parsedCost) || parsedCost <= 0);
  const rawSellStr = row.salePricePerUnit.trim();
  const parsedSell = rawSellStr === '' ? NaN : Number(rawSellStr);
  const sellInvalid =
    Boolean(selectedProd) && (!Number.isFinite(parsedSell) || parsedSell < 0);
  const roundedSell = !sellInvalid ? roundMoneyUp(parsedSell) : 0;
  const sellBelowCost =
    Boolean(selectedProd) &&
    !costInvalid &&
    !sellInvalid &&
    roundedSell < cost;
  const sellChanged =
    Boolean(selectedProd) &&
    !sellInvalid &&
    roundedSell !== roundMoneyUp(row.initialSalePricePerUnit);
  const rowInlineError = costInvalid
    ? 'Purchase cost is required and must be greater than 0.'
    : sellInvalid
      ? 'Sell price is required.'
      : sellBelowCost
        ? `Sell price (${formatPKR(roundedSell)}) cannot be less than purchase cost (${formatPKR(cost)}).`
        : null;
  const lineTotal = roundMoneyUp(qty * Math.max(0, cost));
  const baseDelta = roundStockQty(qty * (row.conversionFactor || 1));
  const allowFractional = isFractionalUnit(displayUnit);

  return (
    <div
      className={`group last:rounded-b-[11px] touch-pan-y ${
        !isExpanded ? 'cm-row-auto-visibility' : ''
      }`}
    >
      <div className="flex items-center gap-2 px-3 py-2 min-h-[48px] hover:bg-[var(--cm-bg-hover)] touch-pan-y">
        <button
          type="button"
          onClick={() => onToggleExpand(row.key)}
          aria-expanded={isExpanded}
          className="flex-1 min-w-0 flex items-center justify-between gap-2 text-left cursor-pointer"
        >
          <div className="flex items-start gap-2 min-w-0 flex-1">
            <span className="text-[var(--cm-text-muted)] shrink-0 mt-0.5">
              {isExpanded ? (
                <ChevronDown className="w-4 h-4 text-[var(--cm-accent-text)]" />
              ) : (
                <ChevronRight className="w-4 h-4" />
              )}
            </span>
            <div className="min-w-0 flex-1">
              <div className="text-xs sm:text-sm font-medium text-[var(--cm-text-primary)] flex flex-wrap items-center gap-x-1.5 gap-y-0.5">
                <span className="whitespace-normal break-words leading-snug">
                  {selectedProd ? selectedProd.name : 'Select product...'}
                </span>
                {rowInlineError && (
                  <span className="text-[10px] font-semibold text-[var(--cm-danger)] shrink-0">
                    Check pricing
                  </span>
                )}
              </div>
              <div className="text-[11px] text-[var(--cm-text-muted)] font-mono-num tabular-nums whitespace-normal break-words leading-snug mt-0.5">
                {formatNumber(qty)} {displayUnit} ×{' '}
                {cost > 0 ? formatPKR(cost) : 'Cost required'}
                {selectedProd && !sellInvalid
                  ? ` · Sell ${formatPKR(roundedSell)}`
                  : ''}
                {selectedProd && row.conversionFactor > 1
                  ? ` (= +${formatNumber(baseDelta)} ${pluralizeUnit(baseUnit, baseDelta)})`
                  : ''}
                {row.expiryDate ? ` · Exp ${formatDateDDMMYYYY(row.expiryDate)}` : ''}
              </div>
            </div>
          </div>
          <div className="text-xs sm:text-sm font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] whitespace-nowrap shrink-0">
            {formatPKR(lineTotal)}
          </div>
        </button>
        <button
          type="button"
          onClick={() => onRemove(row.key)}
          aria-label="Remove product row"
          className="p-2 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] rounded-lg cursor-pointer shrink-0"
        >
          <Trash2 className="w-4 h-4" />
        </button>
      </div>

      {isExpanded && (
        <div className="px-3 py-2.5 cm-subtle border-t border-[var(--cm-border)] group-last:rounded-b-[11px] grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end touch-pan-y">
          <div className="sm:col-span-3">
            <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
              Product
            </label>
            <SearchableSelect
              size="sm"
              ariaLabel="Select purchased product"
              suggestionScope="product"
              suggestedValues={frequentProductIds}
              options={productOptions}
              value={row.productId}
              onChange={(val) => onSelectProduct(row.key, val)}
              placeholder="Search product..."
              searchPlaceholder="Type product name or brand..."
              noResultsMessage="No products found"
              onRefreshOptions={onRefreshProducts}
            />
          </div>

          <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 sm:col-span-9">
            <div>
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Purchase Unit
              </label>
              <select
                value={displayUnit}
                disabled={!selectedProd || allowedUnits.length <= 1}
                onChange={(e) => onChangeUnit(row.key, e.target.value)}
                className="cm-input w-full min-h-[38px] px-2 py-1.5 text-xs border rounded-lg disabled:opacity-70"
              >
                {allowedUnits.length === 0 ? (
                  <option value="">Unit</option>
                ) : (
                  allowedUnits.map((u) => (
                    <option key={u.unitName} value={u.unitName}>
                      {u.unitName}
                      {u.conversionQty > 1
                        ? ` (${formatNumber(u.conversionQty)} ${pluralizeUnit(baseUnit, u.conversionQty)})`
                        : ''}
                    </option>
                  ))
                )}
              </select>
            </div>

            <div>
              <label
                htmlFor={`purchase-qty-${row.key}`}
                className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1"
              >
                Qty ({displayUnit})
              </label>
              <input
                id={`purchase-qty-${row.key}`}
                type="number"
                min={allowFractional ? '0.001' : '1'}
                step={allowFractional ? '0.001' : '1'}
                value={row.quantity}
                onChange={(e) => onChangeField(row.key, 'quantity', e.target.value)}
                className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg font-mono-num"
              />
            </div>

            <div>
              <label
                htmlFor={`purchase-cost-${row.key}`}
                className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1"
              >
                Cost / {displayUnit} (PKR) *
              </label>
              <input
                id={`purchase-cost-${row.key}`}
                type="number"
                required
                min="0.01"
                step="0.01"
                placeholder="Required"
                aria-invalid={costInvalid}
                value={row.purchasePricePerUnit}
                onChange={(e) => onChangeField(row.key, 'purchasePricePerUnit', e.target.value)}
                onBlur={(e) => onBlurMoney(row.key, 'purchasePricePerUnit', e.target.value)}
                className={`cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg font-mono-num ${
                  costInvalid
                    ? 'border-[var(--cm-danger)] focus:ring-[var(--cm-danger)]'
                    : ''
                }`}
              />
            </div>

            <div>
              <label
                htmlFor={`purchase-sell-${row.key}`}
                className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1"
              >
                Sell / {displayUnit} (PKR) *
              </label>
              <input
                id={`purchase-sell-${row.key}`}
                type="number"
                required
                min="0.01"
                step="0.01"
                placeholder="Sell price"
                aria-invalid={sellInvalid || sellBelowCost}
                value={row.salePricePerUnit}
                onChange={(e) => onChangeField(row.key, 'salePricePerUnit', e.target.value)}
                onBlur={(e) => onBlurMoney(row.key, 'salePricePerUnit', e.target.value)}
                className={`cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg font-mono-num ${
                  sellInvalid || sellBelowCost
                    ? 'border-[var(--cm-danger)] focus:ring-[var(--cm-danger)]'
                    : ''
                }`}
              />
            </div>

            <div>
              <label
                htmlFor={`purchase-expiry-${row.key}`}
                className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1"
              >
                Batch Expiry
              </label>
              <input
                id={`purchase-expiry-${row.key}`}
                type="date"
                value={row.expiryDate}
                onChange={(e) => onChangeField(row.key, 'expiryDate', e.target.value)}
                className="cm-input w-full min-h-[38px] px-2 py-1.5 text-xs border rounded-lg font-mono-num"
              />
            </div>
          </div>

          {rowInlineError && (
            <div
              role="alert"
              className="sm:col-span-12 px-2.5 py-1.5 rounded-lg bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] text-[11px] font-medium text-[var(--cm-danger)]"
            >
              {rowInlineError}
            </div>
          )}

          {selectedProd && qty > 0 && (
            <div className="sm:col-span-12 flex flex-wrap items-center justify-between gap-2 pt-1.5 border-t border-[var(--cm-border)] text-[11px] font-mono-num tabular-nums text-[var(--cm-text-secondary)]">
              <span>
                Stock increase:{' '}
                <strong className="text-[var(--cm-success)]">
                  +{formatNumber(baseDelta)} {pluralizeUnit(baseUnit, baseDelta)}
                </strong>
                {baseDelta > 0 && (
                  <span className="ml-2 text-[var(--cm-text-muted)]">
                    · Unit cost: {formatPKR(roundMoney(lineTotal / baseDelta))} / {baseUnit}
                  </span>
                )}
                {sellChanged && !sellBelowCost && (
                  <span className="ml-2 text-[var(--cm-accent-text)] font-semibold">
                    · Updates sell price to {formatPKR(roundedSell)} / {displayUnit}
                  </span>
                )}
              </span>
              <span>
                Line Total: <strong className="text-[var(--cm-text-primary)]">{formatPKR(lineTotal)}</strong>
              </span>
            </div>
          )}
        </div>
      )}
    </div>
  );
});

interface SupplierRowProps {
  supplier: Supplier;
  firstUnpaidPo?: Purchase;
  supCredit: number;
  onEditSupplier: (supplier: Supplier) => void;
  onOpenSettle: (po: Purchase) => void;
  onFilterBySupplier: (supplierId: string) => void;
}

interface SupplierMobileRowProps extends SupplierRowProps {
  isExpanded: boolean;
  onToggleExpand: (supplierId: string) => void;
}

const SupplierMobileRow = memo(function SupplierMobileRow({
  supplier,
  firstUnpaidPo,
  supCredit,
  isExpanded,
  onToggleExpand,
  onEditSupplier,
  onOpenSettle,
  onFilterBySupplier,
}: SupplierMobileRowProps) {
  const hasDue = (supplier.outstandingBalance || 0) > 0;

  return (
    <CompactExpandableRow
      title={supplier.name}
      subtitle={[supplier.phone, supplier.email, supplier.address].filter(Boolean).join(' · ') || 'No contact on file'}
      rightPrimary={
        <span className={hasDue ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-success)]'}>
          {formatPKR(supplier.outstandingBalance)}
        </span>
      }
      rightSecondary={
        supCredit > 0 ? `Credit: ${formatPKR(supCredit)}` : hasDue ? 'Payment Due' : 'Settled'
      }
      isExpanded={isExpanded}
      onToggle={() => onToggleExpand(supplier.id)}
      expandedContent={
        <div className="space-y-2">
          <div className="grid grid-cols-2 gap-2 text-xs">
            <div>
              <span className="text-[var(--cm-text-muted)]">Purchased:</span>{' '}
              <span className="font-mono-num font-semibold text-[var(--cm-text-primary)]">
                {formatPKR(supplier.totalPurchased)}
              </span>
            </div>
            <div>
              <span className="text-[var(--cm-text-muted)]">Paid:</span>{' '}
              <span className="font-mono-num font-semibold text-[var(--cm-success)]">
                {formatPKR(supplier.totalPaid)}
              </span>
            </div>
            {supCredit > 0 && (
              <div className="col-span-2">
                <span className="text-[var(--cm-text-muted)]">Available Credit:</span>{' '}
                <span className="font-mono-num font-semibold text-[var(--cm-info)]">
                  {formatPKR(supCredit)}
                </span>
              </div>
            )}
          </div>
          <div className="flex items-center justify-end gap-2">
            <button
              type="button"
              onClick={() => onEditSupplier(supplier)}
              className="min-h-[36px] inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border rounded-lg cursor-pointer"
            >
              <Edit3 className="w-3.5 h-3.5" /> Edit
            </button>
            {firstUnpaidPo ? (
              <button
                type="button"
                onClick={() => onOpenSettle(firstUnpaidPo)}
                className="min-h-[36px] inline-flex items-center gap-1.5 px-3 py-1 text-xs font-semibold text-[var(--cm-accent-text)] cm-surface border border-[var(--cm-accent-border)] rounded-lg cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" /> Pay Due
              </button>
            ) : (
              <button
                type="button"
                onClick={() => onFilterBySupplier(supplier.id)}
                className="min-h-[36px] px-3 py-1 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border rounded-lg cursor-pointer"
              >
                Filter POs
              </button>
            )}
          </div>
        </div>
      }
    />
  );
});

const SupplierDesktopRow = memo(function SupplierDesktopRow({
  supplier,
  firstUnpaidPo,
  supCredit,
  onEditSupplier,
  onOpenSettle,
  onFilterBySupplier,
}: SupplierRowProps) {
  const hasDue = (supplier.outstandingBalance || 0) > 0;

  return (
    <tr className="cm-row-auto-visibility hover:bg-[var(--cm-bg-hover)]">
      <td className="py-2 px-3 font-medium text-[var(--cm-text-primary)]">{supplier.name}</td>
      <td className="py-2 px-3 font-mono-num tabular-nums text-xs text-[var(--cm-text-muted)]">
        {supplier.phone || '—'}
      </td>
      <td className="py-2 px-3 text-right font-mono-num tabular-nums text-[var(--cm-text-primary)]">
        {formatPKR(supplier.totalPurchased)}
      </td>
      <td className="py-2 px-3 text-right font-mono-num tabular-nums text-[var(--cm-success)]">
        {formatPKR(supplier.totalPaid)}
      </td>
      <td
        className={`py-2 px-3 text-right font-mono-num tabular-nums font-semibold ${
          hasDue ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-text-muted)]'
        }`}
      >
        {formatPKR(supplier.outstandingBalance)}
      </td>
      <td
        className={`py-2 px-3 text-right font-mono-num tabular-nums font-semibold ${
          supCredit > 0 ? 'text-[var(--cm-info)]' : 'text-[var(--cm-text-muted)]'
        }`}
      >
        {supCredit > 0 ? formatPKR(supCredit) : '—'}
      </td>
      <td
        className={`py-2 px-3 text-xs font-semibold whitespace-nowrap ${
          hasDue ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-success)]'
        }`}
      >
        {hasDue ? 'Payment Due' : 'Settled'}
      </td>
      <td className="py-2 px-3 text-right whitespace-nowrap">
        <div className="inline-flex items-center justify-end gap-2">
          <button
            type="button"
            aria-label={`Edit ${supplier.name}`}
            title="Edit supplier"
            onClick={() => onEditSupplier(supplier)}
            className="p-1 text-[var(--cm-text-muted)] hover:text-[var(--cm-accent-text)] rounded cursor-pointer"
          >
            <Edit3 className="w-3.5 h-3.5" />
          </button>
          {firstUnpaidPo ? (
            <button
              type="button"
              onClick={() => onOpenSettle(firstUnpaidPo)}
              className="inline-flex items-center gap-1 px-2.5 py-1 text-xs font-medium text-[var(--cm-accent-text)] border border-[var(--cm-border)] hover:bg-[var(--cm-accent-soft)] rounded cursor-pointer"
            >
              <CheckCircle2 className="w-3.5 h-3.5" /> Pay Due
            </button>
          ) : (
            <button
              type="button"
              onClick={() => onFilterBySupplier(supplier.id)}
              className="text-xs font-medium text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
            >
              View POs
            </button>
          )}
        </div>
      </td>
    </tr>
  );
});

interface PurchaseHistoryRowProps {
  purchase: Purchase;
  items: PurchaseItem[];
  supplierName: string;
  isCancelling: boolean;
  onOpenReturn: (po: Purchase) => void;
  onOpenSettle: (po: Purchase) => void;
  onCancelPurchase: (po: Purchase) => void;
}

interface PurchaseHistoryMobileRowProps extends PurchaseHistoryRowProps {
  isExpanded: boolean;
  onToggleExpand: (purchase: Purchase) => void;
}

const PurchaseHistoryMobileRow = memo(function PurchaseHistoryMobileRow({
  purchase,
  items,
  supplierName,
  isExpanded,
  isCancelling,
  onToggleExpand,
  onOpenReturn,
  onOpenSettle,
  onCancelPurchase,
}: PurchaseHistoryMobileRowProps) {
  const isCancelled = purchase.status === 'cancelled';

  return (
    <CompactExpandableRow
      dimmed={isCancelled}
      title={
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 whitespace-normal break-words leading-snug">
          <span className="font-mono-num shrink-0">{purchase.purchaseNumber}</span>
          <span className="text-[var(--cm-text-muted)]">·</span>
          <span className="font-normal text-[var(--cm-text-secondary)] whitespace-normal break-words leading-snug">
            {supplierName}
          </span>
        </span>
      }
      subtitle={`${formatDateDDMMYYYY(purchase.purchaseDate)} · ${items.length} items`}
      rightPrimary={formatPKR(purchase.totalAmount)}
      rightSecondary={
        isCancelled ? (
          <span className="text-[var(--cm-danger)]">Cancelled</span>
        ) : purchase.balanceDue > 0 ? (
          <span className="text-[var(--cm-warning)] font-semibold">
            Due: {formatPKR(purchase.balanceDue)}
          </span>
        ) : (
          <span className="text-[var(--cm-success)]">Paid</span>
        )
      }
      isExpanded={isExpanded}
      onToggle={() => onToggleExpand(purchase)}
      expandedContent={
        <div className="space-y-2">
          <div className="space-y-1 cm-surface border rounded-lg p-2">
            {items.map((item) => {
              const qtyDisp = item.unitName
                ? `${formatNumber(item.unitQuantity ?? item.quantity)} ${item.unitName}`
                : `×${formatNumber(item.quantity)}`;
              return (
                <div key={item.id} className="flex items-start justify-between gap-2 text-xs">
                  <span className="min-w-0 flex-1 whitespace-normal break-words leading-snug text-[var(--cm-text-primary)]">
                    {item.productName}{' '}
                    <span className="text-[var(--cm-text-muted)] font-mono-num whitespace-nowrap">
                      ({qtyDisp})
                    </span>
                    {item.expiryDate && (
                      <span className="ml-1 text-[10px] text-[var(--cm-warning)] font-mono-num whitespace-nowrap">
                        Exp {formatDateDDMMYYYY(item.expiryDate)}
                      </span>
                    )}
                  </span>
                  <span className="font-mono-num font-semibold text-[var(--cm-text-primary)] shrink-0">
                    {formatPKR(item.lineTotal)}
                  </span>
                </div>
              );
            })}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[var(--cm-text-secondary)]">
            <span>
              Paid: <strong className="font-mono-num text-[var(--cm-success)]">{formatPKR(purchase.amountPaid)}</strong>
            </span>
            {(purchase.creditApplied || 0) > 0 && (
              <span>
                Credit: <strong className="font-mono-num text-[var(--cm-info)]">{formatPKR(purchase.creditApplied || 0)}</strong>
              </span>
            )}
            {(purchase.returnedAmount || 0) > 0 && (
              <span>
                Returned: <strong className="font-mono-num text-[var(--cm-danger)]">{formatPKR(purchase.returnedAmount || 0)}</strong>
              </span>
            )}
            <span>
              Due: <strong className="font-mono-num text-[var(--cm-warning)]">{formatPKR(purchase.balanceDue)}</strong>
            </span>
          </div>
          {!isCancelled && (
            <div className="flex flex-wrap items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => onOpenReturn(purchase)}
                className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold text-[var(--cm-text-primary)] cm-surface border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" /> Return
              </button>
              {purchase.balanceDue > 0 && (
                <button
                  type="button"
                  onClick={() => onOpenSettle(purchase)}
                  className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1 text-xs font-semibold text-[var(--cm-accent-text)] cm-surface border border-[var(--cm-accent-border)] rounded-lg cursor-pointer"
                >
                  <CheckCircle2 className="w-3.5 h-3.5" /> Pay Due
                </button>
              )}
              <button
                type="button"
                disabled={isCancelling}
                onClick={() => onCancelPurchase(purchase)}
                className="min-h-[36px] inline-flex items-center gap-1 px-3 py-1 text-xs font-medium text-[var(--cm-danger)] bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg cursor-pointer disabled:opacity-50"
              >
                <Ban className="w-3.5 h-3.5" /> {isCancelling ? 'Cancelling...' : 'Cancel PO'}
              </button>
            </div>
          )}
        </div>
      }
    />
  );
});

const PurchaseHistoryDesktopRow = memo(function PurchaseHistoryDesktopRow({
  purchase,
  items,
  supplierName,
  isCancelling,
  onOpenReturn,
  onOpenSettle,
  onCancelPurchase,
}: PurchaseHistoryRowProps) {
  const summary = items
    .map((i) =>
      i.unitName
        ? `${i.productName} (${formatNumber(i.unitQuantity ?? i.quantity)} ${i.unitName})`
        : `${i.productName} ×${formatNumber(i.quantity)}`
    )
    .join(', ');
  const isCancelled = purchase.status === 'cancelled';

  return (
    <tr className={`cm-row-auto-visibility hover:bg-[var(--cm-bg-hover)] ${isCancelled ? 'opacity-60' : ''}`}>
      <td className="py-2 px-3 font-mono-num whitespace-nowrap text-xs text-[var(--cm-text-secondary)]">
        {formatDateDDMMYYYY(purchase.purchaseDate)}
      </td>
      <td className="py-2 px-3 font-mono-num text-xs font-medium text-[var(--cm-text-primary)]">
        <div>{purchase.purchaseNumber}</div>
        {(purchase.returnedAmount || 0) > 0 && (
          <div className="text-[10px] text-[var(--cm-danger)]">
            Returned {formatPKR(purchase.returnedAmount || 0)}
          </div>
        )}
      </td>
      <td className="py-2 px-3 text-[var(--cm-text-primary)]">{supplierName}</td>
      <td
        className="py-2 px-3 text-[var(--cm-text-secondary)] min-w-[180px] whitespace-normal break-words leading-snug line-clamp-2"
        title={summary}
      >
        {summary}
      </td>
      <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-text-primary)]">
        {formatPKR(purchase.totalAmount)}
      </td>
      <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-success)]">
        <div>{formatPKR(purchase.amountPaid)}</div>
        {(purchase.creditApplied || 0) > 0 && (
          <div className="text-[10px] text-[var(--cm-info)]">
            +{formatPKR(purchase.creditApplied || 0)} cr.
          </div>
        )}
      </td>
      <td
        className={`py-2 px-3 text-right font-mono-num font-semibold ${
          purchase.balanceDue > 0 ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-text-muted)]'
        }`}
      >
        {formatPKR(purchase.balanceDue)}
      </td>
      <td className="py-2 px-3 text-xs font-semibold">
        <span className={isCancelled ? 'text-[var(--cm-danger)]' : 'text-[var(--cm-success)]'}>
          {isCancelled ? 'Cancelled' : 'Completed'}
        </span>
      </td>
      <td className="py-2 px-3 text-right whitespace-nowrap">
        {!isCancelled && (
          <div className="inline-flex items-center gap-1">
            <button
              type="button"
              onClick={() => onOpenReturn(purchase)}
              className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-[var(--cm-text-secondary)] border border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)] rounded cursor-pointer"
              title="Return unsold products from this PO"
            >
              <RotateCcw className="w-3.5 h-3.5" /> Return
            </button>
            {purchase.balanceDue > 0 && (
              <button
                type="button"
                onClick={() => onOpenSettle(purchase)}
                className="inline-flex items-center gap-1 px-2 py-1 text-xs font-medium text-[var(--cm-accent-text)] border border-[var(--cm-border)] hover:bg-[var(--cm-accent-soft)] rounded cursor-pointer"
              >
                <CheckCircle2 className="w-3.5 h-3.5" /> Pay Due
              </button>
            )}
            <button
              type="button"
              disabled={isCancelling}
              onClick={() => onCancelPurchase(purchase)}
              className="inline-flex items-center gap-1 p-1.5 text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] rounded cursor-pointer disabled:opacity-50"
              title={isCancelling ? 'Cancelling purchase...' : 'Cancel purchase'}
            >
              <Ban className="w-4 h-4" />
              {isCancelling && (
                <span className="text-xs font-medium text-[var(--cm-danger)]">Cancelling...</span>
              )}
            </button>
          </div>
        )}
      </td>
    </tr>
  );
});

export interface PurchasesPageProps {
  pendingReorderDraft?: ReorderDraftPayload | null;
  onConsumeReorderDraft?: () => void;
}

export function PurchasesPage({
  pendingReorderDraft = null,
  onConsumeReorderDraft,
}: PurchasesPageProps = {}) {
  const { user, shopId } = useAuth();
  const activeShopId = shopId || user?.uid || '';
  const {
    products,
    suppliers,
    purchases,
    purchaseItems,
    purchaseReturns = [],
    supplierCredits = [],
    inventoryBatches = [],
    loading = false,
    hotWindowCutoffIso,
    ensureDateRangeLoaded,
    loadOlderPurchases,
    hasOlderPurchases,
    loadingOlderPurchases,
    loadOlderPurchaseReturns,
    hasOlderPurchaseReturns,
    loadingOlderPurchaseReturns,
    loadOlderSupplierCredits,
    hasOlderSupplierCredits,
    loadingOlderSupplierCredits,
    syncHistoricalPurchaseRecord,
  } = useShopData();
  const { showToast } = useToast();
  const todayIso = getKarachiDateIso();
  const [extraPurchaseItemsByPo, setExtraPurchaseItemsByPo] = useState<
    Record<string, PurchaseItem[]>
  >({});

  const [purchaseDate, setPurchaseDate] = useState(todayIso);
  const [supplierId, setSupplierId] = useState('');
  const [paymentMethod, setPaymentMethod] = useState<PaymentMethod>('Cash');
  const [amountPaid, setAmountPaid] = useState('');
  const [selectedCreditIds, setSelectedCreditIds] = useState<string[]>([]);
  const [notes, setNotes] = useState('');
  const [rows, setRows] = useState<PurchaseRowDraft[]>([]);
  const draftStateRef = useRef({
    rows,
    supplierId,
    selectedCreditIds,
    amountPaid,
    notes,
  });
  draftStateRef.current = {
    rows,
    supplierId,
    selectedCreditIds,
    amountPaid,
    notes,
  };
  const entrySectionRef = useRef<HTMLElement | null>(null);
  const lastAppliedDraftIdRef = useRef<string | null>(null);
  const [reorderDraftInfo, setReorderDraftInfo] = useState<{
    supplierName?: string;
    itemCount: number;
    missingCostCount: number;
    skippedCount: number;
    isMixedSuppliers?: boolean;
  } | null>(null);
  const [expandedRowKey, setExpandedRowKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const submitLockRef = useRef(false);
  const [cancellingPurchaseId, setCancellingPurchaseId] = useState<string | null>(null);
  const cancellingPurchaseIdRef = useRef<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  // Quick Add & Edit Supplier
  const [showNewSupplier, setShowNewSupplier] = useState(false);
  const [newSupName, setNewSupName] = useState('');
  const [newSupPhone, setNewSupPhone] = useState('');
  const [newSupEmail, setNewSupEmail] = useState('');
  const [newSupAddress, setNewSupAddress] = useState('');
  const [creatingSupplier, setCreatingSupplier] = useState(false);
  const creatingSupplierLockRef = useRef(false);
  const [editingSupplier, setEditingSupplier] = useState<Supplier | null>(null);

  // Filters & Mobile Expandable State
  const [search, setSearch] = useState('');
  const deferredSearch = useDeferredValue(search);
  const [filterSupplierId, setFilterSupplierId] = useState('');
  const [filterFrom, setFilterFrom] = useState('');
  const [filterTo, setFilterTo] = useState('');
  const [showMobileFilters, setShowMobileFilters] = useState(false);
  const [expandedSupplierId, setExpandedSupplierId] = useState<string | null>(null);
  const [expandedPurchaseId, setExpandedPurchaseId] = useState<string | null>(null);
  const expandedPurchaseIdRef = useRef<string | null>(null);
  useEffect(() => {
    expandedPurchaseIdRef.current = expandedPurchaseId;
  }, [expandedPurchaseId]);
  const [supplierRenderLimit, setSupplierRenderLimit] = useState(10);
  const [purchaseRenderLimit, setPurchaseRenderLimit] = useState(10);

  // Settle Balance Modal
  const [settlingPurchase, setSettlingPurchase] = useState<Purchase | null>(null);
  const [settleAmount, setSettleAmount] = useState('');
  const [settleMethod, setSettleMethod] = useState<PaymentMethod>('Cash');
  const [settleCreditIds, setSettleCreditIds] = useState<string[]>([]);
  const [settleErr, setSettleErr] = useState<string | null>(null);
  const [settling, setSettling] = useState(false);
  const settlingLockRef = useRef(false);

  // Purchase Return Modal
  const [returningPurchase, setReturningPurchase] = useState<Purchase | null>(null);
  const [returnDate, setReturnDate] = useState(todayIso);
  const [returnLineInputs, setReturnLineInputs] = useState<
    Record<string, { qty: string; unitName: string; conversionFactor: number; reason: string }>
  >({});
  const [returnSettlementMode, setReturnSettlementMode] = useState<
    'payable_reduction' | 'cash_refund' | 'supplier_credit' | 'mixed'
  >('supplier_credit');
  const [returnPaymentMethod, setReturnPaymentMethod] = useState<PaymentMethod>('Cash');
  const [returnPayableSplit, setReturnPayableSplit] = useState('0');
  const [returnCashSplit, setReturnCashSplit] = useState('0');
  const [returnCreditSplit, setReturnCreditSplit] = useState('0');
  const [returnNotes, setReturnNotes] = useState('');
  const [returnErr, setReturnErr] = useState<string | null>(null);
  const [submittingReturn, setSubmittingReturn] = useState(false);
  const returnLockRef = useRef(false);
  const [returnsTab, setReturnsTab] = useState<'returns' | 'credits'>('returns');
  const [expandedReturnId, setExpandedReturnId] = useState<string | null>(null);
  const [returnRenderLimit, setReturnRenderLimit] = useState(10);
  const [creditRenderLimit, setCreditRenderLimit] = useState(10);

  const [dbFallbackProducts, setDbFallbackProducts] = useState<Product[] | null>(null);
  const [dbFallbackSuppliers, setDbFallbackSuppliers] = useState<Supplier[] | null>(null);

  const activeProductsList = products.length > 0 ? products : dbFallbackProducts || EMPTY_PRODUCTS;
  const activeSuppliersList = suppliers.length > 0 ? suppliers : dbFallbackSuppliers || EMPTY_SUPPLIERS;

  const productMap = useMemo(
    () => new Map(activeProductsList.map((p) => [p.id, p])),
    [activeProductsList]
  );

  const allowedPurchaseUnitsByProductId = useMemo(() => {
    const map = new Map<string, ReturnType<typeof getAllowedPurchaseUnits>>();
    for (const p of activeProductsList) {
      map.set(p.id, getAllowedPurchaseUnits(p));
    }
    return map;
  }, [activeProductsList]);

  const productOptions = useMemo<SearchableSelectOption[]>(
    () =>
      activeProductsList
        .filter((p) => p.isActive !== false)
        .map((p) => {
          const defUnit = getDefaultPurchaseUnit(p);
          const bd = formatStockBreakdown(p.currentStock, p);
          return {
            value: p.id,
            label: p.name,
            subtitle: [p.brandName, p.categoryName, p.bottleSize].filter(Boolean).join(' · '),
            meta: `Stock: ${bd.summaryText} · ${defUnit.unitName}: ${formatPKR(defUnit.purchasePrice)}`,
            badge: p.currentStock <= 0 ? 'Out of Stock' : p.currentStock <= p.minStockLevel ? 'Low Stock' : 'In Stock',
            badgeTone: p.currentStock <= 0 ? 'danger' : p.currentStock <= p.minStockLevel ? 'warning' : 'success',
            keywords: [p.name, p.brandName, p.categoryName, p.supplierName, p.unit, defUnit.unitName].filter(Boolean),
          };
        }),
    [activeProductsList]
  );

  const supplierMap = useMemo(
    () => new Map(activeSuppliersList.map((s) => [s.id, s])),
    [activeSuppliersList]
  );

  const supplierOptions = useMemo<SearchableSelectOption[]>(
    () =>
      activeSuppliersList.map((s) => ({
        value: s.id,
        label: s.name,
        subtitle: s.phone ? `Phone: ${s.phone}` : s.email || s.address || 'No phone on file',
        meta: s.outstandingBalance > 0 ? `Balance Due: ${formatPKR(s.outstandingBalance)}` : 'Settled',
        badge: s.outstandingBalance > 0 ? 'Balance Due' : 'Settled',
        badgeTone: s.outstandingBalance > 0 ? 'warning' : 'success',
        keywords: [s.name, s.phone, s.email || '', s.address].filter(Boolean),
      })),
    [activeSuppliersList]
  );

  const paymentMethodOptions = useMemo<SearchableSelectOption[]>(
    () => [
      { value: 'Cash', label: 'Cash', subtitle: 'Drawer / physical cash payment' },
      { value: 'Online', label: 'Online', subtitle: 'Bank transfer / mobile wallet' },
    ],
    []
  );

  const frequentProductIds = useMemo(
    () => computeTopActivityValues(purchaseItems, (item) => item.productId, 5),
    [purchaseItems]
  );

  const frequentSupplierIds = useMemo(
    () =>
      computeTopActivityValues(
        purchases.filter((p) => p.status !== 'cancelled'),
        (p) => p.supplierId,
        5
      ),
    [purchases]
  );

  const handleRefreshProducts = useCallback(async () => {
    if (!activeShopId) return;
    const fetched = await queryOwnerCollectionSlice<Omit<Product, 'id'>>(activeShopId, 'products', 1000);
    setDbFallbackProducts(fetched);
  }, [activeShopId]);

  const handleRefreshSuppliers = useCallback(async () => {
    if (!activeShopId) return;
    const fetched = await queryOwnerCollectionSlice<Omit<Supplier, 'id'>>(activeShopId, 'suppliers', 1000);
    setDbFallbackSuppliers(fetched);
  }, [activeShopId]);

  const purchaseItemsByPo = useMemo(() => {
    const map = new Map<string, PurchaseItem[]>();
    const seenByPo = new Map<string, Set<string>>();
    const pushItem = (item: PurchaseItem) => {
      let seen = seenByPo.get(item.purchaseId);
      if (!seen) {
        seen = new Set<string>();
        seenByPo.set(item.purchaseId, seen);
      }
      if (seen.has(item.id)) return;
      seen.add(item.id);
      const arr = map.get(item.purchaseId) || [];
      arr.push(item);
      map.set(item.purchaseId, arr);
    };
    for (const item of purchaseItems) {
      pushItem(item);
    }
    for (const extraList of Object.values(extraPurchaseItemsByPo)) {
      for (const item of extraList) {
        pushItem(item);
      }
    }
    return map;
  }, [purchaseItems, extraPurchaseItemsByPo]);

  useEffect(() => {
    if (filterFrom && filterFrom < hotWindowCutoffIso) {
      void ensureDateRangeLoaded(filterFrom, filterTo || todayIso, [
        'purchases',
        'purchaseItems',
      ]);
    }
  }, [filterFrom, filterTo, todayIso, hotWindowCutoffIso, ensureDateRangeLoaded]);

  useEffect(() => {
    if (!pendingReorderDraft) return;
    if (lastAppliedDraftIdRef.current === pendingReorderDraft.id) return;
    if (loading && activeProductsList.length === 0) return;

    const currentDraft = draftStateRef.current;
    const hasExistingDraftContent =
      currentDraft.rows.some((r) => Boolean(r.productId)) ||
      Boolean(currentDraft.supplierId) ||
      currentDraft.selectedCreditIds.length > 0 ||
      Boolean(currentDraft.amountPaid.trim()) ||
      Boolean(currentDraft.notes.trim());
    if (
      hasExistingDraftContent &&
      typeof window !== 'undefined' &&
      !window.confirm('Replace your current purchase draft with the low-stock reorder items?')
    ) {
      lastAppliedDraftIdRef.current = pendingReorderDraft.id;
      onConsumeReorderDraft?.();
      return;
    }

    const baseStamp = Date.now();
    const nextRows: PurchaseRowDraft[] = [];
    let skippedCount = 0;
    pendingReorderDraft.items.forEach((item, index) => {
      const prod = productMap.get(item.productId);
      if (!prod || prod.isActive === false) {
        skippedCount += 1;
        return;
      }
      const line = resolveReorderDraftLine(prod, item.suggestedBaseQty);
      nextRows.push({
        key: `reorder-${baseStamp}-${index}-${prod.id}`,
        productId: line.productId,
        unitName: line.unitName,
        conversionFactor: line.conversionFactor,
        quantity: String(line.quantity),
        purchasePricePerUnit:
          line.purchasePricePerUnit > 0 ? String(line.purchasePricePerUnit) : '',
        salePricePerUnit: String(line.salePricePerUnit),
        initialSalePricePerUnit: line.initialSalePricePerUnit,
        expiryDate: line.expiryDate,
      });
    });

    lastAppliedDraftIdRef.current = pendingReorderDraft.id;
    onConsumeReorderDraft?.();

    if (nextRows.length === 0) {
      setError('No active low-stock products were available to add to this reorder draft.');
      return;
    }

    const matchedSupplierId = resolveSupplierIdForDraft(pendingReorderDraft, activeSuppliersList);
    const matchedSupplierName = matchedSupplierId
      ? supplierMap.get(matchedSupplierId)?.name
      : pendingReorderDraft.supplierName;
    const missingCostCount = nextRows.filter((r) => !r.purchasePricePerUnit).length;

    setSupplierId(matchedSupplierId);
    setSelectedCreditIds([]);
    setAmountPaid('');
    setError(null);
    setSuccess(null);
    setNotes(pendingReorderDraft.notes || 'Drafted from low-stock reorder watchlist');
    setRows(nextRows);

    const firstRowNeedingCost = nextRows.find((r) => !r.purchasePricePerUnit);
    setExpandedRowKey(
      firstRowNeedingCost
        ? firstRowNeedingCost.key
        : nextRows.length === 1
          ? nextRows[0].key
          : null
    );
    setReorderDraftInfo({
      supplierName: matchedSupplierName,
      itemCount: nextRows.length,
      missingCostCount,
      skippedCount,
      isMixedSuppliers: Boolean(pendingReorderDraft.isMixedSuppliers),
    });

    showToast({
      id: 'reorder-draft-loaded',
      title: 'Reorder draft ready',
      message: matchedSupplierName
        ? `${nextRows.length} low-stock ${nextRows.length === 1 ? 'item' : 'items'} loaded for ${matchedSupplierName}.`
        : `${nextRows.length} low-stock ${nextRows.length === 1 ? 'item' : 'items'} loaded. Select a supplier to save.`,
      tone: 'success',
      durationMs: 3500,
    });

    if (typeof entrySectionRef.current?.scrollIntoView === 'function') {
      entrySectionRef.current.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }, [
    pendingReorderDraft,
    loading,
    activeProductsList.length,
    activeSuppliersList,
    productMap,
    supplierMap,
    onConsumeReorderDraft,
    showToast,
  ]);

  const ensurePurchaseItemsLoaded = useCallback(
    async (purchase: Purchase) => {
      const existing = purchaseItemsByPo.get(purchase.id) || [];
      if (!activeShopId || purchase.itemCount <= 0 || existing.length >= purchase.itemCount) {
        return;
      }
      try {
        const fetched = await fetchPurchaseItemsByPurchaseId(activeShopId, purchase.id);
        if (fetched.length > 0) {
          setExtraPurchaseItemsByPo((prev) => ({
            ...prev,
            [purchase.id]: fetched,
          }));
        }
      } catch (err) {
        console.warn('Failed to load historical purchase items:', err);
      }
    },
    [activeShopId, purchaseItemsByPo]
  );

  const openCreditsBySupplier = useMemo(() => {
    const map = new Map<string, typeof supplierCredits>();
    for (const c of supplierCredits) {
      if (c.status === 'exhausted' || Math.round(c.remainingAmount || 0) <= 0) continue;
      const arr = map.get(c.supplierId) || [];
      arr.push(c);
      map.set(c.supplierId, arr);
    }
    return map;
  }, [supplierCredits]);

  const openCreditsTotalBySupplier = useMemo(() => {
    const totals = new Map<string, number>();
    for (const [supId, list] of openCreditsBySupplier.entries()) {
      totals.set(
        supId,
        list.reduce((acc, c) => acc + Math.max(0, Math.round(c.remainingAmount || 0)), 0)
      );
    }
    return totals;
  }, [openCreditsBySupplier]);

  const totalPurchaseAmount = useMemo(() => {
    let total = 0;
    for (const r of rows) {
      const qty = Number(r.quantity) || 0;
      const cost = roundMoneyUp(Number(r.purchasePricePerUnit) || 0);
      if (r.productId && qty > 0) {
        total = roundMoneyUp(total + roundMoneyUp(qty * cost));
      }
    }
    return total;
  }, [rows]);

  const supplierOpenCredits = useMemo(
    () => (supplierId ? openCreditsBySupplier.get(supplierId) || [] : []),
    [supplierId, openCreditsBySupplier]
  );

  const selectedCreditTotal = useMemo(() => {
    if (!supplierOpenCredits.length || !selectedCreditIds.length) return 0;
    const picked = new Set(selectedCreditIds);
    const rawSum = supplierOpenCredits
      .filter((c) => picked.has(c.id))
      .reduce((acc, c) => acc + Math.max(0, Math.round(c.remainingAmount || 0)), 0);
    return Math.min(totalPurchaseAmount, rawSum);
  }, [supplierOpenCredits, selectedCreditIds, totalPurchaseAmount]);

  const maxCashAfterCredit = Math.max(0, roundMoneyUp(totalPurchaseAmount - selectedCreditTotal));
  const parsedPaid =
    amountPaid === '' ? maxCashAfterCredit : Math.max(0, roundMoneyUp(Number(amountPaid) || 0));
  const balanceDue = Math.max(
    0,
    roundMoneyUp(totalPurchaseAmount - selectedCreditTotal - parsedPaid)
  );

  const updateRowProduct = useCallback(
    (key: string, productId: string) => {
      const prod = productMap.get(productId);
      const defUnit = prod ? getDefaultPurchaseUnit(prod) : null;
      const defCost = defUnit ? roundMoneyUp(defUnit.purchasePrice) : 0;
      const defSell = defUnit ? roundMoneyUp(defUnit.salePrice) : 0;
      const safeExpiry =
        prod?.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(prod.expiryDate) ? prod.expiryDate : '';
      setRows((prev) =>
        prev.map((r) =>
          r.key === key
            ? {
                ...r,
                productId,
                unitName: defUnit ? defUnit.unitName : '',
                conversionFactor: defUnit ? defUnit.conversionQty : 1,
                purchasePricePerUnit: defCost > 0 ? String(defCost) : '',
                salePricePerUnit: defUnit ? String(defSell) : '',
                initialSalePricePerUnit: defSell,
                expiryDate: safeExpiry,
              }
            : r
        )
      );
    },
    [productMap]
  );

  const updateRowUnit = useCallback(
    (key: string, newUnitName: string) => {
      setRows((prev) =>
        prev.map((r) => {
          if (r.key !== key) return r;
          const prod = productMap.get(r.productId);
          if (!prod) return r;
          const allowed = getAllowedPurchaseUnits(prod);
          const picked = allowed.find((u) => u.unitName === newUnitName);
          if (!picked) return r;
          const pickedCost = roundMoneyUp(picked.purchasePrice);
          const pickedSell = roundMoneyUp(picked.salePrice);
          return {
            ...r,
            unitName: picked.unitName,
            conversionFactor: picked.conversionQty,
            purchasePricePerUnit: pickedCost > 0 ? String(pickedCost) : '',
            salePricePerUnit: String(pickedSell),
            initialSalePricePerUnit: pickedSell,
          };
        })
      );
    },
    [productMap]
  );

  const handleToggleDraftRowExpand = useCallback((rowKey: string) => {
    setExpandedRowKey((cur) => (cur === rowKey ? null : rowKey));
  }, []);

  const handleRemoveDraftRow = useCallback((rowKey: string) => {
    setRows((prev) => prev.filter((r) => r.key !== rowKey));
    setExpandedRowKey((cur) => (cur === rowKey ? null : cur));
  }, []);

  const handleChangeDraftField = useCallback(
    (
      rowKey: string,
      field: 'quantity' | 'purchasePricePerUnit' | 'salePricePerUnit' | 'expiryDate',
      value: string
    ) => {
      setRows((prev) =>
        prev.map((r) => (r.key === rowKey ? { ...r, [field]: value } : r))
      );
    },
    []
  );

  const handleBlurDraftMoney = useCallback(
    (
      rowKey: string,
      field: 'purchasePricePerUnit' | 'salePricePerUnit',
      rawValue: string
    ) => {
      const raw = rawValue.trim();
      if (!raw) return;
      const num = Number(raw);
      const isValid = field === 'purchasePricePerUnit' ? num > 0 : num >= 0;
      if (Number.isFinite(num) && isValid) {
        setRows((prev) =>
          prev.map((r) =>
            r.key === rowKey ? { ...r, [field]: String(roundMoneyUp(num)) } : r
          )
        );
      }
    },
    []
  );

  const handleToggleSupplierExpand = useCallback((supId: string) => {
    setExpandedSupplierId((cur) => (cur === supId ? null : supId));
  }, []);

  const handleFilterBySupplier = useCallback((supId: string) => {
    setFilterSupplierId(supId);
  }, []);

  const handleTogglePurchaseHistoryExpand = useCallback(
    (purchase: Purchase) => {
      const willExpand = expandedPurchaseIdRef.current !== purchase.id;
      expandedPurchaseIdRef.current = willExpand ? purchase.id : null;
      setExpandedPurchaseId(willExpand ? purchase.id : null);
      if (willExpand) {
        void ensurePurchaseItemsLoaded(purchase);
      }
    },
    [ensurePurchaseItemsLoaded]
  );

  const handleQuickAddPurchaseProduct = (productId: string) => {
    const prod = productMap.get(productId);
    if (!prod) return;
    setError(null);
    setSuccess(null);

    const defUnit = getDefaultPurchaseUnit(prod);
    const defCost = roundMoneyUp(defUnit.purchasePrice);
    const defSell = roundMoneyUp(defUnit.salePrice);
    const safeExpiry =
      prod.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(prod.expiryDate) ? prod.expiryDate : '';
    const existing = rows.find(
      (r) => r.productId === productId && r.unitName === defUnit.unitName
    );
    if (existing) {
      const curQty = Math.max(1, Number(existing.quantity) || 1);
      const nextQty = roundStockQty(curQty + 1);
      setRows((prev) => {
        const updated = { ...existing, quantity: String(nextQty) };
        return [updated, ...prev.filter((r) => r.key !== existing.key)];
      });
      setExpandedRowKey(existing.key);
      showToast({
        id: 'purchase-product-added',
        title: 'Product updated in purchase',
        message: `${prod.name} (×${formatNumber(nextQty)} ${defUnit.unitName})`,
        tone: 'success',
        durationMs: 2000,
      });
      return;
    }

    const newKey = `po-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setRows((prev) => [
      {
        key: newKey,
        productId,
        unitName: defUnit.unitName,
        conversionFactor: defUnit.conversionQty,
        quantity: '1',
        purchasePricePerUnit: defCost > 0 ? String(defCost) : '',
        salePricePerUnit: String(defSell),
        initialSalePricePerUnit: defSell,
        expiryDate: safeExpiry,
      },
      ...prev.filter((r) => Boolean(r.productId)),
    ]);
    setExpandedRowKey(newKey);
    showToast({
      id: 'purchase-product-added',
      title: 'Product added to purchase',
      message: `${prod.name} (${defUnit.unitName} · ${defCost > 0 ? formatPKR(defCost) : 'Enter cost'})`,
      tone: 'success',
      durationMs: 2000,
    });
  };

  const formatPurchaseSaveError = (err: unknown, hasSellPriceEdit: boolean): string => {
    if (isQuotaExhaustedError(err)) {
      return getSafeUserErrorMessage(err, 'Failed to save purchase.');
    }
    if (hasSellPriceEdit && isPermissionDeniedError(err)) {
      return 'You do not have permission to update product sell prices during purchase. Keep the existing sell price unchanged to save this purchase.';
    }
    return getSafeUserErrorMessage(err, 'Failed to save purchase.');
  };

  const handleSavePurchase = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || submitLockRef.current) return;
    setError(null);
    setSuccess(null);

    if (!/^\d{4}-\d{2}-\d{2}$/.test(purchaseDate.trim())) {
      setError('Please select a valid purchase date.');
      return;
    }

    if (!supplierId) {
      setError('Please select or create a supplier.');
      return;
    }

    const activeRows = rows.filter((r) => r.productId);
    if (activeRows.length === 0) {
      setError('Search and add at least one product to record a purchase.');
      return;
    }

    const items: PurchaseLineDraft[] = [];
    for (const r of activeRows) {
      const prodName = productMap.get(r.productId)?.name || 'selected product';
      const qty = roundStockQty(Number(r.quantity));
      if (!Number.isFinite(qty) || qty <= 0) {
        setExpandedRowKey(r.key);
        setError(`Enter a valid quantity greater than 0 for "${prodName}".`);
        return;
      }

      const rawCost = r.purchasePricePerUnit.trim();
      const parsedCost = rawCost === '' ? NaN : Number(rawCost);
      if (!Number.isFinite(parsedCost) || parsedCost <= 0) {
        setExpandedRowKey(r.key);
        setError(`Purchase cost is required and must be greater than 0 for "${prodName}".`);
        return;
      }
      const unitCost = roundMoneyUp(parsedCost);

      const rawSell = r.salePricePerUnit.trim();
      const parsedSell = rawSell === '' ? NaN : Number(rawSell);
      if (!Number.isFinite(parsedSell) || parsedSell < 0) {
        setExpandedRowKey(r.key);
        setError(`Enter a valid sell price for "${prodName}".`);
        return;
      }
      const unitSell = roundMoneyUp(parsedSell);

      if (unitSell < unitCost) {
        setExpandedRowKey(r.key);
        setError(
          `Sell price (${formatPKR(unitSell)}) cannot be less than purchase cost (${formatPKR(unitCost)}) for "${prodName}".`
        );
        return;
      }

      const trimmedExpiry = r.expiryDate.trim();
      if (trimmedExpiry && !/^\d{4}-\d{2}-\d{2}$/.test(trimmedExpiry)) {
        setExpandedRowKey(r.key);
        setError(`Enter a valid batch expiry date for "${prodName}".`);
        return;
      }

      const sellChanged = unitSell !== roundMoneyUp(r.initialSalePricePerUnit);
      items.push({
        productId: r.productId,
        unitName: r.unitName || undefined,
        conversionFactor: r.conversionFactor || 1,
        expiryDate: trimmedExpiry,
        quantity: qty,
        purchasePricePerUnit: unitCost,
        ...(sellChanged ? { salePricePerUnit: unitSell } : {}),
      });
    }

    if (parsedPaid > maxCashAfterCredit) {
      setError(
        `Amount paid (${formatPKR(parsedPaid)}) plus selected supplier credit (${formatPKR(selectedCreditTotal)}) cannot exceed total purchase amount (${formatPKR(totalPurchaseAmount)}).`
      );
      return;
    }

    const hasSellPriceEdit = items.some((item) => item.salePricePerUnit !== undefined);
    submitLockRef.current = true;
    setSubmitting(true);
    try {
      await createPurchase(activeShopId, {
        purchaseDate: purchaseDate.trim(),
        supplierId,
        paymentMethod,
        amountPaid: parsedPaid,
        applyCreditIds: selectedCreditIds,
        notes,
        items,
      });
      setRows([]);
      setExpandedRowKey(null);
      setReorderDraftInfo(null);
      setAmountPaid('');
      setSelectedCreditIds([]);
      setNotes('');
      setSuccess('Purchase recorded, FIFO batch & inventory increased, and supplier balance updated.');
      showToast({
        title: 'Purchase saved',
        message: 'FIFO inventory batch & supplier balance updated.',
        tone: 'success',
      });
    } catch (err) {
      setError(formatPurchaseSaveError(err, hasSellPriceEdit));
    } finally {
      submitLockRef.current = false;
      setSubmitting(false);
    }
  };

  const handleCreateSupplier = async () => {
    if (!activeShopId || !newSupName.trim() || creatingSupplierLockRef.current) return;
    setError(null);
    creatingSupplierLockRef.current = true;
    setCreatingSupplier(true);
    try {
      const id = await createSupplier(activeShopId, {
        name: newSupName.trim(),
        phone: newSupPhone.trim(),
        address: newSupAddress.trim(),
        email: newSupEmail.trim(),
        notes: '',
      });
      setSupplierId(id);
      setNewSupName('');
      setNewSupPhone('');
      setNewSupEmail('');
      setNewSupAddress('');
      setShowNewSupplier(false);
    } catch (err) {
      const msg = getSafeUserErrorMessage(err, 'Failed to create supplier.');
      setError(msg);
      showToast({
        title: 'Supplier Not Added',
        message: msg,
        tone: 'warning',
        durationMs: 4000,
      });
    } finally {
      creatingSupplierLockRef.current = false;
      setCreatingSupplier(false);
    }
  };

  const settleOpenCredits = useMemo(() => {
    if (!settlingPurchase) return [];
    const list = openCreditsBySupplier.get(settlingPurchase.supplierId) || [];
    return list.filter(
      (c) => !Array.isArray(c.appliedPurchaseIds) || !c.appliedPurchaseIds.includes(settlingPurchase.id)
    );
  }, [settlingPurchase, openCreditsBySupplier]);

  const settleCreditAppliedPreview = useMemo(() => {
    if (!settlingPurchase || !settleCreditIds.length) return 0;
    const picked = new Set(settleCreditIds);
    const raw = settleOpenCredits
      .filter((c) => picked.has(c.id))
      .reduce((acc, c) => acc + Math.max(0, Math.round(c.remainingAmount || 0)), 0);
    return Math.min(roundMoneyUp(settlingPurchase.balanceDue), raw);
  }, [settlingPurchase, settleOpenCredits, settleCreditIds]);

  const openSettleModal = useCallback((po: Purchase) => {
    setSettlingPurchase(po);
    setSettleCreditIds([]);
    setSettleAmount(String(roundMoneyUp(po.balanceDue)));
    setSettleMethod('Cash');
    setSettleErr(null);
  }, []);

  const handleSettle = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || !settlingPurchase || settlingLockRef.current) return;
    setSettleErr(null);
    const cashPay = roundMoneyUp(Math.max(0, Number(settleAmount) || 0));
    if (cashPay <= 0 && settleCreditIds.length === 0) {
      setSettleErr('Enter a payment amount or select at least one supplier credit.');
      return;
    }
    settlingLockRef.current = true;
    setSettling(true);
    try {
      await settlePurchaseBalance(activeShopId, settlingPurchase, cashPay, settleMethod, {
        applyCreditIds: settleCreditIds,
      });
      if (settlingPurchase.purchaseDate < hotWindowCutoffIso) {
        await syncHistoricalPurchaseRecord(settlingPurchase.id);
      }
      setSettlingPurchase(null);
      setSettleCreditIds([]);
      showToast({
        title: 'Purchase balance updated',
        message: `${settlingPurchase.purchaseNumber} settled successfully.`,
        tone: 'success',
      });
    } catch (err) {
      setSettleErr(getSafeUserErrorMessage(err, 'Failed to record payment.'));
    } finally {
      settlingLockRef.current = false;
      setSettling(false);
    }
  };

  const returningPoSummaries = useMemo(() => {
    if (!returningPurchase) return [];
    const poItems = purchaseItemsByPo.get(returningPurchase.id) || [];
    const poBatches = inventoryBatches.filter((b) => b.purchaseId === returningPurchase.id);
    return computePurchaseBatchRemainingSummary(poItems, poBatches, productMap);
  }, [returningPurchase, purchaseItemsByPo, inventoryBatches, productMap]);

  const returnCalculatedPreview = useMemo(() => {
    let totalAmount = 0;
    const lineTotals = new Map<string, number>();
    const lineBaseQtys = new Map<string, number>();
    for (const row of returningPoSummaries) {
      const inp = returnLineInputs[row.purchaseItem.id];
      const qty = roundStockQty(Number(inp?.qty) || 0);
      const conv = roundStockQty(Number(inp?.conversionFactor) || 1);
      const baseQty = roundStockQty(qty * conv);
      if (baseQty <= 0) continue;
      const itemUnreturnedCap = roundStockQty(
        Math.max(0, row.originalBaseQty - row.alreadyReturnedBaseQty)
      );
      const lineAmt =
        baseQty >= itemUnreturnedCap
          ? row.remainingReturnableAmount
          : Math.min(
              row.remainingReturnableAmount,
              Math.max(0, Math.round(baseQty * row.unitCostInBase))
            );
      lineTotals.set(row.purchaseItem.id, lineAmt);
      lineBaseQtys.set(row.purchaseItem.id, baseQty);
      totalAmount += lineAmt;
    }
    return { totalAmount, lineTotals, lineBaseQtys };
  }, [returningPoSummaries, returnLineInputs]);

  const openReturnModal = useCallback(
    async (po: Purchase) => {
      setReturningPurchase(po);
      setReturnDate(todayIso);
      setReturnNotes('');
      setReturnErr(null);
      setReturnPayableSplit('0');
      setReturnCashSplit('0');
      setReturnCreditSplit('0');
      setReturnPaymentMethod('Cash');
      setReturnSettlementMode(po.balanceDue > 0 ? 'payable_reduction' : 'supplier_credit');
      await ensurePurchaseItemsLoaded(po);
      const items = purchaseItemsByPo.get(po.id) || [];
      const initial: Record<
        string,
        { qty: string; unitName: string; conversionFactor: number; reason: string }
      > = {};
      for (const item of items) {
        const prod = productMap.get(item.productId);
        const baseUnit = getEffectiveBaseUnit(prod);
        initial[item.id] = {
          qty: '',
          unitName: baseUnit,
          conversionFactor: 1,
          reason: 'Low demand',
        };
      }
      setReturnLineInputs(initial);
    },
    [todayIso, ensurePurchaseItemsLoaded, purchaseItemsByPo, productMap]
  );

  useEffect(() => {
    if (!returningPurchase) return;
    setReturnLineInputs((prev) => {
      let changed = false;
      const next = { ...prev };
      for (const s of returningPoSummaries) {
        if (!next[s.purchaseItem.id]) {
          const prod = productMap.get(s.purchaseItem.productId);
          next[s.purchaseItem.id] = {
            qty: '',
            unitName: getEffectiveBaseUnit(prod),
            conversionFactor: 1,
            reason: 'Low demand',
          };
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [returningPurchase, returningPoSummaries, productMap]);

  const resolvedReturnAmounts = useMemo(() => {
    const total = returnCalculatedPreview.totalAmount;
    const poDue = Math.max(0, Math.round(returningPurchase?.balanceDue || 0));
    if (total <= 0) {
      return { payable: 0, cash: 0, credit: 0, diff: 0 };
    }
    if (returnSettlementMode === 'payable_reduction') {
      const payable = Math.min(total, poDue);
      const credit = Math.max(0, total - payable);
      return { payable, cash: 0, credit, diff: 0 };
    }
    if (returnSettlementMode === 'cash_refund') {
      return { payable: 0, cash: total, credit: 0, diff: 0 };
    }
    if (returnSettlementMode === 'supplier_credit') {
      return { payable: 0, cash: 0, credit: total, diff: 0 };
    }
    const payable = Math.max(0, Math.round(Number(returnPayableSplit) || 0));
    const cash = Math.max(0, Math.round(Number(returnCashSplit) || 0));
    const credit = Math.max(0, Math.round(Number(returnCreditSplit) || 0));
    return { payable, cash, credit, diff: total - (payable + cash + credit) };
  }, [
    returningPurchase,
    returnCalculatedPreview.totalAmount,
    returnSettlementMode,
    returnPayableSplit,
    returnCashSplit,
    returnCreditSplit,
  ]);

  const handleSubmitReturn = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!activeShopId || !returningPurchase || returnLockRef.current) return;
    setReturnErr(null);

    const itemsPayload: Array<{
      purchaseItemId: string;
      batchId: string;
      unitName?: string;
      conversionFactor?: number;
      quantity: number;
      reason: string;
    }> = [];

    for (const row of returningPoSummaries) {
      const inp = returnLineInputs[row.purchaseItem.id];
      const qty = roundStockQty(Number(inp?.qty) || 0);
      if (qty <= 0) continue;
      if (!row.batch) {
        setReturnErr(`No active batch found for "${row.purchaseItem.productName}".`);
        return;
      }
      const conv = roundStockQty(Number(inp?.conversionFactor) || 1);
      const baseQty = roundStockQty(qty * conv);
      if (baseQty > row.returnableBaseQty) {
        setReturnErr(
          `Return quantity for "${row.purchaseItem.productName}" (${baseQty}) exceeds returnable limit (${row.returnableBaseQty}).`
        );
        return;
      }
      if (!(inp?.reason || '').trim()) {
        setReturnErr(`Please enter a return reason for "${row.purchaseItem.productName}".`);
        return;
      }
      itemsPayload.push({
        purchaseItemId: row.purchaseItem.id,
        batchId: row.batch.id,
        unitName: inp.unitName,
        conversionFactor: conv,
        quantity: qty,
        reason: inp.reason.trim(),
      });
    }

    if (itemsPayload.length === 0) {
      setReturnErr('Enter a return quantity for at least one item.');
      return;
    }

    const { payable, cash, credit, diff } = resolvedReturnAmounts;
    if (diff !== 0) {
      setReturnErr(
        `Settlement split must equal total return value (${formatPKR(returnCalculatedPreview.totalAmount)}).`
      );
      return;
    }
    if (payable > Math.round(returningPurchase.balanceDue || 0)) {
      setReturnErr(
        `Payable reduction (${formatPKR(payable)}) cannot exceed PO balance due (${formatPKR(returningPurchase.balanceDue)}).`
      );
      return;
    }

    returnLockRef.current = true;
    setSubmittingReturn(true);
    try {
      const res = await createPurchaseReturn(activeShopId, {
        purchaseId: returningPurchase.id,
        returnDate,
        paymentMethod: returnPaymentMethod,
        payableReductionAmount: payable,
        cashRefundAmount: cash,
        supplierCreditAmount: credit,
        notes: returnNotes,
        items: itemsPayload,
      });
      if (returningPurchase.purchaseDate < hotWindowCutoffIso) {
        await syncHistoricalPurchaseRecord(returningPurchase.id);
      }
      setReturningPurchase(null);
      showToast({
        title: 'Purchase return recorded',
        message: `${res.returnNumber} · ${formatPKR(res.totalReturnAmount)} adjusted.`,
        tone: 'success',
      });
    } catch (err) {
      setReturnErr(getSafeUserErrorMessage(err, 'Failed to record purchase return.'));
    } finally {
      returnLockRef.current = false;
      setSubmittingReturn(false);
    }
  };

  const handleCancelPurchase = useCallback(
    async (purchase: Purchase) => {
      if (!activeShopId || cancellingPurchaseIdRef.current) return;
      setError(null);
      cancellingPurchaseIdRef.current = purchase.id;
      setCancellingPurchaseId(purchase.id);
      try {
        await cancelPurchase(activeShopId, purchase, 'Cancelled from purchase history', {
          preloadedItems: purchaseItemsByPo.get(purchase.id),
          knownPurchaseBatches: inventoryBatches.filter((b) => b.purchaseId === purchase.id),
        });
        if (purchase.purchaseDate < hotWindowCutoffIso) {
          await syncHistoricalPurchaseRecord(purchase.id);
        }
        showToast({
          title: 'Purchase cancelled',
          message: `${purchase.purchaseNumber} cancelled and stock reversed.`,
          tone: 'success',
        });
      } catch (err) {
        const msg = getSafeUserErrorMessage(err, 'Failed to cancel purchase.');
        setError(msg);
        showToast({
          title: 'Cannot cancel purchase',
          message: msg,
          tone: 'error',
        });
      } finally {
        cancellingPurchaseIdRef.current = null;
        setCancellingPurchaseId(null);
      }
    },
    [
      activeShopId,
      purchaseItemsByPo,
      inventoryBatches,
      hotWindowCutoffIso,
      syncHistoricalPurchaseRecord,
      showToast,
    ]
  );

  const purchaseSearchHaystackMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const p of purchases) {
      const items = purchaseItemsByPo.get(p.id) || [];
      const liveSupName = supplierMap.get(p.supplierId)?.name || p.supplierName;
      const productNames = items.map((i) => i.productName).join(' ');
      map.set(
        p.id,
        `${p.purchaseNumber} ${liveSupName} ${p.supplierName} ${productNames}`.toLowerCase()
      );
    }
    return map;
  }, [purchases, purchaseItemsByPo, supplierMap]);

  const filteredPurchases = useMemo(() => {
    const q = deferredSearch.trim().toLowerCase();
    return purchases.filter((p) => {
      if (filterSupplierId && p.supplierId !== filterSupplierId) return false;
      if (filterFrom && p.purchaseDate < filterFrom) return false;
      if (filterTo && p.purchaseDate > filterTo) return false;
      if (q && !(purchaseSearchHaystackMap.get(p.id) || '').includes(q)) return false;
      return true;
    });
  }, [purchases, purchaseSearchHaystackMap, deferredSearch, filterSupplierId, filterFrom, filterTo]);

  const supplierStats = useMemo(() => {
    const totalPurchased = suppliers.reduce((acc, s) => roundMoney(acc + (s.totalPurchased || 0)), 0);
    const totalPaid = suppliers.reduce((acc, s) => roundMoney(acc + (s.totalPaid || 0)), 0);
    const totalOwed = suppliers.reduce((acc, s) => roundMoney(acc + (s.outstandingBalance || 0)), 0);
    const totalCredits = supplierCredits
      .filter((c) => c.status !== 'exhausted' && Math.round(c.remainingAmount || 0) > 0)
      .reduce((acc, c) => acc + Math.max(0, Math.round(c.remainingAmount || 0)), 0);
    const withBalanceCount = suppliers.filter((s) => (s.outstandingBalance || 0) > 0).length;

    const openUnpaidBySupplier = new Map<string, Purchase>();
    let openUnpaidCount = 0;
    for (const p of purchases) {
      if (p.status !== 'cancelled' && p.balanceDue > 0) {
        openUnpaidCount += 1;
        if (!openUnpaidBySupplier.has(p.supplierId)) {
          openUnpaidBySupplier.set(p.supplierId, p);
        }
      }
    }

    const sortedSuppliers = [...suppliers].sort((a, b) => {
      const balDiff = (b.outstandingBalance || 0) - (a.outstandingBalance || 0);
      if (balDiff !== 0) return balDiff;
      return a.name.localeCompare(b.name);
    });

    return {
      totalPurchased,
      totalPaid,
      totalOwed,
      totalCredits,
      withBalanceCount,
      openUnpaidCount,
      openUnpaidBySupplier,
      sortedSuppliers,
    };
  }, [suppliers, purchases, supplierCredits]);

  const [showUnpaidOnly, setShowUnpaidOnly] = useState(false);

  useEffect(() => {
    setPurchaseRenderLimit(10);
  }, [deferredSearch, filterSupplierId, filterFrom, filterTo, showUnpaidOnly]);

  const visiblePurchases = useMemo(
    () =>
      showUnpaidOnly
        ? filteredPurchases.filter((p) => p.status !== 'cancelled' && p.balanceDue > 0)
        : filteredPurchases,
    [filteredPurchases, showUnpaidOnly]
  );

  const renderedSuppliers = useMemo(
    () => supplierStats.sortedSuppliers.slice(0, supplierRenderLimit),
    [supplierStats.sortedSuppliers, supplierRenderLimit]
  );

  const renderedPurchases = useMemo(
    () => visiblePurchases.slice(0, purchaseRenderLimit),
    [visiblePurchases, purchaseRenderLimit]
  );

  const renderedPurchaseReturns = useMemo(
    () => purchaseReturns.slice(0, returnRenderLimit),
    [purchaseReturns, returnRenderLimit]
  );

  const renderedSupplierCredits = useMemo(
    () => supplierCredits.slice(0, creditRenderLimit),
    [supplierCredits, creditRenderLimit]
  );

  return (
    <div className="space-y-4">
      {/* Supplier Balances Summary Card */}
      <CompactSection
        title="Supplier Balances"
        subtitle="Payables across registered suppliers"
        icon={<Wallet className="w-4 h-4 text-[var(--cm-accent-text)]" />}
        collapsible={true}
        defaultOpen={true}
        summary={
          <span
            className={
              supplierStats.totalOwed > 0
                ? 'text-[var(--cm-warning)] font-semibold'
                : 'text-[var(--cm-success)] font-semibold'
            }
          >
            Owed: {formatPKR(supplierStats.totalOwed)}
          </span>
        }
        actions={
          supplierStats.openUnpaidCount > 0 ? (
            <button
              type="button"
              onClick={() => setShowUnpaidOnly((v) => !v)}
              className={`px-2.5 py-1 text-xs font-semibold rounded-md border transition-colors whitespace-nowrap cursor-pointer ${
                showUnpaidOnly
                  ? 'bg-[var(--cm-warning-soft)] border-[var(--cm-warning-border)] text-[var(--cm-warning)]'
                  : 'cm-surface border hover:bg-[var(--cm-bg-hover)] text-[var(--cm-text-secondary)]'
              }`}
            >
              {showUnpaidOnly ? 'Pending Only' : `Pending (${supplierStats.openUnpaidCount})`}
            </button>
          ) : undefined
        }
        bodyClassName="p-3.5 sm:p-4"
      >
        <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Total Owed</div>
            <div
              className={`text-sm sm:text-xl font-bold font-mono-num tabular-nums break-words ${
                supplierStats.totalOwed > 0 ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-success)]'
              }`}
            >
              {formatPKR(supplierStats.totalOwed)}
            </div>
            <div className="text-[11px] text-[var(--cm-text-muted)]">
              {supplierStats.totalOwed > 0 ? 'Upcoming dues' : 'All settled'}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Supplier Credits</div>
            <div className="text-sm sm:text-xl font-bold font-mono-num tabular-nums text-[var(--cm-info)] break-words">
              {formatPKR(supplierStats.totalCredits)}
            </div>
            <div className="text-[11px] text-[var(--cm-text-muted)]">
              Available on next PO
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">With Balance</div>
            <div className="text-sm sm:text-xl font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)]">
              {supplierStats.withBalanceCount} / {suppliers.length}
            </div>
            <div className="text-[11px] text-[var(--cm-text-muted)]">
              {supplierStats.openUnpaidCount} unpaid POs
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Total Purchased</div>
            <div className="text-sm sm:text-xl font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] break-words">
              {formatPKR(supplierStats.totalPurchased)}
            </div>
          </div>

          <div className="min-w-0">
            <div className="text-[11px] font-medium text-[var(--cm-text-muted)]">Total Paid</div>
            <div className="text-sm sm:text-xl font-bold font-mono-num tabular-nums text-[var(--cm-success)] break-words">
              {formatPKR(supplierStats.totalPaid)}
            </div>
          </div>
        </div>
      </CompactSection>

      {/* Purchase Entry Form */}
      <section ref={entrySectionRef} className="cm-surface border rounded-xl p-3.5 sm:p-4 space-y-3.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 className="text-sm sm:text-base font-semibold text-[var(--cm-text-primary)]">
              Purchase &amp; Stock Entry
            </h2>
            <p className="text-[11px] sm:text-xs text-[var(--cm-text-muted)]">
              Purchase in Pack, Carton, Crate, or Base Unit. Stock auto-converts and creates a FIFO cost lot.
            </p>
          </div>
          {rows.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setRows([]);
                setExpandedRowKey(null);
                setReorderDraftInfo(null);
              }}
              className="text-xs font-medium text-[var(--cm-text-muted)] hover:text-[var(--cm-danger)] cursor-pointer"
            >
              Clear ({formatNumber(rows.length)})
            </button>
          )}
        </div>

        {reorderDraftInfo && (
          <div
            role="status"
            className={`p-3 rounded-lg border text-xs text-[var(--cm-text-primary)] flex items-start justify-between gap-2 ${
              reorderDraftInfo.isMixedSuppliers
                ? 'bg-[var(--cm-warning-soft,var(--cm-accent-soft))] border-[var(--cm-warning-border,var(--cm-accent-border))]'
                : 'bg-[var(--cm-accent-soft)] border-[var(--cm-accent-border)]'
            }`}
          >
            <div className="space-y-0.5 min-w-0">
              <div
                className={`font-semibold ${
                  reorderDraftInfo.isMixedSuppliers
                    ? 'text-[var(--cm-warning)]'
                    : 'text-[var(--cm-accent-text)]'
                }`}
              >
                Reorder draft pre-filled ({reorderDraftInfo.itemCount}{' '}
                {reorderDraftInfo.itemCount === 1 ? 'item' : 'items'}
                {reorderDraftInfo.supplierName ? ` · ${reorderDraftInfo.supplierName}` : ''})
              </div>
              {reorderDraftInfo.isMixedSuppliers && (
                <div className="text-[11px] font-medium text-[var(--cm-warning)]">
                  This draft combines items from multiple suppliers. Select the right supplier for this PO before saving, or use the per-supplier Draft PO buttons on Dashboard.
                </div>
              )}
              <div className="text-[11px] text-[var(--cm-text-secondary)]">
                {reorderDraftInfo.supplierName
                  ? 'Review quantities and costs in each row, then tap Save Purchase.'
                  : 'Select a supplier, review quantities and costs, then tap Save Purchase.'}
                {reorderDraftInfo.missingCostCount > 0
                  ? ` ${reorderDraftInfo.missingCostCount} ${reorderDraftInfo.missingCostCount === 1 ? 'item needs' : 'items need'} purchase cost.`
                  : ''}
                {reorderDraftInfo.skippedCount > 0
                  ? ` ${reorderDraftInfo.skippedCount} inactive ${reorderDraftInfo.skippedCount === 1 ? 'item was' : 'items were'} skipped.`
                  : ''}
              </div>
            </div>
            <button
              type="button"
              onClick={() => setReorderDraftInfo(null)}
              aria-label="Dismiss reorder draft notice"
              className="p-1 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] rounded cursor-pointer shrink-0"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {error && (
          <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
            {error}
          </div>
        )}
        {success && (
          <div className="p-3 bg-[var(--cm-success-soft)] border border-[var(--cm-success-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-success)] flex items-center gap-2">
            <CheckCircle2 className="w-4 h-4 shrink-0" />
            <span>{success}</span>
          </div>
        )}

        <form noValidate onSubmit={handleSavePurchase} className="space-y-3.5">
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-2.5 sm:gap-3">
            <div>
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Purchase Date *
              </label>
              <input
                type="date"
                required
                value={purchaseDate}
                onChange={(e) => setPurchaseDate(e.target.value)}
                className="cm-input w-full min-h-[40px] px-2.5 py-1.5 text-xs sm:text-sm border rounded-lg font-mono-num"
              />
            </div>

            <div>
              <span className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Payment
              </span>
              <div className="grid grid-cols-2 gap-1 p-1 bg-[var(--cm-bg-subtle)] rounded-lg border border-[var(--cm-border)] min-h-[40px]">
                {(['Cash', 'Online'] as PaymentMethod[]).map((method) => (
                  <button
                    key={method}
                    type="button"
                    onClick={() => setPaymentMethod(method)}
                    className={`text-xs font-semibold rounded-md transition-colors cursor-pointer whitespace-nowrap ${
                      paymentMethod === method
                        ? 'cm-surface border text-[var(--cm-accent-text)] shadow-2xs'
                        : 'text-[var(--cm-text-secondary)] hover:text-[var(--cm-text-primary)]'
                    }`}
                  >
                    {method}
                  </button>
                ))}
              </div>
            </div>

            <div className="col-span-2 lg:col-span-1">
              <div className="flex items-center justify-between mb-1">
                <label className="text-[11px] font-medium text-[var(--cm-text-secondary)]">Supplier *</label>
                <button
                  type="button"
                  onClick={() => setShowNewSupplier((v) => !v)}
                  className="text-[11px] font-semibold text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                >
                  + New Supplier
                </button>
              </div>
              <SearchableSelect
                required
                size="sm"
                ariaLabel="Select supplier"
                suggestionScope="supplier"
                suggestedValues={frequentSupplierIds}
                options={supplierOptions}
                value={supplierId}
                onChange={(val) => {
                  setSupplierId(val);
                  setSelectedCreditIds([]);
                }}
                placeholder="Search supplier..."
                searchPlaceholder="Type supplier name or phone..."
                noResultsMessage="No matching suppliers found"
                onRefreshOptions={handleRefreshSuppliers}
              />
            </div>

            <div className="col-span-2 lg:col-span-1">
              <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
                Amount Paid (PKR)
              </label>
              <input
                type="number"
                min={0}
                step="0.01"
                placeholder={`Remaining (${maxCashAfterCredit})`}
                value={amountPaid}
                onChange={(e) => setAmountPaid(e.target.value)}
                onBlur={(e) => {
                  const raw = e.target.value.trim();
                  if (!raw) return;
                  const num = Number(raw);
                  if (Number.isFinite(num) && num >= 0) {
                    setAmountPaid(String(roundMoneyUp(num)));
                  }
                }}
                className="cm-input w-full min-h-[40px] px-3 py-1.5 text-sm border rounded-lg font-mono-num"
              />
            </div>
          </div>

          {supplierOpenCredits.length > 0 && (
            <div className="p-3 rounded-xl border border-[var(--cm-info-border,var(--cm-accent-border))] bg-[var(--cm-bg-subtle)] space-y-2">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-[var(--cm-text-primary)]">
                  <Ticket className="w-3.5 h-3.5 text-[var(--cm-info)]" />
                  <span>Available Supplier Credits ({formatNumber(supplierOpenCredits.length)})</span>
                </div>
                {selectedCreditTotal > 0 && (
                  <span className="text-xs font-semibold font-mono-num text-[var(--cm-info)]">
                    Applied: {formatPKR(selectedCreditTotal)}
                  </span>
                )}
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-2">
                {supplierOpenCredits.map((c) => {
                  const checked = selectedCreditIds.includes(c.id);
                  return (
                    <label
                      key={c.id}
                      className={`flex items-center justify-between gap-2 px-2.5 py-2 rounded-lg border text-xs cursor-pointer transition-colors ${
                        checked
                          ? 'cm-surface border-[var(--cm-accent-border)] bg-[var(--cm-accent-soft)]'
                          : 'cm-surface border-[var(--cm-border)] hover:bg-[var(--cm-bg-hover)]'
                      }`}
                    >
                      <span className="flex items-center gap-2 min-w-0">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={(e) => {
                            setSelectedCreditIds((prev) =>
                              e.target.checked ? [...prev, c.id] : prev.filter((id) => id !== c.id)
                            );
                          }}
                          className="rounded border-[var(--cm-border-strong)]"
                        />
                        <span className="min-w-0 whitespace-normal break-words leading-snug">
                          <span className="font-mono-num font-semibold text-[var(--cm-text-primary)]">
                            {c.creditNumber}
                          </span>
                          <span className="block text-[10px] text-[var(--cm-text-muted)]">
                            {formatDateDDMMYYYY(c.creditDate)} · From {c.sourceReturnNumber}
                          </span>
                        </span>
                      </span>
                      <span className="font-mono-num font-bold text-[var(--cm-info)] shrink-0">
                        {formatPKR(c.remainingAmount)}
                      </span>
                    </label>
                  );
                })}
              </div>
            </div>
          )}

          {showNewSupplier && (
            <div className="p-3 cm-subtle border rounded-lg grid grid-cols-1 sm:grid-cols-5 gap-2 items-end">
              <div>
                <label className="block text-xs text-[var(--cm-text-secondary)] mb-1">Supplier Name *</label>
                <input
                  type="text"
                  value={newSupName}
                  onChange={(e) => setNewSupName(e.target.value)}
                  placeholder="e.g., Metro Distributors"
                  className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--cm-text-secondary)] mb-1">Phone</label>
                <input
                  type="text"
                  value={newSupPhone}
                  onChange={(e) => setNewSupPhone(e.target.value)}
                  placeholder="0300-1234567"
                  className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--cm-text-secondary)] mb-1">Email</label>
                <input
                  type="email"
                  value={newSupEmail}
                  onChange={(e) => setNewSupEmail(e.target.value)}
                  placeholder="orders@supplier.pk"
                  className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg"
                />
              </div>
              <div>
                <label className="block text-xs text-[var(--cm-text-secondary)] mb-1">Address</label>
                <input
                  type="text"
                  value={newSupAddress}
                  onChange={(e) => setNewSupAddress(e.target.value)}
                  placeholder="City / Market"
                  className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-sm border rounded-lg"
                />
              </div>
              <div className="flex gap-2">
                <button
                  type="button"
                  disabled={creatingSupplier}
                  onClick={() => void handleCreateSupplier()}
                  className="min-h-[38px] px-3 py-1.5 text-xs font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {creatingSupplier ? 'Saving...' : 'Save'}
                </button>
                <button
                  type="button"
                  disabled={creatingSupplier}
                  onClick={() => setShowNewSupplier(false)}
                  className="min-h-[38px] px-3 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] cm-surface border rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
              </div>
            </div>
          )}

          {/* Quick Add Purchase Product Bar */}
          <div className="p-3 bg-[var(--cm-accent-soft)] border border-[var(--cm-accent-border)] rounded-xl space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label
                htmlFor="quick-add-purchase-product"
                className="block text-xs font-semibold text-[var(--cm-text-primary)]"
              >
                Quick Add Product
              </label>
              <button
                type="button"
                onClick={() => {
                  const key = `po-${Date.now()}`;
                  setRows((prev) => [
                    {
                      key,
                      productId: '',
                      unitName: '',
                      conversionFactor: 1,
                      quantity: '1',
                      purchasePricePerUnit: '',
                      salePricePerUnit: '',
                      initialSalePricePerUnit: 0,
                      expiryDate: '',
                    },
                    ...prev,
                  ]);
                  setExpandedRowKey(key);
                }}
                className="inline-flex items-center gap-1 text-[11px] font-semibold text-[var(--cm-accent-text)] cursor-pointer"
              >
                <Plus className="w-3 h-3" /> Blank Row
              </button>
            </div>
            <SearchableSelect
              inputId="quick-add-purchase-product"
              ariaLabel="Quick add purchase product"
              suggestionScope="product"
              suggestedValues={frequentProductIds}
              options={productOptions}
              value=""
              onChange={(val) => {
                if (val) handleQuickAddPurchaseProduct(val);
              }}
              placeholder="Search products by name, brand or category..."
              searchPlaceholder="Search products by name, brand or category..."
              noResultsMessage="No products found"
              onRefreshOptions={handleRefreshProducts}
            />
          </div>

          {/* Compact Collapsible Purchased Products List */}
          {rows.length === 0 ? (
            <div className="border border-dashed border-[var(--cm-border-strong)] rounded-xl py-4 px-3 text-center text-xs text-[var(--cm-text-muted)]">
              No products added yet. Search above to add products to this purchase.
            </div>
          ) : (
            <div className="border border-[var(--cm-border)] rounded-xl cm-surface">
              <div className="px-3 py-2 bg-[var(--cm-bg-subtle)] border-b border-[var(--cm-border)] rounded-t-[11px] flex items-center justify-between text-[11px] font-semibold text-[var(--cm-text-secondary)]">
                <span>Purchased Items ({formatNumber(rows.length)})</span>
                <span>Tap row to edit unit, cost, sell price or expiry</span>
              </div>
              <div className="divide-y divide-[var(--cm-border)]">
                {rows.map((row) => {
                  const selectedProd = productMap.get(row.productId);
                  const allowedUnits = selectedProd
                    ? allowedPurchaseUnitsByProductId.get(selectedProd.id) || EMPTY_PURCHASE_UNITS
                    : EMPTY_PURCHASE_UNITS;
                  const isExpanded = expandedRowKey === row.key || !row.productId;
                  return (
                    <PurchaseDraftRow
                      key={row.key}
                      row={row}
                      selectedProd={selectedProd}
                      allowedUnits={allowedUnits}
                      isExpanded={isExpanded}
                      frequentProductIds={frequentProductIds}
                      productOptions={productOptions}
                      onToggleExpand={handleToggleDraftRowExpand}
                      onRemove={handleRemoveDraftRow}
                      onSelectProduct={updateRowProduct}
                      onChangeUnit={updateRowUnit}
                      onChangeField={handleChangeDraftField}
                      onBlurMoney={handleBlurDraftMoney}
                      onRefreshProducts={handleRefreshProducts}
                    />
                  );
                })}
              </div>
            </div>
          )}

          <div>
            <label className="block text-[11px] font-medium text-[var(--cm-text-secondary)] mb-1">
              Notes (Optional)
            </label>
            <input
              type="text"
              maxLength={500}
              placeholder="Invoice reference or delivery details"
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              className="cm-input w-full min-h-[40px] px-3 py-1.5 text-sm border rounded-lg"
            />
          </div>

          {/* Sticky Bottom Purchase Summary & Save Bar */}
          <div className="sticky bottom-2 z-20 cm-surface backdrop-blur-md border rounded-xl shadow-md px-3.5 py-2.5 sm:px-4 flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
            <div className="min-w-0 flex flex-wrap items-center gap-x-3 gap-y-1 sm:gap-x-6">
              <div className="min-w-0">
                <div className="text-[11px] text-[var(--cm-text-muted)] font-mono-num tabular-nums leading-tight">
                  {formatNumber(rows.filter((r) => Boolean(r.productId)).length)} items · Total
                </div>
                <div className="text-sm sm:text-lg font-bold font-mono-num tabular-nums text-[var(--cm-text-primary)] leading-tight">
                  {formatPKR(totalPurchaseAmount)}
                </div>
              </div>
              {selectedCreditTotal > 0 && (
                <div className="border-l border-[var(--cm-border)] pl-3 sm:pl-4">
                  <div className="text-[11px] text-[var(--cm-text-muted)] leading-tight">Credit Applied</div>
                  <div className="text-xs sm:text-sm font-bold font-mono-num tabular-nums leading-tight text-[var(--cm-info)]">
                    {formatPKR(selectedCreditTotal)}
                  </div>
                </div>
              )}
              <div className="border-l border-[var(--cm-border)] pl-3 sm:pl-4">
                <div className="text-[11px] text-[var(--cm-text-muted)] leading-tight">Balance Due</div>
                <div
                  className={`text-xs sm:text-sm font-bold font-mono-num tabular-nums leading-tight ${
                    balanceDue > 0 ? 'text-[var(--cm-warning)]' : 'text-[var(--cm-success)]'
                  }`}
                >
                  {formatPKR(balanceDue)}
                </div>
              </div>
            </div>

            <button
              type="submit"
              disabled={submitting || activeProductsList.length === 0}
              className="min-h-[44px] px-4 sm:px-5 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] active:scale-[0.98] disabled:opacity-50 rounded-lg cursor-pointer whitespace-nowrap shrink-0"
            >
              {submitting ? 'Saving...' : 'Save Purchase'}
            </button>
          </div>
        </form>
      </section>

      {/* Supplier Balances Breakdown */}
      {suppliers.length > 0 && (
        <CompactSection
          title="Supplier-Wise Balances"
          summary={`Owed: ${formatPKR(supplierStats.totalOwed)}`}
          collapsible={true}
          defaultOpen={false}
        >
          {/* Mobile Expandable Supplier List */}
          <div className="md:hidden divide-y divide-[var(--cm-border)]">
            {renderedSuppliers.map((s) => (
              <SupplierMobileRow
                key={s.id}
                supplier={s}
                firstUnpaidPo={supplierStats.openUnpaidBySupplier.get(s.id)}
                supCredit={openCreditsTotalBySupplier.get(s.id) || 0}
                isExpanded={expandedSupplierId === s.id}
                onToggleExpand={handleToggleSupplierExpand}
                onEditSupplier={setEditingSupplier}
                onOpenSettle={openSettleModal}
                onFilterBySupplier={handleFilterBySupplier}
              />
            ))}
          </div>

          {/* Desktop Dense Table */}
          <div className="hidden md:block overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                  <th className="py-2.5 px-3">Supplier</th>
                  <th className="py-2.5 px-3">Phone</th>
                  <th className="py-2.5 px-3 text-right">Total Purchased</th>
                  <th className="py-2.5 px-3 text-right">Total Paid</th>
                  <th className="py-2.5 px-3 text-right">Outstanding</th>
                  <th className="py-2.5 px-3 text-right">Credit</th>
                  <th className="py-2.5 px-3">Status</th>
                  <th className="py-2.5 px-3 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                {renderedSuppliers.map((s) => (
                  <SupplierDesktopRow
                    key={s.id}
                    supplier={s}
                    firstUnpaidPo={supplierStats.openUnpaidBySupplier.get(s.id)}
                    supCredit={openCreditsTotalBySupplier.get(s.id) || 0}
                    onEditSupplier={setEditingSupplier}
                    onOpenSettle={openSettleModal}
                    onFilterBySupplier={handleFilterBySupplier}
                  />
                ))}
              </tbody>
            </table>
          </div>
          {supplierStats.sortedSuppliers.length > renderedSuppliers.length && (
            <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
              <span className="text-[var(--cm-text-muted)] font-mono-num">
                Showing {formatNumber(renderedSuppliers.length)} of {formatNumber(supplierStats.sortedSuppliers.length)} suppliers
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setSupplierRenderLimit((n) => n + 10)}
                  className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                >
                  Show {Math.min(10, supplierStats.sortedSuppliers.length - renderedSuppliers.length)} more
                </button>
                <button
                  type="button"
                  onClick={() => setSupplierRenderLimit(supplierStats.sortedSuppliers.length)}
                  className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                >
                  Show all ({formatNumber(supplierStats.sortedSuppliers.length)})
                </button>
              </div>
            </div>
          )}
        </CompactSection>
      )}

      {/* Purchase History */}
      <CompactSection
        title="Purchase History"
        summary={`${formatNumber(visiblePurchases.length)} orders`}
        collapsible={true}
        defaultOpen={false}
        actions={
          <button
            type="button"
            onClick={() => setShowMobileFilters((v) => !v)}
            aria-label={showMobileFilters ? 'Hide filters' : 'Show filters'}
            aria-expanded={showMobileFilters}
            title={showMobileFilters ? 'Hide filters' : 'Filters'}
            className="lg:hidden min-h-[36px] min-w-[36px] sm:min-w-0 flex items-center justify-center gap-1.5 px-2 sm:px-2.5 py-1.5 text-xs font-medium text-[var(--cm-text-secondary)] bg-[var(--cm-bg-subtle)] hover:bg-[var(--cm-bg-hover)] border border-[var(--cm-border)] rounded-md cursor-pointer"
          >
            <Filter className="w-4 h-4 sm:w-3.5 sm:h-3.5 shrink-0" />
            <span className="hidden sm:inline">{showMobileFilters ? 'Hide' : 'Filters'}</span>
          </button>
        }
      >
        <div className="p-3 sm:p-4 border-b border-[var(--cm-border)] space-y-2">
          <div className="grid grid-cols-1 lg:grid-cols-12 gap-2">
            <div className="relative lg:col-span-4">
              <Search className="w-4 h-4 text-[var(--cm-text-muted)] absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                placeholder="Search PO #, supplier, product..."
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="cm-input w-full min-h-[38px] pl-9 pr-3 py-1.5 text-sm border rounded-lg"
              />
            </div>
            <div
              className={`${
                showMobileFilters ? 'grid' : 'hidden lg:grid'
              } lg:col-span-8 grid-cols-2 sm:grid-cols-3 gap-2`}
            >
              <div className="col-span-2 sm:col-span-1">
                <SearchableSelect
                  size="sm"
                  ariaLabel="Filter by supplier"
                  suggestionScope="supplier"
                  suggestedValues={frequentSupplierIds}
                  options={supplierOptions}
                  value={filterSupplierId}
                  onChange={(val) => setFilterSupplierId(val)}
                  emptyOptionLabel="All Suppliers"
                  placeholder="All Suppliers"
                  searchPlaceholder="Search supplier..."
                  onRefreshOptions={handleRefreshSuppliers}
                />
              </div>
              <input
                type="date"
                value={filterFrom}
                onChange={(e) => setFilterFrom(e.target.value)}
                className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-xs border rounded-lg font-mono-num"
              />
              <input
                type="date"
                value={filterTo}
                onChange={(e) => setFilterTo(e.target.value)}
                className="cm-input w-full min-h-[38px] px-2.5 py-1.5 text-xs border rounded-lg font-mono-num"
              />
            </div>
          </div>
        </div>

        {visiblePurchases.length === 0 ? (
          <div className="p-6 text-center text-xs sm:text-sm text-[var(--cm-text-muted)]">
            {showUnpaidOnly ? 'No pending unpaid purchase orders match your filters.' : 'No purchases recorded yet.'}
          </div>
        ) : (
          <>
            {/* Mobile Compact Expandable List */}
            <div className="md:hidden divide-y divide-[var(--cm-border)]">
              {renderedPurchases.map((p) => (
                <PurchaseHistoryMobileRow
                  key={p.id}
                  purchase={p}
                  items={purchaseItemsByPo.get(p.id) || EMPTY_PURCHASE_ITEMS}
                  supplierName={supplierMap.get(p.supplierId)?.name || p.supplierName}
                  isExpanded={expandedPurchaseId === p.id}
                  isCancelling={cancellingPurchaseId === p.id}
                  onToggleExpand={handleTogglePurchaseHistoryExpand}
                  onOpenReturn={openReturnModal}
                  onOpenSettle={openSettleModal}
                  onCancelPurchase={handleCancelPurchase}
                />
              ))}
            </div>

            {/* Desktop Dense Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left border-collapse">
                <thead>
                  <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                    <th className="py-2.5 px-3">Date</th>
                    <th className="py-2.5 px-3">PO #</th>
                    <th className="py-2.5 px-3">Supplier</th>
                    <th className="py-2.5 px-3">Products</th>
                    <th className="py-2.5 px-3 text-right">Total</th>
                    <th className="py-2.5 px-3 text-right">Paid</th>
                    <th className="py-2.5 px-3 text-right">Due</th>
                    <th className="py-2.5 px-3">Status</th>
                    <th className="py-2.5 px-3 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                  {renderedPurchases.map((p) => (
                    <PurchaseHistoryDesktopRow
                      key={p.id}
                      purchase={p}
                      items={purchaseItemsByPo.get(p.id) || EMPTY_PURCHASE_ITEMS}
                      supplierName={supplierMap.get(p.supplierId)?.name || p.supplierName}
                      isCancelling={cancellingPurchaseId === p.id}
                      onOpenReturn={openReturnModal}
                      onOpenSettle={openSettleModal}
                      onCancelPurchase={handleCancelPurchase}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            {(visiblePurchases.length > renderedPurchases.length || hasOlderPurchases) && (
              <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                <span className="text-[var(--cm-text-muted)] font-mono-num">
                  Showing {formatNumber(renderedPurchases.length)} of {formatNumber(visiblePurchases.length)} orders (
                  {formatNumber(purchases.length)} loaded)
                </span>
                <div className="flex flex-wrap items-center gap-2">
                  {visiblePurchases.length > renderedPurchases.length && (
                    <>
                      <button
                        type="button"
                        onClick={() => setPurchaseRenderLimit((n) => n + 10)}
                        className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                      >
                        Show {Math.min(10, visiblePurchases.length - renderedPurchases.length)} more
                      </button>
                      <button
                        type="button"
                        onClick={() => setPurchaseRenderLimit(visiblePurchases.length)}
                        className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                      >
                        Show all ({formatNumber(visiblePurchases.length)})
                      </button>
                    </>
                  )}
                  {hasOlderPurchases && (
                    <button
                      type="button"
                      disabled={loadingOlderPurchases}
                      onClick={() => void loadOlderPurchases()}
                      className="min-h-[36px] px-3.5 py-1.5 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                    >
                      {loadingOlderPurchases ? 'Loading older purchases…' : 'Load Older Purchases'}
                    </button>
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </CompactSection>

      {/* Purchase Returns & Supplier Credits History */}
      {(purchaseReturns.length > 0 ||
        supplierCredits.length > 0 ||
        hasOlderPurchaseReturns ||
        hasOlderSupplierCredits) && (
        <CompactSection
          title="Purchase Returns & Supplier Credits"
          subtitle="Supplier return audit trail and reusable credit balances"
          icon={<RotateCcw className="w-4 h-4 text-[var(--cm-accent-text)]" />}
          collapsible={true}
          defaultOpen={false}
          summary={`${formatNumber(purchaseReturns.length)} returns · ${formatPKR(supplierStats.totalCredits)} credit`}
          actions={
            <div className="flex items-center gap-1 p-0.5 bg-[var(--cm-bg-subtle)] border border-[var(--cm-border)] rounded-lg">
              <button
                type="button"
                onClick={() => setReturnsTab('returns')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md cursor-pointer ${
                  returnsTab === 'returns'
                    ? 'cm-surface border border-[var(--cm-border)] text-[var(--cm-text-primary)]'
                    : 'text-[var(--cm-text-secondary)]'
                }`}
              >
                Returns ({formatNumber(purchaseReturns.length)}
                {hasOlderPurchaseReturns ? '+' : ''})
              </button>
              <button
                type="button"
                onClick={() => setReturnsTab('credits')}
                className={`px-2.5 py-1 text-xs font-semibold rounded-md cursor-pointer ${
                  returnsTab === 'credits'
                    ? 'cm-surface border border-[var(--cm-border)] text-[var(--cm-text-primary)]'
                    : 'text-[var(--cm-text-secondary)]'
                }`}
              >
                Credits ({formatNumber(supplierCredits.length)}
                {hasOlderSupplierCredits ? '+' : ''})
              </button>
            </div>
          }
        >
          {returnsTab === 'returns' ? (
            purchaseReturns.length === 0 ? (
              <div className="p-6 text-center space-y-2.5">
                <p className="text-xs text-[var(--cm-text-muted)]">
                  {hasOlderPurchaseReturns
                    ? 'No purchase returns in the last 90 days.'
                    : 'No purchase returns recorded yet.'}
                </p>
                {hasOlderPurchaseReturns && (
                  <button
                    type="button"
                    disabled={loadingOlderPurchaseReturns}
                    onClick={() => void loadOlderPurchaseReturns()}
                    className="min-h-[36px] px-3.5 py-1.5 text-xs font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                  >
                    {loadingOlderPurchaseReturns ? 'Loading older returns…' : 'Load Older Returns'}
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="md:hidden divide-y divide-[var(--cm-border)]">
                  {renderedPurchaseReturns.map((ret) => (
                    <CompactExpandableRow
                      key={ret.id}
                      title={`${ret.returnNumber} · ${ret.purchaseNumber}`}
                      subtitle={`${formatDateDDMMYYYY(ret.returnDate)} · ${ret.supplierName}`}
                      rightPrimary={formatPKR(ret.totalReturnAmount)}
                      rightSecondary={ret.refundMethod.replace(/_/g, ' ')}
                      isExpanded={expandedReturnId === ret.id}
                      onToggle={() =>
                        setExpandedReturnId((cur) => (cur === ret.id ? null : ret.id))
                      }
                      expandedContent={
                        <div className="space-y-1.5 text-xs text-[var(--cm-text-secondary)]">
                          <div className="grid grid-cols-3 gap-2 font-mono-num">
                            <div>Payable: {formatPKR(ret.payableReductionAmount)}</div>
                            <div>Cash: {formatPKR(ret.cashRefundAmount)}</div>
                            <div>Credit: {formatPKR(ret.supplierCreditAmount)}</div>
                          </div>
                          {ret.items.map((it, idx) => (
                            <div key={idx} className="flex items-start justify-between gap-2">
                              <span className="min-w-0 whitespace-normal break-words leading-snug">
                                {it.productName} ({formatNumber(it.unitQuantity)} {it.unitName})
                              </span>
                              <span className="font-mono-num shrink-0">{formatPKR(it.lineTotal)}</span>
                            </div>
                          ))}
                        </div>
                      }
                    />
                  ))}
                </div>
                <div className="hidden md:block overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                        <th className="py-2.5 px-3">Date</th>
                        <th className="py-2.5 px-3">Return #</th>
                        <th className="py-2.5 px-3">PO #</th>
                        <th className="py-2.5 px-3">Supplier</th>
                        <th className="py-2.5 px-3">Items</th>
                        <th className="py-2.5 px-3 text-right">Payable Red.</th>
                        <th className="py-2.5 px-3 text-right">Cash Refund</th>
                        <th className="py-2.5 px-3 text-right">Credit Issued</th>
                        <th className="py-2.5 px-3 text-right">Total</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                      {renderedPurchaseReturns.map((ret) => (
                        <tr key={ret.id} className="cm-row-auto-visibility hover:bg-[var(--cm-bg-hover)]">
                          <td className="py-2 px-3 font-mono-num text-xs text-[var(--cm-text-secondary)] whitespace-nowrap">
                            {formatDateDDMMYYYY(ret.returnDate)}
                          </td>
                          <td className="py-2 px-3 font-mono-num text-xs font-medium text-[var(--cm-text-primary)]">
                            {ret.returnNumber}
                          </td>
                          <td className="py-2 px-3 font-mono-num text-xs text-[var(--cm-text-secondary)]">
                            {ret.purchaseNumber}
                          </td>
                          <td className="py-2 px-3 text-[var(--cm-text-primary)]">{ret.supplierName}</td>
                          <td className="py-2 px-3 text-xs text-[var(--cm-text-secondary)] max-w-sm whitespace-normal break-words leading-snug">
                            <span className="line-clamp-2">
                              {ret.items.map((it) => `${it.productName} (${formatNumber(it.unitQuantity)} ${it.unitName})`).join(', ')}
                            </span>
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-secondary)]">
                            {formatPKR(ret.payableReductionAmount)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-success)]">
                            {formatPKR(ret.cashRefundAmount)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-info)]">
                            {formatPKR(ret.supplierCreditAmount)}
                          </td>
                          <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-text-primary)]">
                            {formatPKR(ret.totalReturnAmount)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {(purchaseReturns.length > renderedPurchaseReturns.length || hasOlderPurchaseReturns) && (
                  <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-[var(--cm-text-muted)] font-mono-num">
                      Showing {formatNumber(renderedPurchaseReturns.length)} of {formatNumber(purchaseReturns.length)} loaded returns
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      {purchaseReturns.length > renderedPurchaseReturns.length && (
                        <>
                          <button
                            type="button"
                            onClick={() => setReturnRenderLimit((n) => n + 10)}
                            className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                          >
                            Show {Math.min(10, purchaseReturns.length - renderedPurchaseReturns.length)} more
                          </button>
                          <button
                            type="button"
                            onClick={() => setReturnRenderLimit(purchaseReturns.length)}
                            className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                          >
                            Show all ({formatNumber(purchaseReturns.length)})
                          </button>
                        </>
                      )}
                      {hasOlderPurchaseReturns && (
                        <button
                          type="button"
                          disabled={loadingOlderPurchaseReturns}
                          onClick={() => void loadOlderPurchaseReturns()}
                          className="min-h-[36px] px-3.5 py-1.5 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                        >
                          {loadingOlderPurchaseReturns ? 'Loading older returns…' : 'Load Older Returns'}
                        </button>
                      )}
                    </div>
                  </div>
                )}
              </>
            )
          ) : supplierCredits.length === 0 ? (
            <div className="p-6 text-center space-y-2.5">
              <p className="text-xs text-[var(--cm-text-muted)]">
                {hasOlderSupplierCredits
                  ? 'No open supplier credits. Exhausted credit history is available.'
                  : 'No supplier credits issued yet.'}
              </p>
              {hasOlderSupplierCredits && (
                <button
                  type="button"
                  disabled={loadingOlderSupplierCredits}
                  onClick={() => void loadOlderSupplierCredits()}
                  className="min-h-[36px] px-3.5 py-1.5 text-xs font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  {loadingOlderSupplierCredits ? 'Loading exhausted credits…' : 'Load Exhausted Credits'}
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse">
                  <thead>
                    <tr className="border-b border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] text-xs font-semibold text-[var(--cm-text-secondary)]">
                      <th className="py-2.5 px-3">Date</th>
                      <th className="py-2.5 px-3">Credit #</th>
                      <th className="py-2.5 px-3">Supplier</th>
                      <th className="py-2.5 px-3">Source Return</th>
                      <th className="py-2.5 px-3 text-right">Original</th>
                      <th className="py-2.5 px-3 text-right">Used</th>
                      <th className="py-2.5 px-3 text-right">Remaining</th>
                      <th className="py-2.5 px-3">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--cm-border)] text-xs sm:text-sm">
                    {renderedSupplierCredits.map((cr) => (
                      <tr key={cr.id} className="cm-row-auto-visibility hover:bg-[var(--cm-bg-hover)]">
                        <td className="py-2 px-3 font-mono-num text-xs text-[var(--cm-text-secondary)] whitespace-nowrap">
                          {formatDateDDMMYYYY(cr.creditDate)}
                        </td>
                        <td className="py-2 px-3 font-mono-num text-xs font-medium text-[var(--cm-text-primary)]">
                          {cr.creditNumber}
                        </td>
                        <td className="py-2 px-3 text-[var(--cm-text-primary)]">{cr.supplierName}</td>
                        <td className="py-2 px-3 font-mono-num text-xs text-[var(--cm-text-secondary)]">
                          {cr.sourceReturnNumber} ({cr.sourcePurchaseNumber})
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-secondary)]">
                          {formatPKR(cr.originalAmount)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num text-[var(--cm-text-muted)]">
                          {formatPKR(cr.usedAmount)}
                        </td>
                        <td className="py-2 px-3 text-right font-mono-num font-semibold text-[var(--cm-info)]">
                          {formatPKR(cr.remainingAmount)}
                        </td>
                        <td className="py-2 px-3 text-xs font-semibold capitalize">
                          <span
                            className={
                              cr.status === 'available'
                                ? 'text-[var(--cm-success)]'
                                : cr.status === 'partial'
                                  ? 'text-[var(--cm-warning)]'
                                  : 'text-[var(--cm-text-muted)]'
                            }
                          >
                            {cr.status}
                          </span>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              {(supplierCredits.length > renderedSupplierCredits.length || hasOlderSupplierCredits) && (
                <div className="px-4 py-3 border-t border-[var(--cm-border)] bg-[var(--cm-bg-subtle)] flex flex-wrap items-center justify-between gap-2 text-xs">
                  <span className="text-[var(--cm-text-muted)] font-mono-num">
                    Showing {formatNumber(renderedSupplierCredits.length)} of {formatNumber(supplierCredits.length)} loaded credits
                  </span>
                  <div className="flex flex-wrap items-center gap-2">
                    {supplierCredits.length > renderedSupplierCredits.length && (
                      <>
                        <button
                          type="button"
                          onClick={() => setCreditRenderLimit((n) => n + 10)}
                          className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg cursor-pointer"
                        >
                          Show {Math.min(10, supplierCredits.length - renderedSupplierCredits.length)} more
                        </button>
                        <button
                          type="button"
                          onClick={() => setCreditRenderLimit(supplierCredits.length)}
                          className="min-h-[34px] px-3 py-1 font-medium text-[var(--cm-accent-text)] hover:underline cursor-pointer"
                        >
                          Show all ({formatNumber(supplierCredits.length)})
                        </button>
                      </>
                    )}
                    {hasOlderSupplierCredits && (
                      <button
                        type="button"
                        disabled={loadingOlderSupplierCredits}
                        onClick={() => void loadOlderSupplierCredits()}
                        className="min-h-[36px] px-3.5 py-1.5 font-medium text-[var(--cm-text-primary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                      >
                        {loadingOlderSupplierCredits ? 'Loading exhausted credits…' : 'Load Exhausted Credits'}
                      </button>
                    )}
                  </div>
                </div>
              )}
            </>
          )}
        </CompactSection>
      )}

      {/* Settle Supplier Balance Modal */}
      {settlingPurchase && (
        <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-center justify-center p-4">
          <div className="cm-surface border rounded-xl w-full max-w-md p-6 space-y-4 shadow-xl max-h-[90vh] overflow-y-auto">
            <div className="flex items-center justify-between border-b border-[var(--cm-border)] pb-3">
              <h3 className="text-base font-semibold text-[var(--cm-text-primary)]">
                Pay Balance — {settlingPurchase.purchaseNumber}
              </h3>
              <button
                type="button"
                onClick={() => setSettlingPurchase(null)}
                className="p-1 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>
            {settleErr && (
              <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-sm text-[var(--cm-danger)]">
                {settleErr}
              </div>
            )}
            <form onSubmit={handleSettle} className="space-y-4">
              <div className="text-xs text-[var(--cm-text-muted)]">
                Supplier:{' '}
                <span className="font-semibold text-[var(--cm-text-primary)]">
                  {supplierMap.get(settlingPurchase.supplierId)?.name || settlingPurchase.supplierName}
                </span>{' '}
                · Due:{' '}
                <span className="font-semibold font-mono-num text-[var(--cm-warning)]">
                  {formatPKR(settlingPurchase.balanceDue)}
                </span>
              </div>

              {settleOpenCredits.length > 0 && (
                <div className="p-2.5 rounded-lg cm-subtle border space-y-1.5">
                  <div className="text-xs font-semibold text-[var(--cm-text-primary)] flex items-center justify-between">
                    <span>Apply Supplier Credits</span>
                    {settleCreditAppliedPreview > 0 && (
                      <span className="font-mono-num text-[var(--cm-info)]">
                        -{formatPKR(settleCreditAppliedPreview)}
                      </span>
                    )}
                  </div>
                  <div className="space-y-1">
                    {settleOpenCredits.map((c) => {
                      const checked = settleCreditIds.includes(c.id);
                      return (
                        <label
                          key={c.id}
                          className="flex items-center justify-between gap-2 px-2 py-1.5 rounded border border-[var(--cm-border)] cm-surface text-xs cursor-pointer"
                        >
                          <span className="flex items-center gap-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={(e) => {
                                const nextIds = e.target.checked
                                  ? [...settleCreditIds, c.id]
                                  : settleCreditIds.filter((id) => id !== c.id);
                                setSettleCreditIds(nextIds);
                                const nextCredit = Math.min(
                                  roundMoneyUp(settlingPurchase.balanceDue),
                                  settleOpenCredits
                                    .filter((x) => nextIds.includes(x.id))
                                    .reduce((acc, x) => acc + Math.max(0, Math.round(x.remainingAmount || 0)), 0)
                                );
                                setSettleAmount(
                                  String(Math.max(0, roundMoneyUp(settlingPurchase.balanceDue) - nextCredit))
                                );
                              }}
                            />
                            <span className="font-mono-num font-medium">{c.creditNumber}</span>
                          </span>
                          <span className="font-mono-num font-semibold text-[var(--cm-info)]">
                            {formatPKR(c.remainingAmount)}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                  Cash / Online Payment Amount (PKR)
                </label>
                <input
                  type="number"
                  min={settleCreditIds.length > 0 ? 0 : 1}
                  max={roundMoneyUp(settlingPurchase.balanceDue)}
                  step="0.01"
                  required
                  value={settleAmount}
                  onChange={(e) => setSettleAmount(e.target.value)}
                  onBlur={(e) => {
                    const raw = e.target.value.trim();
                    if (!raw) return;
                    const num = Number(raw);
                    if (Number.isFinite(num) && num >= 0) {
                      setSettleAmount(String(roundMoneyUp(num)));
                    }
                  }}
                  className="cm-input w-full px-3 py-2 text-sm border rounded-lg font-mono-num"
                />
              </div>
              <div>
                <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                  Payment Method
                </label>
                <SearchableSelect
                  ariaLabel="Payment method for settlement"
                  showFrequentSection={false}
                  options={paymentMethodOptions}
                  value={settleMethod}
                  onChange={(val) => setSettleMethod((val || 'Cash') as PaymentMethod)}
                  placeholder="Select payment method..."
                />
              </div>
              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={settling}
                  onClick={() => setSettlingPurchase(null)}
                  className="px-4 py-2 text-sm font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={settling}
                  className="px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {settling ? 'Recording...' : 'Record Payment'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Purchase Return Modal */}
      {returningPurchase && (
        <div className="fixed inset-0 z-50 bg-[var(--cm-bg-overlay)] flex items-center justify-center p-3 sm:p-4">
          <div className="cm-surface border rounded-xl w-full max-w-3xl max-h-[92vh] overflow-y-auto p-4 sm:p-6 space-y-4 shadow-xl">
            <div className="flex items-center justify-between border-b border-[var(--cm-border)] pb-3">
              <div>
                <h3 className="text-base font-semibold text-[var(--cm-text-primary)]">
                  Return Purchase Stock — {returningPurchase.purchaseNumber}
                </h3>
                <p className="text-xs text-[var(--cm-text-muted)]">
                  {supplierMap.get(returningPurchase.supplierId)?.name || returningPurchase.supplierName} · PO Due:{' '}
                  <strong className="font-mono-num text-[var(--cm-warning)]">
                    {formatPKR(returningPurchase.balanceDue)}
                  </strong>
                </p>
              </div>
              <button
                type="button"
                onClick={() => setReturningPurchase(null)}
                className="p-1 text-[var(--cm-text-muted)] hover:text-[var(--cm-text-primary)] cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            {returnErr && (
              <div className="p-3 bg-[var(--cm-danger-soft)] border border-[var(--cm-danger-border)] rounded-lg text-xs sm:text-sm text-[var(--cm-danger)]">
                {returnErr}
              </div>
            )}

            <form onSubmit={handleSubmitReturn} className="space-y-4">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                    Return Date *
                  </label>
                  <input
                    type="date"
                    required
                    value={returnDate}
                    onChange={(e) => setReturnDate(e.target.value)}
                    className="cm-input w-full px-3 py-2 text-sm border rounded-lg font-mono-num"
                  />
                </div>
                <div>
                  <label className="block text-xs font-medium text-[var(--cm-text-secondary)] mb-1">
                    Notes (Optional)
                  </label>
                  <input
                    type="text"
                    maxLength={500}
                    placeholder="Supplier gate pass or return memo"
                    value={returnNotes}
                    onChange={(e) => setReturnNotes(e.target.value)}
                    className="cm-input w-full px-3 py-2 text-sm border rounded-lg"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <div className="text-xs font-semibold text-[var(--cm-text-secondary)]">
                  Purchase Items &amp; Batch Sold / Unsold Breakdown
                </div>
                {returningPoSummaries.length === 0 ? (
                  <div className="p-4 text-center text-xs text-[var(--cm-text-muted)] border rounded-lg">
                    Loading purchase items...
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--cm-border)] border border-[var(--cm-border)] rounded-xl">
                    {returningPoSummaries.map((row) => {
                      const prod = productMap.get(row.purchaseItem.productId);
                      const baseUnit = getEffectiveBaseUnit(prod);
                      const allowedUnits = prod ? getAllowedPurchaseUnits(prod) : [{ unitName: baseUnit, conversionQty: 1 }];
                      const inp = returnLineInputs[row.purchaseItem.id] || {
                        qty: '',
                        unitName: baseUnit,
                        conversionFactor: 1,
                        reason: 'Low demand',
                      };
                      const maxInSelectedUnit =
                        inp.conversionFactor > 0
                          ? roundStockQty(row.returnableBaseQty / inp.conversionFactor)
                          : 0;
                      const linePreviewAmt = returnCalculatedPreview.lineTotals.get(row.purchaseItem.id) || 0;

                      return (
                        <div key={row.purchaseItem.id} className="p-3 space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div>
                              <div className="text-xs sm:text-sm font-semibold text-[var(--cm-text-primary)]">
                                {row.purchaseItem.productName}
                              </div>
                              <div className="text-[11px] font-mono-num text-[var(--cm-text-muted)]">
                                Purchased: {formatNumber(row.originalBaseQty)} {baseUnit} · Sold/Adj:{' '}
                                {formatNumber(row.soldOrAdjustedBaseQty)} · Returned:{' '}
                                {formatNumber(row.alreadyReturnedBaseQty)} ·{' '}
                                <span className="text-[var(--cm-success)] font-semibold">
                                  Returnable: {formatNumber(row.returnableBaseQty)} {baseUnit}
                                </span>{' '}
                                @ {formatPKR(row.unitCostInBase)}/{baseUnit}
                              </div>
                            </div>
                            {linePreviewAmt > 0 && (
                              <span className="text-xs font-bold font-mono-num text-[var(--cm-accent-text)]">
                                Return: {formatPKR(linePreviewAmt)}
                              </span>
                            )}
                          </div>

                          {row.returnableBaseQty > 0 ? (
                            <div className="grid grid-cols-2 sm:grid-cols-12 gap-2 items-end">
                              <div className="sm:col-span-3">
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Unit
                                </label>
                                <select
                                  value={inp.unitName}
                                  onChange={(e) => {
                                    const picked = allowedUnits.find((u) => u.unitName === e.target.value);
                                    setReturnLineInputs((prev) => ({
                                      ...prev,
                                      [row.purchaseItem.id]: {
                                        ...inp,
                                        unitName: picked?.unitName || baseUnit,
                                        conversionFactor: picked?.conversionQty || 1,
                                      },
                                    }));
                                  }}
                                  className="cm-input w-full px-2 py-1.5 text-xs border rounded-lg"
                                >
                                  {allowedUnits.map((u) => (
                                    <option key={u.unitName} value={u.unitName}>
                                      {u.unitName}
                                      {u.conversionQty > 1 ? ` (${u.conversionQty})` : ''}
                                    </option>
                                  ))}
                                </select>
                              </div>
                              <div className="sm:col-span-3">
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Return Qty (Max {formatNumber(maxInSelectedUnit)})
                                </label>
                                <input
                                  type="number"
                                  min={0}
                                  max={maxInSelectedUnit}
                                  step={isFractionalUnit(inp.unitName) ? '0.001' : '1'}
                                  placeholder="0"
                                  value={inp.qty}
                                  onChange={(e) =>
                                    setReturnLineInputs((prev) => ({
                                      ...prev,
                                      [row.purchaseItem.id]: { ...inp, qty: e.target.value },
                                    }))
                                  }
                                  className="cm-input w-full px-2.5 py-1.5 text-xs border rounded-lg font-mono-num"
                                />
                              </div>
                              <div className="col-span-2 sm:col-span-6">
                                <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                                  Reason
                                </label>
                                <input
                                  type="text"
                                  maxLength={200}
                                  placeholder="e.g., Low demand, near expiry, damaged"
                                  value={inp.reason}
                                  onChange={(e) =>
                                    setReturnLineInputs((prev) => ({
                                      ...prev,
                                      [row.purchaseItem.id]: { ...inp, reason: e.target.value },
                                    }))
                                  }
                                  className="cm-input w-full px-2.5 py-1.5 text-xs border rounded-lg"
                                />
                              </div>
                            </div>
                          ) : (
                            <div className="text-[11px] text-[var(--cm-text-muted)]">
                              No remaining unsold stock available in this batch to return.
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Settlement Mode */}
              <div className="p-3 cm-subtle border rounded-xl space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-[var(--cm-text-primary)]">
                    Refund / Adjustment Method
                  </span>
                  <span className="text-sm font-bold font-mono-num text-[var(--cm-text-primary)]">
                    Total Return: {formatPKR(returnCalculatedPreview.totalAmount)}
                  </span>
                </div>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-1.5">
                  {(
                    [
                      {
                        id: 'payable_reduction',
                        label: 'Reduce PO Due',
                        disabled: (returningPurchase.balanceDue || 0) <= 0,
                      },
                      { id: 'cash_refund', label: 'Cash / Online Refund', disabled: false },
                      { id: 'supplier_credit', label: 'Supplier Credit', disabled: false },
                      { id: 'mixed', label: 'Split Settlement', disabled: false },
                    ] as const
                  ).map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      disabled={mode.disabled}
                      onClick={() => setReturnSettlementMode(mode.id)}
                      className={`px-2.5 py-2 text-xs font-semibold rounded-lg border transition-colors cursor-pointer disabled:opacity-40 ${
                        returnSettlementMode === mode.id
                          ? 'cm-surface border-[var(--cm-accent-border)] bg-[var(--cm-accent-soft)] text-[var(--cm-accent-text)]'
                          : 'cm-surface border-[var(--cm-border)] text-[var(--cm-text-secondary)]'
                      }`}
                    >
                      {mode.label}
                    </button>
                  ))}
                </div>

                {returnSettlementMode === 'mixed' && (
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <div>
                      <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                        Payable Reduction (Max {formatPKR(returningPurchase.balanceDue)})
                      </label>
                      <input
                        type="number"
                        min={0}
                        max={Math.round(returningPurchase.balanceDue || 0)}
                        value={returnPayableSplit}
                        onChange={(e) => setReturnPayableSplit(e.target.value)}
                        className="cm-input w-full px-2.5 py-1.5 text-xs border rounded-lg font-mono-num"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                        Cash/Online Refund (PKR)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={returnCashSplit}
                        onChange={(e) => setReturnCashSplit(e.target.value)}
                        className="cm-input w-full px-2.5 py-1.5 text-xs border rounded-lg font-mono-num"
                      />
                    </div>
                    <div>
                      <label className="block text-[10px] font-medium text-[var(--cm-text-muted)] mb-0.5">
                        Supplier Credit (PKR)
                      </label>
                      <input
                        type="number"
                        min={0}
                        value={returnCreditSplit}
                        onChange={(e) => setReturnCreditSplit(e.target.value)}
                        className="cm-input w-full px-2.5 py-1.5 text-xs border rounded-lg font-mono-num"
                      />
                    </div>
                  </div>
                )}

                {(returnSettlementMode === 'cash_refund' ||
                  (returnSettlementMode === 'mixed' && resolvedReturnAmounts.cash > 0)) && (
                  <div className="flex items-center gap-3">
                    <span className="text-xs font-medium text-[var(--cm-text-secondary)]">
                      Refund Channel:
                    </span>
                    {(['Cash', 'Online'] as PaymentMethod[]).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setReturnPaymentMethod(m)}
                        className={`px-3 py-1 text-xs font-semibold rounded-md border cursor-pointer ${
                          returnPaymentMethod === m
                            ? 'cm-surface border-[var(--cm-accent-border)] text-[var(--cm-accent-text)]'
                            : 'cm-surface border-[var(--cm-border)] text-[var(--cm-text-secondary)]'
                        }`}
                      >
                        {m}
                      </button>
                    ))}
                  </div>
                )}

                <div className="flex flex-wrap items-center gap-4 text-[11px] font-mono-num text-[var(--cm-text-secondary)]">
                  <span>Payable Reduction: {formatPKR(resolvedReturnAmounts.payable)}</span>
                  <span>Cash Refund: {formatPKR(resolvedReturnAmounts.cash)}</span>
                  <span>Supplier Credit: {formatPKR(resolvedReturnAmounts.credit)}</span>
                  {resolvedReturnAmounts.diff !== 0 && (
                    <span className="text-[var(--cm-danger)] font-semibold">
                      Unallocated: {formatPKR(resolvedReturnAmounts.diff)}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={submittingReturn}
                  onClick={() => setReturningPurchase(null)}
                  className="px-4 py-2 text-sm font-medium text-[var(--cm-text-secondary)] cm-surface border hover:bg-[var(--cm-bg-hover)] rounded-lg disabled:opacity-50 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={submittingReturn || returnCalculatedPreview.totalAmount <= 0}
                  className="px-4 py-2 text-sm font-semibold text-white bg-[var(--cm-accent)] hover:bg-[var(--cm-accent-hover)] disabled:opacity-50 rounded-lg cursor-pointer"
                >
                  {submittingReturn ? 'Recording Return...' : 'Confirm Purchase Return'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {editingSupplier && activeShopId && (
        <SupplierEditModal
          shopId={activeShopId}
          supplier={editingSupplier}
          existingSuppliers={activeSuppliersList}
          onClose={() => setEditingSupplier(null)}
        />
      )}
    </div>
  );
}
