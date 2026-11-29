export type PerfCategory =
  | 'sales_save'
  | 'firebase_tx'
  | 'catalog_search'
  | 'discord_async'
  | 'sheets_sync'
  | 'startup';

export interface PerfCounts {
  queries?: number;
  docsRead?: number;
  docsWritten?: number;
  txAttempts?: number;
}

export interface PerfMetricEntry {
  id: number;
  category: PerfCategory;
  name: string;
  durationMs: number;
  timestampIso: string;
  counts?: PerfCounts;
  meta?: Record<string, string | number | boolean>;
}

export interface PerfSummaryItem {
  count: number;
  avgMs: number;
  maxMs: number;
  lastMs: number;
  totalQueries: number;
  totalReads: number;
  avgReads: number;
  maxReads: number;
  totalWrites: number;
  avgWrites: number;
  maxWrites: number;
  maxTxAttempts: number;
}

export interface SalesSavePhaseSummary {
  durationMs: number;
  queries: number;
  docsRead: number;
  docsWritten: number;
  txAttempts: number;
  meta?: Record<string, string | number | boolean>;
}

export interface SalesSaveBreakdown {
  timestampIso: string;
  clientValidatePrep: SalesSavePhaseSummary | null;
  sellerLookup: SalesSavePhaseSummary | null;
  preBatchQuery: SalesSavePhaseSummary | null;
  txReads: SalesSavePhaseSummary | null;
  txCommit: SalesSavePhaseSummary | null;
  createSaleTotal: SalesSavePhaseSummary | null;
  uiResponseRaf: SalesSavePhaseSummary | null;
  postSaleStaffCatalogSync: SalesSavePhaseSummary | null;
  postSaleStorefrontCatalogSync: SalesSavePhaseSummary | null;
  totals: {
    blockingDurationMs: number;
    uiResponseRafMs: number;
    totalQueries: number;
    totalDocsRead: number;
    totalDocsWritten: number;
    postSaleCatalogWrites: number;
    txAttempts: number;
    fastPathUsed: boolean;
    fallbackTriggered: boolean;
  };
}

const MAX_PERF_ENTRIES = 200;
const entries: PerfMetricEntry[] = [];
let nextId = 1;

function nowMs(): number {
  if (typeof performance !== 'undefined' && typeof performance.now === 'function') {
    return performance.now();
  }
  return Date.now();
}

export function startPerfTimer(): () => number {
  const start = nowMs();
  return () => Math.max(0, Math.round((nowMs() - start) * 100) / 100);
}

export function recordPerfMetric(
  category: PerfCategory,
  name: string,
  durationMs: number,
  meta?: Record<string, string | number | boolean>,
  counts?: PerfCounts
): PerfMetricEntry {
  const normalizedCounts = counts
    ? {
        ...(counts.queries !== undefined ? { queries: counts.queries } : {}),
        ...(counts.docsRead !== undefined ? { docsRead: counts.docsRead } : {}),
        ...(counts.docsWritten !== undefined ? { docsWritten: counts.docsWritten } : {}),
        ...(counts.txAttempts !== undefined ? { txAttempts: counts.txAttempts } : {}),
      }
    : undefined;

  const entry: PerfMetricEntry = {
    id: nextId++,
    category,
    name,
    durationMs: Math.max(0, Math.round(durationMs * 100) / 100),
    timestampIso: new Date().toISOString(),
    ...(normalizedCounts ? { counts: normalizedCounts } : {}),
    ...(meta ? { meta } : {}),
  };

  entries.push(entry);
  if (entries.length > MAX_PERF_ENTRIES) {
    entries.splice(0, entries.length - MAX_PERF_ENTRIES);
  }

  if (typeof import.meta !== 'undefined' && (import.meta as { env?: { DEV?: boolean } }).env?.DEV) {
    const countsSuffix = normalizedCounts ? ` counts=${JSON.stringify(normalizedCounts)}` : '';
    const metaSuffix = meta ? ` ${JSON.stringify(meta)}` : '';
    console.debug(
      `[Perf:${category}] ${name}: ${entry.durationMs.toFixed(1)}ms${countsSuffix}${metaSuffix}`
    );
  }

  return entry;
}

export function getPerfMetrics(category?: PerfCategory): PerfMetricEntry[] {
  if (!category) return [...entries];
  return entries.filter((e) => e.category === category);
}

export function clearPerfMetrics(): void {
  entries.length = 0;
}

export function getPerfSummary(): Record<string, PerfSummaryItem> {
  const grouped = new Map<
    string,
    {
      sum: number;
      count: number;
      max: number;
      last: number;
      sumQueries: number;
      sumReads: number;
      maxReads: number;
      sumWrites: number;
      maxWrites: number;
      maxTxAttempts: number;
    }
  >();
  for (const e of entries) {
    const key = `${e.category}:${e.name}`;
    const q = e.counts?.queries ?? 0;
    const r = e.counts?.docsRead ?? 0;
    const w = e.counts?.docsWritten ?? 0;
    const a = e.counts?.txAttempts ?? 0;
    const cur = grouped.get(key);
    if (!cur) {
      grouped.set(key, {
        sum: e.durationMs,
        count: 1,
        max: e.durationMs,
        last: e.durationMs,
        sumQueries: q,
        sumReads: r,
        maxReads: r,
        sumWrites: w,
        maxWrites: w,
        maxTxAttempts: a,
      });
    } else {
      cur.sum += e.durationMs;
      cur.count += 1;
      if (e.durationMs > cur.max) cur.max = e.durationMs;
      cur.last = e.durationMs;
      cur.sumQueries += q;
      cur.sumReads += r;
      if (r > cur.maxReads) cur.maxReads = r;
      cur.sumWrites += w;
      if (w > cur.maxWrites) cur.maxWrites = w;
      if (a > cur.maxTxAttempts) cur.maxTxAttempts = a;
    }
  }
  const summary: Record<string, PerfSummaryItem> = {};
  for (const [k, v] of grouped.entries()) {
    summary[k] = {
      count: v.count,
      avgMs: Math.round((v.sum / v.count) * 100) / 100,
      maxMs: v.max,
      lastMs: v.last,
      totalQueries: v.sumQueries,
      totalReads: v.sumReads,
      avgReads: Math.round((v.sumReads / v.count) * 100) / 100,
      maxReads: v.maxReads,
      totalWrites: v.sumWrites,
      avgWrites: Math.round((v.sumWrites / v.count) * 100) / 100,
      maxWrites: v.maxWrites,
      maxTxAttempts: v.maxTxAttempts,
    };
  }
  return summary;
}

function aggregatePhase(slice: PerfMetricEntry[], category: PerfCategory, name: string): SalesSavePhaseSummary | null {
  const matched = slice.filter((e) => e.category === category && e.name === name);
  if (matched.length === 0) return null;
  let durationMs = 0;
  let queries = 0;
  let docsRead = 0;
  let docsWritten = 0;
  let txAttempts = 0;
  let mergedMeta: Record<string, string | number | boolean> | undefined;

  for (const m of matched) {
    durationMs = Math.round((durationMs + m.durationMs) * 100) / 100;
    queries += m.counts?.queries ?? 0;
    docsRead += m.counts?.docsRead ?? 0;
    docsWritten += m.counts?.docsWritten ?? 0;
    txAttempts = Math.max(txAttempts, m.counts?.txAttempts ?? 0);
    if (m.meta) {
      mergedMeta = { ...(mergedMeta || {}), ...m.meta };
    }
  }
  return {
    durationMs,
    queries,
    docsRead,
    docsWritten,
    txAttempts,
    ...(mergedMeta ? { meta: mergedMeta } : {}),
  };
}

export function getSalesSaveBreakdown(): SalesSaveBreakdown | null {
  let latestTotalIdx = -1;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (
      (e.category === 'firebase_tx' && e.name === 'create_sale_total') ||
      (e.category === 'sales_save' && e.name === 'owner_checkout_commit')
    ) {
      latestTotalIdx = i;
      break;
    }
  }

  if (latestTotalIdx === -1) return null;

  // Walk backward to the start of the latest sale save (right after previous create_sale_total / owner_checkout_commit or next client_validate_prep)
  let startIdx = 0;
  for (let i = latestTotalIdx - 1; i >= 0; i -= 1) {
    const e = entries[i];
    if (e.category === 'sales_save' && e.name === 'client_validate_prep') {
      startIdx = i;
      break;
    }
    if (
      (e.category === 'firebase_tx' && e.name === 'create_sale_total') ||
      (e.category === 'sales_save' && e.name === 'owner_checkout_commit')
    ) {
      startIdx = i + 1;
      break;
    }
  }

  // Include immediate post-sale RAF & catalog sync entries after latestTotalIdx up to the next sale start
  let endIdx = entries.length;
  for (let i = latestTotalIdx + 1; i < entries.length; i += 1) {
    const e = entries[i];
    if (
      (e.category === 'sales_save' && e.name === 'client_validate_prep') ||
      (e.category === 'firebase_tx' && e.name === 'create_sale_seller_lookup')
    ) {
      endIdx = i;
      break;
    }
  }

  const slice = entries.slice(startIdx, endIdx);
  const clientValidatePrep = aggregatePhase(slice, 'sales_save', 'client_validate_prep');
  const sellerLookup = aggregatePhase(slice, 'firebase_tx', 'create_sale_seller_lookup');
  const preBatchQuery = aggregatePhase(slice, 'firebase_tx', 'create_sale_pre_batch_query');
  const txReads = aggregatePhase(slice, 'firebase_tx', 'create_sale_tx_reads');
  const txCommit = aggregatePhase(slice, 'firebase_tx', 'create_sale_tx_commit');
  const createSaleTotal = aggregatePhase(slice, 'firebase_tx', 'create_sale_total');
  const uiResponseRaf = aggregatePhase(slice, 'sales_save', 'ui_response_raf');
  const postSaleStaffCatalogSync = aggregatePhase(
    slice,
    'firebase_tx',
    'post_sale_staff_catalog_sync'
  );
  const postSaleStorefrontCatalogSync = aggregatePhase(
    slice,
    'firebase_tx',
    'post_sale_storefront_catalog_sync'
  );

  const totalQueries = (preBatchQuery?.queries ?? 0) + (sellerLookup?.queries ?? 0);
  const totalDocsRead =
    createSaleTotal?.docsRead ??
    (sellerLookup?.docsRead ?? 0) + (preBatchQuery?.docsRead ?? 0) + (txReads?.docsRead ?? 0);
  const totalDocsWritten = createSaleTotal?.docsWritten ?? (txCommit?.docsWritten ?? 0);
  const postSaleCatalogWrites =
    (postSaleStaffCatalogSync?.docsWritten ?? 0) +
    (postSaleStorefrontCatalogSync?.docsWritten ?? 0);
  const txAttempts =
    createSaleTotal?.txAttempts || txCommit?.txAttempts || txReads?.txAttempts || 1;
  const fallbackTriggered = Boolean(
    createSaleTotal?.meta?.fallbackTriggered || preBatchQuery?.meta?.fallbackTriggered
  );
  const fastPathUsed = Boolean(createSaleTotal?.meta?.fastPathUsed) && !fallbackTriggered;

  return {
    timestampIso: entries[latestTotalIdx].timestampIso,
    clientValidatePrep,
    sellerLookup,
    preBatchQuery,
    txReads,
    txCommit,
    createSaleTotal,
    uiResponseRaf,
    postSaleStaffCatalogSync,
    postSaleStorefrontCatalogSync,
    totals: {
      blockingDurationMs:
        createSaleTotal?.durationMs ??
        Math.round(
          ((sellerLookup?.durationMs ?? 0) +
            (preBatchQuery?.durationMs ?? 0) +
            (txReads?.durationMs ?? 0) +
            (txCommit?.durationMs ?? 0)) *
            100
        ) / 100,
      uiResponseRafMs: uiResponseRaf?.durationMs ?? 0,
      totalQueries,
      totalDocsRead,
      totalDocsWritten,
      postSaleCatalogWrites,
      txAttempts,
      fastPathUsed,
      fallbackTriggered,
    },
  };
}

if (typeof window !== 'undefined') {
  (window as unknown as { __cmPerf?: unknown }).__cmPerf = {
    getMetrics: getPerfMetrics,
    getSummary: getPerfSummary,
    getSalesSaveBreakdown,
    clear: clearPerfMetrics,
  };
}
