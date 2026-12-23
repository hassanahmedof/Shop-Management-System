import type { Timestamp } from 'firebase/firestore';
import type { Product } from '../types/shop';
import { roundMoneyUp, roundUnitPrice } from '../../shared/money';

export { roundMoneyUp, roundUnitPrice };

export const SHOP_TIMEZONE = 'Asia/Karachi';

/**
 * Returns YYYY-MM-DD in Asia/Karachi timezone for reliable date comparisons and storage.
 */
export function getKarachiDateIso(date: Date = new Date()): string {
  const formatter = new Intl.DateTimeFormat('en-CA', {
    timeZone: SHOP_TIMEZONE,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  });
  return formatter.format(date);
}

/**
 * Converts YYYY-MM-DD into DD-MM-YYYY for display across the entire app and reports.
 */
export function formatDateDDMMYYYY(isoDate: string): string {
  if (!isoDate || !/^\d{4}-\d{2}-\d{2}$/.test(isoDate)) {
    return isoDate || '—';
  }
  const [y, m, d] = isoDate.split('-');
  return `${d}-${m}-${y}`;
}

/**
 * Formats a Firestore Timestamp or Date into DD-MM-YYYY HH:mm in Asia/Karachi.
 */
export function formatDateTimeKarachi(input?: Timestamp | Date | string | null): string {
  if (!input) return '—';
  let dateObj: Date;
  if (typeof input === 'string') {
    dateObj = new Date(input);
  } else if (input instanceof Date) {
    dateObj = input;
  } else if (typeof (input as Timestamp).toDate === 'function') {
    dateObj = (input as Timestamp).toDate();
  } else {
    return '—';
  }
  if (Number.isNaN(dateObj.getTime())) return '—';

  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: SHOP_TIMEZONE,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(dateObj);

  const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
  return `${get('day')}-${get('month')}-${get('year')} ${get('hour')}:${get('minute')}`;
}

/**
 * Builds DD-MM-YYYY HH:mm using the date part from saleDate (YYYY-MM-DD)
 * and the HH:mm time part from an existing date/time string or Date in Asia/Karachi.
 */
export function buildSaleDateTime(
  saleDateIso: string,
  existingDateTimeOrNow?: string | Date
): string {
  const datePart = /^\d{4}-\d{2}-\d{2}$/.test(saleDateIso)
    ? formatDateDDMMYYYY(saleDateIso)
    : formatDateDDMMYYYY(getKarachiDateIso());

  let timePart: string | null = null;
  if (typeof existingDateTimeOrNow === 'string') {
    const trimmed = existingDateTimeOrNow.trim();
    const directMatch =
      trimmed.match(/^\d{2}-\d{2}-\d{4}\s+(\d{2}:\d{2})/) ||
      trimmed.match(/^\d{4}-\d{2}-\d{2}\s+(\d{2}:\d{2})/);
    if (directMatch) {
      const [hh, mm] = directMatch[1].split(':').map(Number);
      if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
        timePart = directMatch[1];
      }
    } else if (trimmed) {
      const parsed = new Date(trimmed);
      if (!Number.isNaN(parsed.getTime())) {
        timePart = formatDateTimeKarachi(parsed).split(' ')[1] || null;
      }
    }
  }

  if (!timePart) {
    const refDate =
      existingDateTimeOrNow instanceof Date && !Number.isNaN(existingDateTimeOrNow.getTime())
        ? existingDateTimeOrNow
        : new Date();
    const formatted = formatDateTimeKarachi(refDate);
    timePart = formatted.split(' ')[1] || '00:00';
  }

  return `${datePart} ${timePart}`;
}

/**
 * Adds or subtracts calendar days from a YYYY-MM-DD string.
 */
export function addDaysToIso(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + days));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(dt.getUTCDate()).padStart(2, '0');
  return `${yy}-${mm}-${dd}`;
}

/**
 * Returns YYYY-MM month key from YYYY-MM-DD.
 */
export function getMonthKey(isoDate: string): string {
  return isoDate.slice(0, 7);
}

/**
 * Returns previous YYYY-MM month key given YYYY-MM.
 */
export function getPreviousMonthKey(monthKey: string): string {
  const [y, m] = monthKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 2, 1));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
  return `${yy}-${mm}`;
}

export function formatMonthLabel(monthKey: string): string {
  if (!/^\d{4}-\d{2}$/.test(monthKey)) return monthKey;
  const [y, m] = monthKey.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, 1));
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(dt);
}

/**
 * Formats numbers in Pakistani Rupees (PKR).
 */
export function formatPKR(amount: number, showDecimals = false): string {
  const safe = Number.isFinite(amount) ? amount : 0;
  const formatted = new Intl.NumberFormat('en-PK', {
    minimumFractionDigits: showDecimals ? 2 : 0,
    maximumFractionDigits: showDecimals ? 2 : 0,
  }).format(Math.round(safe * 100) / 100);
  return `PKR ${formatted}`;
}

export function formatNumber(val: number): string {
  const safe = Number.isFinite(val) ? val : 0;
  return new Intl.NumberFormat('en-PK', {
    maximumFractionDigits: 2,
  }).format(safe);
}

/**
 * Profit Margin % = ((Sale Price - Purchase Price) / Sale Price) * 100
 */
export function calcProfitMarginPct(purchasePrice: number, salePrice: number): number {
  if (!Number.isFinite(salePrice) || salePrice <= 0) return 0;
  const margin = ((salePrice - purchasePrice) / salePrice) * 100;
  return Math.round(margin * 100) / 100;
}

export interface ProductStockStatus {
  isOutOfStock: boolean;
  isLowStock: boolean;
  isExpired: boolean;
  isNearingExpiry: boolean;
  daysUntilExpiry: number | null;
}

export function getProductStockStatus(
  product: Product,
  todayIso: string,
  expiryAlertDays = 30
): ProductStockStatus {
  const isOutOfStock = product.currentStock <= 0;
  const isLowStock = product.currentStock > 0 && product.currentStock <= product.minStockLevel;

  let isExpired = false;
  let isNearingExpiry = false;
  let daysUntilExpiry: number | null = null;

  if (product.expiryDate && /^\d{4}-\d{2}-\d{2}$/.test(product.expiryDate)) {
    const todayMs = Date.parse(`${todayIso}T00:00:00Z`);
    const expMs = Date.parse(`${product.expiryDate}T00:00:00Z`);
    const diffDays = Math.round((expMs - todayMs) / (1000 * 60 * 60 * 24));
    daysUntilExpiry = diffDays;
    if (diffDays < 0) {
      isExpired = true;
    } else if (diffDays <= expiryAlertDays) {
      isNearingExpiry = true;
    }
  }

  return {
    isOutOfStock,
    isLowStock,
    isExpired,
    isNearingExpiry,
    daysUntilExpiry,
  };
}

export function roundMoney(val: number): number {
  return Math.round((val + Number.EPSILON) * 100) / 100;
}

export function csvSafe(value: string): string {
  return value.replace(/[\r\n]+/g, ' ').trim();
}

export function normalizeCustomerWhatsapp(raw?: string | null): string | undefined {
  const trimmed = (raw || '').trim();
  if (!trimmed) return undefined;
  if (/[a-zA-Z]/.test(trimmed)) {
    return trimmed.replace(/\s+/g, ' ').slice(0, 30);
  }
  let compact = trimmed.replace(/[\s\-().]/g, '');
  if (compact.startsWith('00')) {
    compact = `+${compact.slice(2)}`;
  }
  if (compact.startsWith('+')) {
    let digits = compact.slice(1).replace(/\D/g, '');
    if (digits.startsWith('9203') && digits.length === 14) {
      digits = `92${digits.slice(3)}`;
    }
    if (!digits) return trimmed.slice(0, 30);
    return `+${digits}`.slice(0, 20);
  }
  const digits = compact.replace(/\D/g, '');
  if (!digits) return trimmed.slice(0, 30);
  if (digits.startsWith('9203') && digits.length === 14) {
    return `+92${digits.slice(3)}`.slice(0, 20);
  }
  if (digits.startsWith('92') && digits.length >= 12 && digits.length <= 15) {
    return `+${digits}`.slice(0, 20);
  }
  if (digits.startsWith('03') && digits.length === 11) {
    return `+92${digits.slice(1)}`;
  }
  if (digits.startsWith('3') && digits.length === 10) {
    return `+92${digits}`;
  }
  return digits.slice(0, 20);
}

export function toCustomerPhoneLockId(normalizedPhone?: string | null): string | undefined {
  const normalized = normalizeCustomerWhatsapp(normalizedPhone);
  if (!normalized) return undefined;
  const digits = normalized.replace(/\D/g, '');
  if (digits.length < 7) return undefined;
  return `wa_${digits}`;
}

export function getCustomerPhoneQueryCandidates(raw?: string | null): string[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  const normalized = normalizeCustomerWhatsapp(trimmed);
  const candidates = new Set<string>();
  if (normalized) candidates.add(normalized);
  candidates.add(trimmed);
  const compact = trimmed.replace(/[\s\-().]/g, '');
  if (compact) candidates.add(compact);
  if (normalized && normalized.startsWith('+92') && normalized.length >= 13) {
    const rest = normalized.slice(3);
    candidates.add(`0${rest}`);
    candidates.add(`92${rest}`);
    candidates.add(`0092${rest}`);
    if (rest.length === 10) {
      candidates.add(`0${rest.slice(0, 3)}-${rest.slice(3)}`);
      candidates.add(`0${rest.slice(0, 3)} ${rest.slice(3)}`);
      candidates.add(`+92 ${rest.slice(0, 3)} ${rest.slice(3)}`);
    }
  } else if (normalized && normalized.startsWith('+')) {
    candidates.add(normalized.slice(1));
    candidates.add(`00${normalized.slice(1)}`);
  }
  return Array.from(candidates).slice(0, 10);
}

export function validateOptionalCustomerWhatsapp(raw?: string | null): string | null {
  const trimmed = (raw || '').trim();
  if (!trimmed) return null;
  if (!/^\+?[\d(][\d\s\-().]{4,29}$/.test(trimmed) || /[a-zA-Z]/.test(trimmed)) {
    return 'Enter a valid WhatsApp/mobile number (e.g. +92 300 1234567 or 03001234567), or leave blank.';
  }
  const normalized = normalizeCustomerWhatsapp(trimmed) || '';
  const digitsOnly = normalized.replace(/\D/g, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) {
    return 'Phone number should contain between 7 and 15 digits, or leave blank.';
  }
  return null;
}

export function validateRequiredCustomerPhone(
  raw?: string | null,
  fallbackCustomerPhone?: string | null
): string | null {
  const direct = (raw || '').trim();
  const fallback = (fallbackCustomerPhone || '').trim();

  if (direct) {
    return validateOptionalCustomerWhatsapp(direct);
  }
  if (!fallback) {
    return 'Customer phone/WhatsApp number is required for unpaid credit sales.';
  }
  const fallbackError = validateOptionalCustomerWhatsapp(fallback);
  if (fallbackError) {
    return 'Selected customer does not have a valid phone/mobile number (7-15 digits). Enter a valid Customer WhatsApp / phone number on this sale.';
  }
  return null;
}

