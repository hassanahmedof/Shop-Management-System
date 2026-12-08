// @vitest-environment node
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscordLowInventoryNotificationPayload } from '../shared/discordSchema';
import { createCaremartApp, type ServerDependencies } from '../server';
import {
  buildExpenseEmbed,
  buildLowInventoryEmbeds,
  buildPurchaseEmbed,
  buildSaleEmbed,
} from './discordNotifier';
import { sanitizeUpsellRequestInput } from './upsellAdvisor';
import { resetServerCooccurrenceStore } from './upsellCooccurrenceStore';
import { resetServerFeedbackStore } from './upsellFeedbackStore';

const OWNER_UID = 'owner_low_inv_1';
const STAFF_UID = 'staff_low_inv_2';
const STAFF_ID = 'staff_doc_low_inv_2';

function countEmbedTotalChars(embeds: Array<Record<string, unknown>>): number {
  let total = 0;
  for (const e of embeds) {
    if (typeof e.title === 'string') total += e.title.length;
    if (typeof e.description === 'string') total += e.description.length;
    const footer = e.footer as { text?: string } | undefined;
    if (footer && typeof footer.text === 'string') total += footer.text.length;
    const fields = e.fields as Array<{ name: string; value: string }> | undefined;
    if (Array.isArray(fields)) {
      for (const f of fields) {
        total += (f.name || '').length + (f.value || '').length;
      }
    }
  }
  return total;
}

async function startTestServer(overrides: Partial<ServerDependencies>) {
  const app = createCaremartApp(overrides);
  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}

describe('server Discord low_inventory embeds, limits, authorization & deduplication', () => {
  let tempDir = '';
  let activeServer: Awaited<ReturnType<typeof startTestServer>> | null = null;
  let prevEnv: {
    OWNER_GATE_SECRET?: string;
    SESSION_SECRET?: string;
    SERVICE_ACCOUNT_ENCRYPTION_KEY?: string;
    DISCORD_WEBHOOK_URL?: string;
  };
  let originalFetch: typeof globalThis.fetch;

  beforeEach(() => {
    originalFetch = globalThis.fetch;
    prevEnv = {
      OWNER_GATE_SECRET: process.env.OWNER_GATE_SECRET,
      SESSION_SECRET: process.env.SESSION_SECRET,
      SERVICE_ACCOUNT_ENCRYPTION_KEY: process.env.SERVICE_ACCOUNT_ENCRYPTION_KEY,
      DISCORD_WEBHOOK_URL: process.env.DISCORD_WEBHOOK_URL,
    };
    process.env.OWNER_GATE_SECRET =
      'test-owner-gate-secret-0123456789abcdef0123456789abcdef01234567';
    process.env.SESSION_SECRET =
      'test-session-secret-0123456789abcdef0123456789abcdef0123456789abcd';
    process.env.SERVICE_ACCOUNT_ENCRYPTION_KEY =
      'test-vault-enc-key-0123456789abcdef0123456789abcdef0123456789abcd';
    process.env.DISCORD_WEBHOOK_URL =
      'https://discord.com/api/webhooks/123456789012345678/abcdefghijklmnopqrstuvwxyz1234567890';
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'caremart-discord-lowinv-'));
  });

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    if (activeServer) {
      await activeServer.close();
      activeServer = null;
    }
    if (prevEnv.OWNER_GATE_SECRET === undefined) delete process.env.OWNER_GATE_SECRET;
    else process.env.OWNER_GATE_SECRET = prevEnv.OWNER_GATE_SECRET;
    if (prevEnv.SESSION_SECRET === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = prevEnv.SESSION_SECRET;
    if (prevEnv.SERVICE_ACCOUNT_ENCRYPTION_KEY === undefined)
      delete process.env.SERVICE_ACCOUNT_ENCRYPTION_KEY;
    else process.env.SERVICE_ACCOUNT_ENCRYPTION_KEY = prevEnv.SERVICE_ACCOUNT_ENCRYPTION_KEY;
    if (prevEnv.DISCORD_WEBHOOK_URL === undefined) delete process.env.DISCORD_WEBHOOK_URL;
    else process.env.DISCORD_WEBHOOK_URL = prevEnv.DISCORD_WEBHOOK_URL;

    resetServerCooccurrenceStore(OWNER_UID, tempDir);
    resetServerFeedbackStore(OWNER_UID, tempDir);
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('formats combined low-inventory embeds cleanly and stays within Discord embed limits even for 45 products', () => {
    const items = Array.from({ length: 45 }, (_, idx) => ({
      productId: `prod_${idx + 1}`,
      productName: `CareMart Product ${idx + 1} Extra Long Title`,
      brandName: `Brand ${idx + 1}`,
      sku: `SKU-${1000 + idx}`,
      currentStock: idx % 3 === 0 ? 0 : 2,
      minStockLevel: 10,
      maxStockLevel: 50,
      unit: 'Pack',
      suggestedOrderQty: idx % 3 === 0 ? 50 : 48,
      supplierName: `Supplier ${idx + 1} Traders`,
      supplierPhone: '0300-1234567',
      supplierEmail: `sup${idx + 1}@example.com`,
      supplierAddress: 'Main Wholesale Market, Karachi',
      replenishmentMessage: `Hi Supplier ${idx + 1} Traders, please restock CareMart Product ${idx + 1}. Order qty: ${idx % 3 === 0 ? 50 : 48} Pack.`,
    }));

    const payload: DiscordLowInventoryNotificationPayload = {
      type: 'low_inventory',
      dedupeId: 'low_v1_45_abcdef1234567890',
      triggeredAt: '2026-11-30T10:00:00.000Z',
      totalAffectedCount: 45,
      items,
    };

    const embeds = buildLowInventoryEmbeds(payload);
    expect(embeds.length).toBeGreaterThanOrEqual(1);
    expect(embeds.length).toBeLessThanOrEqual(10);
    expect(countEmbedTotalChars(embeds)).toBeLessThanOrEqual(6000);

    for (const embed of embeds) {
      expect(String(embed.title || '').length).toBeLessThanOrEqual(256);
      expect(String(embed.description || '').length).toBeLessThanOrEqual(4096);
      const fields = (embed.fields as unknown[]) || [];
      expect(fields.length).toBeLessThanOrEqual(25);
    }

    const firstDesc = String(embeds[0].description || '');
    expect(firstDesc).toContain('CareMart Product 1 Extra Long Title');
    expect(firstDesc).toContain('SKU: SKU-1000');
    expect(firstDesc).toContain('Suggested Order: **50 Pack**');
    expect(firstDesc).toContain('Supplier 1 Traders');
    expect(firstDesc).toContain('0300-1234567');
  });

  it('delivers owner low_inventory notification via /api/notifications/discord, deduplicates replays, and blocks staff/invalid payloads', async () => {
    const docMap = new Map<string, Record<string, unknown>>([
      ['appState/ownerSetup', { ownerUid: OWNER_UID, initialized: true }],
      [`staffAuthMap/${STAFF_UID}`, { isActive: true, shopId: OWNER_UID, staffId: STAFF_ID }],
      [
        `shops/${OWNER_UID}/staff/${STAFF_ID}`,
        {
          ownerUid: OWNER_UID,
          authUid: STAFF_UID,
          isActive: true,
          role: 'sales_staff',
          permissions: { canAddSales: true },
        },
      ],
    ]);

    const webhookCalls: Array<{ embeds: unknown[] }> = [];
    globalThis.fetch = vi.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const urlStr = String(url);
      if (urlStr.startsWith('https://discord.com/api/webhooks/')) {
        webhookCalls.push(JSON.parse(String(init?.body || '{}')) as { embeds: unknown[] });
        return new Response(JSON.stringify({ id: 'discord_msg_low_1' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return originalFetch(url, init);
    }) as typeof globalThis.fetch;

    activeServer = await startTestServer({
      cooccurrenceCacheDir: tempDir,
      feedbackCacheDir: tempDir,
      verifyFirebaseIdToken: async (token: string) => {
        if (token === 'owner-token') {
          return {
            uid: OWNER_UID,
            email: 'owner@example.com',
            emailVerified: true,
            provider: 'password',
            name: 'Owner',
          };
        }
        if (token === 'staff-token') {
          return {
            uid: STAFF_UID,
            email: 'staff@staff.caremart.app',
            emailVerified: true,
            provider: 'password',
            name: 'Staff',
          };
        }
        throw new Error('Invalid token');
      },
      firestoreGetDoc: async (docPath: string) => docMap.get(docPath) ?? null,
    });

    const validPayload: DiscordLowInventoryNotificationPayload = {
      type: 'low_inventory',
      dedupeId: 'low_v1_2_server_test_hash',
      triggeredAt: '2026-11-30T10:15:00.000Z',
      totalAffectedCount: 2,
      items: [
        {
          productId: 'p1',
          productName: 'Nofea Maxi Thick 16s',
          brandName: 'Nofea',
          currentStock: 2,
          minStockLevel: 5,
          maxStockLevel: 24,
          unit: 'Pack',
          suggestedOrderQty: 22,
          supplierName: 'Metro Wholesale',
          supplierPhone: '0300-5556677',
          replenishmentMessage:
            'Hi Metro Wholesale, please restock Nofea Maxi Thick 16s (Nofea). Order qty: 22 Pack.',
        },
        {
          productId: 'p2',
          productName: 'Dettol Soap 115g',
          brandName: 'Dettol',
          currentStock: 0,
          minStockLevel: 6,
          unit: 'Piece',
          supplierName: 'Unassigned Supplier',
          replenishmentMessage:
            'Hi Supplier, please replenish Dettol Soap 115g (Dettol). Current stock: 0 Piece (Min: 6 Piece). Please confirm restock qty.',
        },
      ],
    };

    // 1. Staff rejected with 403 for low_inventory alerts
    const staffRes = await originalFetch(`${activeServer.baseUrl}/api/notifications/discord`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer staff-token',
      },
      body: JSON.stringify(validPayload),
    });
    expect(staffRes.status).toBe(403);

    // 2. Empty items rejected with 400
    const badRes = await originalFetch(`${activeServer.baseUrl}/api/notifications/discord`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify({ ...validPayload, items: [] }),
    });
    expect(badRes.status).toBe(400);

    // 3. Owner request succeeds and posts ONE Discord message containing both items
    const okRes = await originalFetch(`${activeServer.baseUrl}/api/notifications/discord`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify(validPayload),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as { ok: boolean; sent: boolean; messageId?: string };
    expect(okBody).toMatchObject({ ok: true, sent: true, messageId: 'discord_msg_low_1' });
    expect(webhookCalls).toHaveLength(1);
    expect(webhookCalls[0].embeds.length).toBe(1);

    // 4. Duplicate/concurrent replay returns deduplicated: true without second Discord webhook call
    const replayRes = await originalFetch(`${activeServer.baseUrl}/api/notifications/discord`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer owner-token',
      },
      body: JSON.stringify(validPayload),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { ok: boolean; deduplicated?: boolean };
    expect(replayBody).toMatchObject({ ok: true, deduplicated: true });
    expect(webhookCalls).toHaveLength(1);
  });

  it('rounds customer-facing Discord embed prices and upsell candidate prices UP to whole PKR while preserving 2-decimal totalProfit', () => {
    const saleEmbed = buildSaleEmbed({
      type: 'sale',
      dedupeId: 'sale_round_1',
      saleId: 'INV-500',
      saleDate: '2026-03-11',
      saleDateTime: '11-03-2026 14:30',
      staffName: 'Owner',
      paymentMethod: 'Cash',
      totalAmount: 151.5,
      totalProfit: 118.67,
      items: [
        {
          productName: 'Loose Cereal',
          quantity: 1.5,
          unitPrice: 100.2,
          lineTotal: 151.5,
          unit: 'Kg',
        },
      ],
    });
    expect(saleEmbed.description).toContain('PKR 101');
    expect(saleEmbed.description).toContain('PKR 152');
    expect(saleEmbed.fields).toContainEqual(
      expect.objectContaining({ name: 'Total Sale', value: '**PKR 152**' })
    );
    expect(saleEmbed.fields).toContainEqual(
      expect.objectContaining({ name: 'Total Profit', value: '**PKR 118.67**' })
    );

    const purchaseEmbed = buildPurchaseEmbed({
      type: 'purchase',
      dedupeId: 'pur_round_1',
      purchaseId: 'PR-500',
      purchaseDate: '2026-03-11',
      supplierName: 'Metro Traders',
      paymentMethod: 'Cash',
      totalAmount: 999.4,
      amountPaid: 400.2,
      balanceDue: 598.1,
      items: [
        {
          productName: 'Diapers Box',
          quantity: 1,
          unitPrice: 999.4,
          lineTotal: 999.4,
          unit: 'Box',
        },
      ],
    });
    expect(purchaseEmbed.fields).toContainEqual(
      expect.objectContaining({ name: 'Total Purchase Amount', value: '**PKR 1,000**' })
    );
    expect(purchaseEmbed.fields).toContainEqual(
      expect.objectContaining({ name: 'Amount Paid', value: 'PKR 401' })
    );
    expect(purchaseEmbed.fields).toContainEqual(
      expect.objectContaining({ name: 'Remaining Balance', value: '**PKR 599**' })
    );

    const expenseEmbed = buildExpenseEmbed({
      type: 'expense',
      dedupeId: 'exp_round_1',
      expenseId: 'EXP-1',
      expenseDate: '2026-03-11',
      title: 'Tea & Snacks',
      categoryName: 'Misc',
      amount: 101.01,
      paymentMethod: 'Cash',
    });
    expect(expenseEmbed.fields).toContainEqual(
      expect.objectContaining({ name: 'Amount', value: '**PKR 102**' })
    );

    const sanitizedUpsell = sanitizeUpsellRequestInput({
      cart: [{ id: 'p1', name: 'Tea', categoryName: 'Grocery', brandName: 'Tapal', quantity: 1 }],
      candidates: [
        {
          id: 'p2',
          name: 'Sugar',
          categoryName: 'Grocery',
          brandName: 'Brand',
          salePrice: 145.25,
          unitName: 'Kg',
          stockSummary: '10 Kg',
        },
      ],
    });
    expect(sanitizedUpsell?.candidates[0].salePrice).toBe(146);
  });
});
