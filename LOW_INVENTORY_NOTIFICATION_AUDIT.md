# Low Inventory Discord Notifications Implementation Summary

## Overview
Implemented automatic, non-blocking **Low Inventory Discord Notifications** by reusing CareMart's existing Discord webhook infrastructure (`shared/discordSchema.ts`, `src/services/discordNotificationService.ts`, `/api/notifications/discord` in `server.ts`, and `server/discordNotifier.ts`).

---

## Architecture & Changes

### 1. Shared Payload Schema (`/shared/discordSchema.ts`)
- Added `DiscordLowInventoryItem` and `DiscordLowInventoryNotificationPayload` (`type: 'low_inventory'`) to `DiscordTransactionNotificationPayload`.
- Captures per-item `productId`, `productName`, `brandName`, optional `sku`, `currentStock`, `minStockLevel`, optional `maxStockLevel`, `unit`, optional `suggestedOrderQty`, `supplierId`, `supplierName`, `supplierPhone`, `supplierEmail`, `supplierAddress`, and ready-to-copy `replenishmentMessage`.

### 2. Server Formatting, Limits & Validation (`/server/discordNotifier.ts`, `/server.ts`)
- Added `buildLowInventoryEmbeds(payload)` in `server/discordNotifier.ts`:
  - Renders ONE combined Discord message per alert batch across `1..10` embeds (`postEmbedsToDiscordWebhook`).
  - Strictly enforces Discord embed constraints (`<= 10` embeds, `title <= 256`, `description <= 4096`, `fields <= 25`, total embed characters `<= 6000` with overflow truncation notice at scale).
  - Highlights `OUT OF STOCK` (`<= 0`) vs `LOW STOCK` (`<= minStockLevel`), displays supplier contact details when present, shows `Suggested Order` strictly when reliable target data exists, and formats each item's short copyable replenishment message inside an inline code block.
- Updated `POST /api/notifications/discord` in `server.ts` to validate and accept `type: 'low_inventory'` payloads for authenticated Owner/Admin sessions while rejecting `sales_staff` (`403`) and malformed payloads (`400`), using server-side deduplication (`notifiedKeys` + `inFlightKeys`).

### 3. Non-Blocking Background Monitor (`/src/services/lowInventoryNotificationService.ts`, `/src/contexts/ShopDataContext.tsx`)
- Created `lowInventoryNotificationService.ts` and hooked it into `ShopDataContext.tsx` for owner sessions after `liveListenersSettled === true`:
  - **Zero Checkout Overhead:** `createSale()` and `SalesPage.tsx` are untouched—no blocking calls, no extra Firestore reads, no extra writes, and no new Firestore listeners.
  - **Covers All Inventory Sources:** Automatically reacts to live `products` and `suppliers` snapshots from sales, sale edits/cancellations, purchases/cancellations, stock adjustments, website order confirmations, product edits, and offline staff sale reconciliations (`reconcileStaffSaleToOwnerLedger`).
  - **Debounced Coalescing (`1500ms`, `4000ms` max wait):** Groups multiple rapid product crossings into **ONE** combined `low_inventory` Discord alert, cancels buffered items replenished before flush, and flushes synchronously into `localStorage` on `pagehide`/`beforeunload`/unmount.
  - **Reliable Suggested Order Quantity:** Computed strictly when `maxStockLevel > minStockLevel` and `maxStockLevel > currentStock` (`maxStockLevel - max(0, currentStock)`); omitted otherwise without guessing.
  - **Episode Deduplication & Replenishment Reset:** Persists per-shop alert episode state (`cm_low_stock_state_v1_<shopId>`) and generates deterministic episode hashes (`low_v1_<count>_<hash>`) so subsequent sales, page reloads, offline syncs, or multi-device concurrent triggers do not duplicate alerts; replenishing above `minStockLevel` resets state to allow future alerts.
  - **Failure & Offline Resilience:** Dispatches via `enqueueDiscordTransaction` (`cm_discord_queue_v1`), inheriting offline deferral, exponential backoff, HTTP 429 `Retry-After` handling, and Settings UI retry support.

---

## Verification
- **Client & Queue Integration Tests (`/src/services/lowInventoryNotificationService.test.ts`):** 8/8 passing (combined multi-product alert, full product/supplier/contact fields, reliable vs omitted suggested order qty, duplicate prevention + replenishment re-entry, debounce cancellation on quick undo, offline/staff reconciliation, 429/network retries, offline deferral + 503 manual retry, deterministic `dedupeId` + `pagehide` flush).
- **Server Embeds & Route Tests (`/server/discordNotifierLowInventory.test.ts`):** 2/2 passing (45-product scale within Discord 6000-char / 10-embed limits, Owner authorization, replay deduplication, staff `403` and invalid payload `400` enforcement).
- **Typecheck & Build:** `compile_applet` and `lint_applet` (`tsc --noEmit`) passed with zero errors.
