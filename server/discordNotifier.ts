import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  DiscordExpenseNotificationPayload,
  DiscordLowInventoryItem,
  DiscordLowInventoryNotificationPayload,
  DiscordNotificationItem,
  DiscordPurchaseNotificationPayload,
  DiscordSaleNotificationPayload,
  DiscordTransactionNotificationPayload,
} from '../shared/discordSchema.ts';
import { roundMoneyUp } from '../shared/money.ts';
import {
  backupAndUpgradeVaultFileToV2,
  getRequiredSecret,
  readAndDecryptVaultFile,
  writeVaultFileAtomic,
} from './vaultCrypto.ts';

const VAULT_DIR = path.resolve(process.cwd(), '.caremart-secrets');
const DISCORD_VAULT_HKDF_INFO = 'caremart:discord-webhook-vault:v2';
const DISCORD_VAULT_V1_PREFIX = 'caremart-discord-webhook-vault:v1';
const DEDUPE_TTL_MS = 24 * 60 * 60 * 1000;
const DEDUPE_MAX_ENTRIES = 5000;
const DISCORD_REQUEST_TIMEOUT_MS = 8500;
const notifiedKeys = new Map<string, number>();
const inFlightKeys = new Set<string>();

export type DiscordConfigStatus = 'active' | 'not_configured' | 'invalid_format';
export type DiscordConfigSource = 'vault' | 'env' | 'none';

export interface DiscordCapabilities {
  configured: boolean;
  status: DiscordConfigStatus;
  source: DiscordConfigSource;
  diagnostic: string | null;
}

export interface DiscordNotifyResult {
  sent: boolean;
  deduplicated?: boolean;
  skipped?: boolean;
  retryable?: boolean;
  code?:
    | 'DISCORD_WEBHOOK_NOT_CONFIGURED'
    | 'DISCORD_WEBHOOK_INVALID'
    | 'DISCORD_RATE_LIMITED'
    | 'DISCORD_WEBHOOK_REJECTED'
    | 'DISCORD_NETWORK_ERROR'
    | 'INVALID_PAYLOAD';
  statusCode?: number;
  messageId?: string;
  retryAfterMs?: number;
  reason?: string;
  error?: string;
}

interface WebhookParseResult {
  url: string | null;
  status: DiscordConfigStatus;
  diagnostic: string | null;
}

function getDiscordVaultFilePath(shopId: string): string {
  const uidHash = crypto.createHash('sha256').update(shopId).digest('hex').slice(0, 24);
  return path.join(VAULT_DIR, `discord_${uidHash}.enc.json`);
}

function pruneDedupeCache(now: number) {
  for (const [key, expiresAt] of notifiedKeys.entries()) {
    if (expiresAt <= now) {
      notifiedKeys.delete(key);
    }
  }
  while (notifiedKeys.size >= DEDUPE_MAX_ENTRIES) {
    const oldestKey = notifiedKeys.keys().next().value;
    if (!oldestKey) break;
    notifiedKeys.delete(oldestKey);
  }
}

export function parseDiscordWebhookUrl(
  rawInput: string,
  sourceLabel = 'DISCORD_WEBHOOK_URL'
): WebhookParseResult {
  let raw = (rawInput || '').trim();
  if (/^discord_webhook_url\s*=/i.test(raw)) {
    raw = raw.replace(/^discord_webhook_url\s*=/i, '').trim();
  }
  raw = raw.replace(/^['"]+|['"]+$/g, '').trim();
  if (!raw) {
    return { url: null, status: 'not_configured', diagnostic: null };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return {
      url: null,
      status: 'invalid_format',
      diagnostic: `${sourceLabel} is not a valid URL. Expected https://discord.com/api/webhooks/<id>/<token>.`,
    };
  }

  if (parsed.protocol !== 'https:') {
    return {
      url: null,
      status: 'invalid_format',
      diagnostic: `${sourceLabel} must use https://.`,
    };
  }

  const host = parsed.hostname.toLowerCase();
  const isAllowedHost =
    host === 'discord.com' ||
    host === 'discordapp.com' ||
    host === 'ptb.discord.com' ||
    host === 'canary.discord.com';

  if (!isAllowedHost) {
    return {
      url: null,
      status: 'invalid_format',
      diagnostic: `${sourceLabel} must point to discord.com or discordapp.com.`,
    };
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  const match = /^\/api(?:\/v\d+)?\/webhooks\/(\d{15,25})\/([A-Za-z0-9._-]{20,})$/.exec(
    normalizedPath
  );
  if (!match) {
    return {
      url: null,
      status: 'invalid_format',
      diagnostic: `${sourceLabel} does not match Discord's webhook format (/api/webhooks/<webhook_id>/<token>).`,
    };
  }

  // Canonicalize without leaking extra path fragments; preserve thread_id if present
  const canonical = new URL(`https://${host}/api/webhooks/${match[1]}/${match[2]}`);
  const threadId = parsed.searchParams.get('thread_id');
  if (threadId && /^\d{15,25}$/.test(threadId.trim())) {
    canonical.searchParams.set('thread_id', threadId.trim());
  }

  return {
    url: canonical.toString(),
    status: 'active',
    diagnostic: null,
  };
}

function readWebhookFromVault(shopId?: string): WebhookParseResult {
  if (!shopId) {
    return { url: null, status: 'not_configured', diagnostic: null };
  }
  const filePath = getDiscordVaultFilePath(shopId);
  const decryptedRes = readAndDecryptVaultFile(
    filePath,
    DISCORD_VAULT_HKDF_INFO,
    DISCORD_VAULT_V1_PREFIX
  );
  if (!decryptedRes.ok) {
    if (decryptedRes.reason === 'not_found') {
      return { url: null, status: 'not_configured', diagnostic: null };
    }
    return {
      url: null,
      status: 'invalid_format',
      diagnostic: decryptedRes.diagnostic,
    };
  }

  try {
    const payload = JSON.parse(decryptedRes.plaintext) as { webhookUrl?: unknown };
    const urlStr = typeof payload?.webhookUrl === 'string' ? payload.webhookUrl : '';
    const parsed = parseDiscordWebhookUrl(urlStr, 'Saved Discord Webhook');

    if (parsed.url && (decryptedRes.formatVersion === 1 || decryptedRes.usedLegacyKey)) {
      backupAndUpgradeVaultFileToV2(
        filePath,
        JSON.stringify({ webhookUrl: parsed.url }),
        DISCORD_VAULT_HKDF_INFO
      );
    }

    return parsed;
  } catch {
    return {
      url: null,
      status: 'invalid_format',
      diagnostic: 'Saved Discord webhook payload is malformed. Original file was preserved untouched.',
    };
  }
}

function resolveDiscordWebhook(shopId?: string): {
  parsed: WebhookParseResult;
  source: DiscordConfigSource;
} {
  const vault = readWebhookFromVault(shopId);
  if (vault.url || vault.status === 'invalid_format') {
    return { parsed: vault, source: 'vault' };
  }

  const envParsed = parseDiscordWebhookUrl(
    process.env.DISCORD_WEBHOOK_URL || '',
    'DISCORD_WEBHOOK_URL'
  );
  if (envParsed.url || envParsed.status === 'invalid_format') {
    return { parsed: envParsed, source: 'env' };
  }

  return {
    parsed: {
      url: null,
      status: 'not_configured',
      diagnostic: 'DISCORD_WEBHOOK_URL is not configured on the server.',
    },
    source: 'none',
  };
}

export function getConfiguredDiscordWebhookUrl(shopId?: string): string {
  return resolveDiscordWebhook(shopId).parsed.url || '';
}

export function getDiscordCapabilities(shopId?: string): DiscordCapabilities {
  const { parsed, source } = resolveDiscordWebhook(shopId);
  return {
    configured: Boolean(parsed.url),
    status: parsed.status,
    source,
    diagnostic: parsed.diagnostic,
  };
}

let cachedLiveProbe: { checkedAt: number; source: string; ok: boolean; statusCode: number | null; error: string | null } | null = null;

export async function verifyDiscordWebhookLive(shopId?: string): Promise<
  DiscordCapabilities & {
    liveChecked: boolean;
    liveOk: boolean | null;
    liveStatusCode: number | null;
  }
> {
  const base = getDiscordCapabilities(shopId);
  const { parsed, source } = resolveDiscordWebhook(shopId);
  if (!parsed.url) {
    return {
      ...base,
      liveChecked: false,
      liveOk: false,
      liveStatusCode: null,
    };
  }

  const now = Date.now();
  const cacheKey = `${shopId || 'env'}:${source}`;
  if (cachedLiveProbe && cachedLiveProbe.source === cacheKey && now - cachedLiveProbe.checkedAt < 15_000) {
    return {
      ...base,
      diagnostic: cachedLiveProbe.ok ? base.diagnostic : cachedLiveProbe.error,
      liveChecked: true,
      liveOk: cachedLiveProbe.ok,
      liveStatusCode: cachedLiveProbe.statusCode,
    };
  }

  try {
    const res = await fetch(parsed.url, {
      method: 'GET',
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    });
    if (res.ok) {
      cachedLiveProbe = { checkedAt: now, source: cacheKey, ok: true, statusCode: res.status, error: null };
      return {
        ...base,
        liveChecked: true,
        liveOk: true,
        liveStatusCode: res.status,
      };
    }
    const text = await res.text().catch(() => '');
    const { detail } = extractDiscordErrorDetail(text);
    const errMsg = `Discord rejected the configured webhook (HTTP ${res.status}${detail ? `: ${detail}` : ''}). Please generate a fresh webhook URL in Discord Server Settings -> Integrations -> Webhooks.`;
    cachedLiveProbe = { checkedAt: now, source: cacheKey, ok: false, statusCode: res.status, error: errMsg };
    return {
      ...base,
      status: 'invalid_format',
      diagnostic: errMsg,
      liveChecked: true,
      liveOk: false,
      liveStatusCode: res.status,
    };
  } catch (err) {
    const msg = err instanceof Error ? `Unable to reach Discord API: ${err.message}` : 'Unable to reach Discord API.';
    cachedLiveProbe = { checkedAt: now, source: cacheKey, ok: false, statusCode: null, error: msg };
    return {
      ...base,
      diagnostic: msg,
      liveChecked: true,
      liveOk: false,
      liveStatusCode: null,
    };
  }
}

function withWaitTrue(webhookUrl: string): string {
  const url = new URL(webhookUrl);
  url.searchParams.set('wait', 'true');
  return url.toString();
}

function parseRetryAfterMs(res: Response, bodyJson?: Record<string, unknown> | null): number | undefined {
  if (bodyJson && typeof bodyJson.retry_after === 'number' && Number.isFinite(bodyJson.retry_after)) {
    // Discord JSON retry_after is in seconds (float)
    return Math.min(120_000, Math.max(1000, Math.ceil(bodyJson.retry_after * 1000)));
  }

  const header = (res.headers.get('retry-after') || '').trim();
  if (!header) return undefined;

  const asSeconds = Number(header);
  if (Number.isFinite(asSeconds) && asSeconds > 0) {
    return Math.min(120_000, Math.max(1000, Math.ceil(asSeconds * 1000)));
  }

  const asDateMs = Date.parse(header);
  if (Number.isFinite(asDateMs)) {
    const delta = asDateMs - Date.now();
    if (delta > 0) {
      return Math.min(120_000, Math.max(1000, delta));
    }
  }

  return undefined;
}

function extractDiscordErrorDetail(rawText: string): {
  json: Record<string, unknown> | null;
  detail: string;
} {
  if (!rawText) return { json: null, detail: '' };
  try {
    const parsed = JSON.parse(rawText) as Record<string, unknown>;
    const msg = typeof parsed.message === 'string' ? parsed.message.trim() : '';
    const code =
      typeof parsed.code === 'number' || typeof parsed.code === 'string' ? String(parsed.code) : '';
    const detail = msg ? (code ? `${msg} (Discord code ${code})` : msg) : rawText.slice(0, 180);
    return { json: parsed, detail };
  } catch {
    return { json: null, detail: rawText.slice(0, 180) };
  }
}

export async function saveDiscordWebhookForOwner(
  shopId: string,
  rawWebhookUrl: string
): Promise<DiscordCapabilities> {
  if (!shopId) {
    throw new Error('Shop ID is required.');
  }

  getRequiredSecret('SERVICE_ACCOUNT_ENCRYPTION_KEY');

  const parsed = parseDiscordWebhookUrl(rawWebhookUrl, 'Discord Webhook URL');
  if (!parsed.url) {
    throw new Error(parsed.diagnostic || 'Invalid Discord webhook URL.');
  }

  // Verify live against Discord GET webhook endpoint before storing
  let verifyRes: Response;
  try {
    verifyRes = await fetch(parsed.url, {
      method: 'GET',
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    });
  } catch (err) {
    throw new Error(
      err instanceof Error
        ? `Could not reach Discord to verify webhook: ${err.message}`
        : 'Could not reach Discord to verify webhook.'
    );
  }

  if (!verifyRes.ok) {
    const text = await verifyRes.text().catch(() => '');
    const { detail } = extractDiscordErrorDetail(text);
    throw new Error(
      `Discord rejected this webhook (HTTP ${verifyRes.status})${detail ? `: ${detail}` : '.'}`
    );
  }

  const filePath = getDiscordVaultFilePath(shopId);
  const existingUnreadable =
    fs.existsSync(filePath) &&
    !readAndDecryptVaultFile(filePath, DISCORD_VAULT_HKDF_INFO, DISCORD_VAULT_V1_PREFIX).ok;

  writeVaultFileAtomic(
    filePath,
    JSON.stringify({ webhookUrl: parsed.url }),
    DISCORD_VAULT_HKDF_INFO,
    { preserveUnreadableBackup: existingUnreadable }
  );

  return getDiscordCapabilities(shopId);
}

export function removeDiscordWebhookForOwner(shopId: string): DiscordCapabilities {
  if (!shopId) return getDiscordCapabilities();
  const filePath = getDiscordVaultFilePath(shopId);
  if (fs.existsSync(filePath)) {
    fs.unlinkSync(filePath);
  }
  return getDiscordCapabilities(shopId);
}

function roundProfitMoney(val: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  return Math.round((n + Number.EPSILON) * 100) / 100;
}

function formatPKR(amount: number): string {
  const safe = roundMoneyUp(amount);
  const formatted = new Intl.NumberFormat('en-PK', {
    minimumFractionDigits: 0,
    maximumFractionDigits: 0,
  }).format(safe);
  return `PKR ${formatted}`;
}

function formatProfitPKR(amount: number): string {
  const safe = roundProfitMoney(amount);
  const hasDecimals = Math.round(safe * 100) % 100 !== 0;
  const formatted = new Intl.NumberFormat('en-PK', {
    minimumFractionDigits: hasDecimals ? 2 : 0,
    maximumFractionDigits: hasDecimals ? 2 : 0,
  }).format(safe);
  return `PKR ${formatted}`;
}

function formatQty(val: number): string {
  const safe = Number.isFinite(val) ? val : 0;
  return new Intl.NumberFormat('en-PK', { maximumFractionDigits: 2 }).format(safe);
}

function formatDateDDMMYYYY(isoDate: string): string {
  const trimmed = (isoDate || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return trimmed || '—';
  }
  const [y, m, d] = trimmed.split('-');
  return `${d}-${m}-${y}`;
}

function cleanText(val: string | undefined | null, maxLen = 200): string {
  const str = String(val || '')
    .replace(/\r/g, '')
    .trim();
  if (!str) return '';
  if (str.length <= maxLen) return str;
  return `${str.slice(0, Math.max(1, maxLen - 3))}...`;
}

function formatProductLines(items: DiscordNotificationItem[]): {
  description: string;
  computedTotal: number;
  totalQuantity: number;
} {
  const safeItems = Array.isArray(items) ? items : [];
  let computedTotal = 0;
  let totalQuantity = 0;
  const formattedLines: string[] = [];

  for (let idx = 0; idx < safeItems.length; idx += 1) {
    const item = safeItems[idx];
    const qty = Math.max(0, Number(item?.quantity) || 0);
    const unitPrice = Math.max(0, roundMoneyUp(Number(item?.unitPrice) || 0));
    const lineTotal =
      typeof item?.lineTotal === 'number' && Number.isFinite(item.lineTotal)
        ? Math.max(0, roundMoneyUp(item.lineTotal))
        : Math.max(0, roundMoneyUp(qty * unitPrice));

    computedTotal = roundMoneyUp(computedTotal + lineTotal);
    totalQuantity += qty;

    const name = cleanText(item?.productName || 'Product', 90) || 'Product';
    const unitSuffix = item?.unit ? ` ${cleanText(item.unit, 20)}` : '';
    formattedLines.push(
      `${idx + 1}. **${name}** — ${formatQty(qty)}${unitSuffix} × ${formatPKR(unitPrice)} = **${formatPKR(lineTotal)}**`
    );
  }

  const MAX_DESC_CHARS = 3500;
  const header = '**Products:**\n';
  let body = '';
  let includedCount = 0;

  for (const line of formattedLines) {
    const candidate = body ? `${body}\n${line}` : line;
    if (header.length + candidate.length > MAX_DESC_CHARS) {
      break;
    }
    body = candidate;
    includedCount += 1;
  }

  if (includedCount < formattedLines.length) {
    const remaining = formattedLines.length - includedCount;
    body = `${body ? `${body}\n` : ''}*...and ${remaining} more product${remaining === 1 ? '' : 's'}*`;
  }

  const summaryFooter = `\n\n**Items:** ${safeItems.length} · **Total Qty:** ${formatQty(totalQuantity)}`;
  const description = safeItems.length
    ? `${header}${body}${summaryFooter}`
    : 'No product lines included.';

  return { description, computedTotal, totalQuantity };
}

export function buildSaleEmbed(payload: DiscordSaleNotificationPayload) {
  const { description, computedTotal } = formatProductLines(payload.items);
  const totalSale =
    typeof payload.totalAmount === 'number' && Number.isFinite(payload.totalAmount)
      ? Math.max(0, roundMoneyUp(payload.totalAmount))
      : computedTotal;

  const dateTimeText =
    cleanText(payload.saleDateTime, 40) || formatDateDDMMYYYY(payload.saleDate) || '—';
  const staffName = cleanText(payload.staffName, 120) || 'Owner';
  const saleId = cleanText(payload.saleId, 80) || 'Sale';
  const customerName = cleanText(payload.customerName, 120);
  const notes = cleanText(payload.notes, 300);
  const saleTypeLabel = payload.saleType === 'wholesale' ? 'Wholesale' : 'Retail';

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Sale ID', value: `\`${saleId}\``, inline: true },
    { name: 'Sale Type', value: saleTypeLabel, inline: true },
    { name: 'Date & Time', value: dateTimeText, inline: true },
    { name: 'Staff Name', value: staffName, inline: true },
    ...(customerName ? [{ name: 'Customer', value: customerName, inline: true }] : []),
    { name: 'Payment Method', value: payload.paymentMethod === 'Online' ? 'Online' : 'Cash', inline: true },
    { name: 'Total Sale', value: `**${formatPKR(totalSale)}**`, inline: true },
  ];

  if (
    payload.paymentStatus ||
    typeof payload.amountPaid === 'number' ||
    (typeof payload.balanceDue === 'number' && payload.balanceDue > 0)
  ) {
    const paidVal =
      typeof payload.amountPaid === 'number' && Number.isFinite(payload.amountPaid)
        ? Math.max(0, roundMoneyUp(payload.amountPaid))
        : totalSale;
    const dueVal =
      typeof payload.balanceDue === 'number' && Number.isFinite(payload.balanceDue)
        ? Math.max(0, roundMoneyUp(payload.balanceDue))
        : Math.max(0, totalSale - paidVal);
    const statusLabel =
      payload.paymentStatus === 'unpaid'
        ? 'Unpaid'
        : payload.paymentStatus === 'partial'
          ? 'Partial'
          : dueVal > 0
            ? paidVal > 0
              ? 'Partial'
              : 'Unpaid'
            : 'Paid';

    fields.push(
      { name: 'Amount Paid', value: formatPKR(paidVal), inline: true },
      { name: 'Balance Due', value: formatPKR(dueVal), inline: true },
      { name: 'Payment Status', value: statusLabel, inline: true }
    );
  }

  if (typeof payload.totalProfit === 'number' && Number.isFinite(payload.totalProfit)) {
    fields.push({
      name: 'Total Profit',
      value: `**${formatProfitPKR(payload.totalProfit)}**`,
      inline: true,
    });
  }

  if (notes) {
    fields.push({ name: 'Notes', value: notes, inline: false });
  }

  return {
    title: cleanText(`New Sale • ${saleId}`, 250),
    description,
    color: 0x10b981,
    fields,
    footer: { text: 'CareMart Shop Manager • Sale Recorded' },
    timestamp: new Date().toISOString(),
  };
}

export function buildPurchaseEmbed(payload: DiscordPurchaseNotificationPayload) {
  const { description, computedTotal } = formatProductLines(payload.items);
  const totalPurchase =
    typeof payload.totalAmount === 'number' && Number.isFinite(payload.totalAmount)
      ? Math.max(0, roundMoneyUp(payload.totalAmount))
      : computedTotal;
  const amountPaid = Math.max(0, roundMoneyUp(Number(payload.amountPaid) || 0));
  const remainingBalance =
    typeof payload.balanceDue === 'number' && Number.isFinite(payload.balanceDue)
      ? Math.max(0, roundMoneyUp(payload.balanceDue))
      : Math.max(0, roundMoneyUp(totalPurchase - amountPaid));

  const purchaseId = cleanText(payload.purchaseId, 80) || 'Purchase';
  const supplierName = cleanText(payload.supplierName, 150) || 'Supplier';
  const notes = cleanText(payload.notes, 300);

  const fields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Purchase ID', value: `\`${purchaseId}\``, inline: true },
    { name: 'Date', value: formatDateDDMMYYYY(payload.purchaseDate) || '—', inline: true },
    { name: 'Supplier', value: supplierName, inline: true },
    { name: 'Total Purchase Amount', value: `**${formatPKR(totalPurchase)}**`, inline: true },
    { name: 'Amount Paid', value: formatPKR(amountPaid), inline: true },
    { name: 'Remaining Balance', value: `**${formatPKR(remainingBalance)}**`, inline: true },
    { name: 'Payment Method', value: payload.paymentMethod === 'Online' ? 'Online' : 'Cash', inline: true },
  ];

  if (notes) {
    fields.push({ name: 'Notes', value: notes, inline: false });
  }

  return {
    title: cleanText(`New Purchase • ${purchaseId}`, 250),
    description,
    color: 0x3b82f6,
    fields,
    footer: { text: 'CareMart Shop Manager • Purchase Recorded' },
    timestamp: new Date().toISOString(),
  };
}

export function buildExpenseEmbed(payload: DiscordExpenseNotificationPayload) {
  const expenseId = cleanText(payload.expenseId, 80) || 'Expense';
  const title = cleanText(payload.title, 150) || 'Business Expense';
  const categoryName = cleanText(payload.categoryName, 100) || 'Uncategorized';
  const amount = Math.max(0, roundMoneyUp(Number(payload.amount) || 0));
  const notes = cleanText(payload.notes, 400) || '—';

  return {
    title: cleanText(`New Expense • ${title}`, 250),
    color: 0xf59e0b,
    fields: [
      { name: 'Expense ID', value: `\`${expenseId}\``, inline: true },
      { name: 'Date', value: formatDateDDMMYYYY(payload.expenseDate) || '—', inline: true },
      { name: 'Category', value: categoryName, inline: true },
      { name: 'Expense Title', value: title, inline: true },
      { name: 'Amount', value: `**${formatPKR(amount)}**`, inline: true },
      { name: 'Payment Method', value: payload.paymentMethod === 'Online' ? 'Online' : 'Cash', inline: true },
      { name: 'Notes', value: notes, inline: false },
    ],
    footer: { text: 'CareMart Shop Manager • Expense Recorded' },
    timestamp: new Date().toISOString(),
  };
}

function sanitizeInlineCodeText(val: string | undefined | null, maxLen = 220): string {
  return cleanText(val, maxLen).replace(/`+/g, "'").replace(/\n+/g, ' ');
}

function formatIsoTimestampKarachi(rawIso?: string): string {
  const dt = rawIso ? new Date(rawIso) : new Date();
  if (Number.isNaN(dt.getTime())) return '—';
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Asia/Karachi',
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(dt);
    const get = (type: string) => parts.find((p) => p.type === type)?.value || '00';
    return `${get('day')}-${get('month')}-${get('year')} ${get('hour')}:${get('minute')}`;
  } catch {
    return dt.toISOString();
  }
}

function countEmbedCharacters(embed: {
  title?: string;
  description?: string;
  footer?: { text?: string };
  fields?: Array<{ name: string; value: string }>;
}): number {
  let total = (embed.title || '').length + (embed.description || '').length + (embed.footer?.text || '').length;
  if (Array.isArray(embed.fields)) {
    for (const f of embed.fields) {
      total += (f.name || '').length + (f.value || '').length;
    }
  }
  return total;
}

function formatLowInventoryItemBlock(item: DiscordLowInventoryItem, index: number): string {
  const name = cleanText(item.productName || 'Product', 80) || 'Product';
  const brand = cleanText(item.brandName, 50);
  const sku = cleanText(item.sku, 50);
  const unit = cleanText(item.unit || 'Unit', 20) || 'Unit';
  const currentStock = Number.isFinite(item.currentStock) ? item.currentStock : 0;
  const minStockLevel = Number.isFinite(item.minStockLevel) ? item.minStockLevel : 0;

  const metaParts: string[] = [];
  if (brand) metaParts.push(`Brand: ${brand}`);
  if (sku) metaParts.push(`SKU: ${sku}`);
  const metaText = metaParts.length > 0 ? ` (${metaParts.join(' · ')})` : '';

  const statusTag = currentStock <= 0 ? 'OUT OF STOCK' : 'LOW STOCK';
  const lines: string[] = [
    `**${index + 1}. ${name}**${metaText}`,
    `• Stock: **${formatQty(currentStock)} ${unit}** (Min: ${formatQty(minStockLevel)} ${unit}) — **${statusTag}**`,
  ];

  if (
    typeof item.suggestedOrderQty === 'number' &&
    Number.isFinite(item.suggestedOrderQty) &&
    item.suggestedOrderQty > 0
  ) {
    const targetSuffix =
      typeof item.maxStockLevel === 'number' &&
      Number.isFinite(item.maxStockLevel) &&
      item.maxStockLevel > minStockLevel
        ? ` (Target: ${formatQty(item.maxStockLevel)} ${unit})`
        : '';
    lines.push(`• Suggested Order: **${formatQty(item.suggestedOrderQty)} ${unit}**${targetSuffix}`);
  }

  const supplierName = cleanText(item.supplierName, 70) || 'Unassigned Supplier';
  const contactParts: string[] = [];
  const phone = cleanText(item.supplierPhone, 30);
  const email = cleanText(item.supplierEmail, 60);
  const address = cleanText(item.supplierAddress, 70);
  if (phone) contactParts.push(`Phone: ${phone}`);
  if (email) contactParts.push(`Email: ${email}`);
  if (address) contactParts.push(`Address: ${address}`);
  const contactSuffix = contactParts.length > 0 ? ` · ${contactParts.join(' · ')}` : ' · No contact saved';
  lines.push(`• Supplier: **${supplierName}**${contactSuffix}`);

  const copyMsg = sanitizeInlineCodeText(item.replenishmentMessage, 230);
  if (copyMsg) {
    lines.push(`• Message: \`${copyMsg}\``);
  }

  return lines.join('\n');
}

export function buildLowInventoryEmbeds(
  payload: DiscordLowInventoryNotificationPayload
): Array<Record<string, unknown>> {
  const safeItems = Array.isArray(payload.items) ? payload.items : [];
  const totalAffected = Math.max(
    safeItems.length,
    typeof payload.totalAffectedCount === 'number' && Number.isFinite(payload.totalAffectedCount)
      ? Math.floor(payload.totalAffectedCount)
      : safeItems.length
  );
  const outOfStockCount = safeItems.filter((i) => Number(i.currentStock) <= 0).length;
  const hasCriticalZero = outOfStockCount > 0;
  const color = hasCriticalZero ? 0xef4444 : 0xf59e0b;
  const timestamp = payload.triggeredAt || new Date().toISOString();
  const formattedTime = formatIsoTimestampKarachi(timestamp);

  const summaryFields: Array<{ name: string; value: string; inline?: boolean }> = [
    { name: 'Affected Products', value: `**${totalAffected}**`, inline: true },
    { name: 'Out of Stock', value: `**${outOfStockCount}**`, inline: true },
    { name: 'Checked At', value: formattedTime, inline: true },
  ];

  const firstTitle =
    safeItems.length === 1
      ? cleanText(`Low Inventory Alert • ${safeItems[0].productName}`, 250)
      : cleanText(`Low Inventory Alert • ${totalAffected} Products Need Restock`, 250);
  const footerText = 'CareMart Shop Manager • Low Inventory Alert';

  const MAX_EMBEDS = 10;
  const MAX_DESC_PER_EMBED = 3400;
  const MAX_TOTAL_CHARS = 5400; // Safe margin below Discord's 6000-character embed limit

  const blocks = safeItems.map((item, idx) => formatLowInventoryItemBlock(item, idx));

  const embeds: Array<{
    title: string;
    description: string;
    color: number;
    fields?: Array<{ name: string; value: string; inline?: boolean }>;
    footer?: { text: string };
    timestamp?: string;
  }> = [];

  let totalCharsUsed = 0;
  let itemCursor = 0;

  while (itemCursor < blocks.length && embeds.length < MAX_EMBEDS) {
    const isFirst = embeds.length === 0;
    const title = isFirst
      ? firstTitle
      : cleanText(`Low Inventory Alert (Continued ${embeds.length + 1})`, 250);
    const fields = isFirst ? summaryFields : undefined;
    const footer = isFirst ? { text: footerText } : undefined;
    const fixedOverhead = countEmbedCharacters({ title, description: '', fields, footer });

    if (totalCharsUsed + fixedOverhead + 120 > MAX_TOTAL_CHARS) {
      break;
    }

    const remainingGlobalBudget = MAX_TOTAL_CHARS - totalCharsUsed - fixedOverhead - 110;
    const maxDescHere = Math.min(MAX_DESC_PER_EMBED, remainingGlobalBudget);
    if (maxDescHere <= 0) break;

    let desc = '';
    while (itemCursor < blocks.length) {
      const block = blocks[itemCursor];
      const separator = desc ? '\n\n' : '';
      const candidate = `${desc}${separator}${block}`;
      if (candidate.length > maxDescHere) {
        if (!desc) {
          // Single block exceeded maxDescHere; truncate cleanly so we always make progress
          desc = cleanText(block, maxDescHere);
          itemCursor += 1;
        }
        break;
      }
      desc = candidate;
      itemCursor += 1;
    }

    if (!desc) break;

    const embed = {
      title,
      description: desc,
      color,
      ...(fields ? { fields } : {}),
      ...(footer ? { footer } : {}),
      ...(isFirst ? { timestamp } : {}),
    };
    embeds.push(embed);
    totalCharsUsed += countEmbedCharacters(embed);
  }

  const omittedCount = Math.max(0, totalAffected - itemCursor);
  if (omittedCount > 0 && embeds.length > 0) {
    const lastEmbed = embeds[embeds.length - 1];
    const overflowNotice = `\n\n*...and ${omittedCount} more low-stock product${omittedCount === 1 ? '' : 's'}. Review Inventory in CareMart for the full list.*`;
    if (
      lastEmbed.description.length + overflowNotice.length <= 4096 &&
      totalCharsUsed + overflowNotice.length <= 5900
    ) {
      lastEmbed.description = `${lastEmbed.description}${overflowNotice}`;
    }
  }

  if (embeds.length === 0) {
    embeds.push({
      title: firstTitle,
      description: 'Low stock detected, but no product details were supplied.',
      color,
      fields: summaryFields,
      footer: { text: footerText },
      timestamp,
    });
  }

  return embeds;
}

async function postEmbedsToDiscordWebhook(
  webhookUrl: string,
  embeds: Array<Record<string, unknown>>,
  logContext: string
): Promise<DiscordNotifyResult> {
  try {
    const res = await fetch(withWaitTrue(webhookUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        username: 'CareMart Shop Manager',
        embeds: embeds.slice(0, 10),
        allowed_mentions: { parse: [] },
      }),
      signal: AbortSignal.timeout(DISCORD_REQUEST_TIMEOUT_MS),
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      const { json, detail } = extractDiscordErrorDetail(errText);
      const retryAfterMs = res.status === 429 ? parseRetryAfterMs(res, json) : undefined;
      const retryable = res.status === 429 || res.status === 408 || res.status >= 500;
      console.warn(
        `Discord webhook failed (${res.status}) for ${logContext}: ${detail.slice(0, 180)}`
      );
      return {
        sent: false,
        code: res.status === 429 ? 'DISCORD_RATE_LIMITED' : 'DISCORD_WEBHOOK_REJECTED',
        statusCode: res.status,
        retryable,
        retryAfterMs,
        error: `Discord webhook returned HTTP ${res.status}${detail ? ` (${detail})` : ''}.`,
      };
    }

    let messageId: string | undefined;
    if (res.status !== 204) {
      const okJson = (await res.json().catch(() => null)) as { id?: unknown } | null;
      if (okJson && typeof okJson.id === 'string' && okJson.id) {
        messageId = okJson.id;
      }
    }

    return {
      sent: true,
      statusCode: res.status,
      messageId,
    };
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Discord webhook request failed.';
    console.warn(`Discord webhook network error for ${logContext}: ${message}`);
    return {
      sent: false,
      code: 'DISCORD_NETWORK_ERROR',
      retryable: true,
      error: message,
    };
  }
}

export async function sendDiscordTestNotification(
  shopId: string,
  actorLabel = 'Owner'
): Promise<DiscordNotifyResult> {
  const { parsed, source } = resolveDiscordWebhook(shopId);
  if (!parsed.url) {
    return {
      sent: false,
      skipped: true,
      retryable: false,
      code:
        parsed.status === 'invalid_format'
          ? 'DISCORD_WEBHOOK_INVALID'
          : 'DISCORD_WEBHOOK_NOT_CONFIGURED',
      reason:
        parsed.diagnostic ||
        'DISCORD_WEBHOOK_URL is not configured on the server.',
      error:
        parsed.diagnostic ||
        'DISCORD_WEBHOOK_URL is not configured on the server.',
    };
  }

  const embed = {
    title: 'CareMart Discord Test Alert',
    description:
      'Discord webhook delivery is verified and active for automatic Sales, Purchases, Expenses, and Low Inventory notifications.',
    color: 0x10b981,
    fields: [
      { name: 'Status', value: 'Connected', inline: true },
      {
        name: 'Source',
        value: source === 'vault' ? 'Encrypted Server Vault' : 'Server Environment Secret',
        inline: true,
      },
      { name: 'Triggered By', value: cleanText(actorLabel, 80) || 'Admin', inline: true },
      { name: 'Currency Format', value: formatPKR(1250), inline: true },
    ],
    footer: { text: 'CareMart Shop Manager • Diagnostic Check' },
    timestamp: new Date().toISOString(),
  };

  return postEmbedsToDiscordWebhook(parsed.url, [embed], `test:${shopId}`);
}

export async function sendDiscordTransactionNotification(
  shopId: string,
  payload: DiscordTransactionNotificationPayload
): Promise<DiscordNotifyResult> {
  const { parsed } = resolveDiscordWebhook(shopId);
  if (!parsed.url) {
    const isInvalid = parsed.status === 'invalid_format';
    return {
      sent: false,
      skipped: true,
      retryable: false,
      code: isInvalid ? 'DISCORD_WEBHOOK_INVALID' : 'DISCORD_WEBHOOK_NOT_CONFIGURED',
      reason:
        parsed.diagnostic ||
        'DISCORD_WEBHOOK_URL is not configured on the server.',
      error:
        parsed.diagnostic ||
        'DISCORD_WEBHOOK_URL is not configured on the server.',
    };
  }

  const dedupeRaw = cleanText(payload.dedupeId, 160);
  if (!dedupeRaw) {
    return {
      sent: false,
      skipped: false,
      retryable: false,
      code: 'INVALID_PAYLOAD',
      reason: 'Missing transaction identifier.',
      error: 'Missing transaction identifier.',
    };
  }

  if (
    payload.type === 'low_inventory' &&
    (!Array.isArray(payload.items) || payload.items.length === 0)
  ) {
    return {
      sent: false,
      skipped: false,
      retryable: false,
      code: 'INVALID_PAYLOAD',
      reason: 'Missing low-inventory items.',
      error: 'Missing low-inventory items.',
    };
  }

  const now = Date.now();
  pruneDedupeCache(now);
  const dedupeKey = `${shopId}:${payload.type}:${dedupeRaw}`;
  if (notifiedKeys.has(dedupeKey)) {
    return { sent: false, deduplicated: true, retryable: false };
  }

  // Prevent concurrent in-flight webhook requests from double-posting, without poisoning cache on failure
  if (inFlightKeys.has(dedupeKey)) {
    return { sent: false, deduplicated: true, retryable: false };
  }
  inFlightKeys.add(dedupeKey);

  let embeds: Array<Record<string, unknown>>;
  if (payload.type === 'sale') {
    embeds = [buildSaleEmbed(payload)];
  } else if (payload.type === 'purchase') {
    embeds = [buildPurchaseEmbed(payload)];
  } else if (payload.type === 'low_inventory') {
    embeds = buildLowInventoryEmbeds(payload);
  } else {
    embeds = [buildExpenseEmbed(payload)];
  }

  try {
    const result = await postEmbedsToDiscordWebhook(
      parsed.url,
      embeds,
      `${payload.type}:${dedupeRaw}`
    );
    if (result.sent) {
      notifiedKeys.set(dedupeKey, Date.now() + DEDUPE_TTL_MS);
    }
    return result;
  } finally {
    inFlightKeys.delete(dedupeKey);
  }
}
