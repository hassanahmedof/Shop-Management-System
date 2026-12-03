# Care Mart

Retail shop management system for baby care, hygiene, personal care, and general retail stores. Care Mart provides point-of-sale checkout, FIFO batch inventory costing, purchase and cancellation workflows, expense tracking, profit & loss reporting, Excel/PDF exports, role-based Owner/Admin and Sales Staff access, and optional Google Sheets, Discord, and Gemini integrations.

## Architecture Overview

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS v4, Recharts, jsPDF, SheetJS (`xlsx`)
- **Backend Server (`server.ts`):** Express server providing `/api/*` authentication verification, session cookies, encrypted credential vaults, Google Sheets sync, Discord webhook notifications, and upsell endpoints
- **Database & Auth:** Firebase Authentication and Cloud Firestore with tenant-isolated security rules (`firestore.rules`) and composite indexes (`firestore.indexes.json`)
- **Build & Runtime:**
  - Development runs `tsx server.ts` with Vite middleware on port `3000`.
  - Production compiles the Vite frontend into `dist/` and bundles `server.ts` into `dist-server/server.js`, which serves both `/api/*` routes and static frontend assets.

## Prerequisites

- **Node.js** v20 or newer (recommended)
- **npm** (or Bun for lockfile workflows)
- A **Firebase project** with Cloud Firestore and Firebase Authentication enabled (Email/Password and/or Google Sign-In)

## Local Setup

1. **Install dependencies:**

   ```bash
   npm install
   ```

2. **Configure Firebase client settings:**

   Provide Firebase config either via a local `firebase-applet-config.json` (see `firebase-applet-config.example.json`) or via environment variables (`FIREBASE_PROJECT_ID` and `VITE_FIREBASE_*`).

3. **Configure environment variables:**

   Copy `.env.example` to `.env` and fill in the required server secrets before starting the app:

   ```bash
   cp .env.example .env
   ```

   Never commit `.env`, `firebase-applet-config.json`, or any service account JSON files to version control.

## Environment Variables

### Required Server Secrets (Startup Fails if Missing)

`server.ts` validates these three secrets at startup via `validateRequiredSecrets()` (`server/vaultCrypto.ts`). Each must be at least **32 random characters** and must **never** be exposed in frontend `VITE_*` variables:

| Variable | Description |
| --- | --- |
| `OWNER_GATE_SECRET` | Server secret (`>= 32` chars) used to compute SHA-256 owner setup proof hashes during `/api/auth/verify-owner`. |
| `SESSION_SECRET` | Server secret (`>= 32` chars) used to sign and verify HMAC-SHA256 `HttpOnly` `caremart_session` cookies (`/api/auth/verify-owner`, `/api/auth/verify-staff`, `/api/auth/session`). |
| `SERVICE_ACCOUNT_ENCRYPTION_KEY` | Master key (`>= 32` chars) used with HKDF-SHA256 and AES-256-GCM to encrypt optional server credential vaults at rest. |

You can generate strong 32+ character secrets locally with:

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

### Owner & Firebase Configuration

| Variable | Description |
| --- | --- |
| `OWNER_EMAIL` | Server-side authorized Owner email configuration (must not be a `@staff.caremart.app` synthetic address). Checked server-side and exposed only as boolean readiness flags (`ownerConfigured` on `/api/health` and `ownerEmailConfigured` on `/api/auth/owner-setup-status`), never returned as plaintext. Single-owner enforcement and delegated admin access are persisted in Firestore (`appState/ownerSetup`, `admins/{uid}`, `adminAuthMap/{uid}`). |
| `FIREBASE_PROJECT_ID` | Server-side Firebase project ID override. Required at startup if `firebase-applet-config.json` is not present and `VITE_FIREBASE_PROJECT_ID` is unset. |
| `FIREBASE_DATABASE_ID` | Firestore database ID override (defaults to `(default)`). |
| `VITE_FIREBASE_PROJECT_ID`, `VITE_FIREBASE_APP_ID`, `VITE_FIREBASE_API_KEY`, `VITE_FIREBASE_AUTH_DOMAIN`, `VITE_FIREBASE_DATABASE_ID`, `VITE_FIREBASE_STORAGE_BUCKET`, `VITE_FIREBASE_MESSAGING_SENDER_ID`, `VITE_FIREBASE_MEASUREMENT_ID` | Public Firebase Web SDK configuration overrides when `firebase-applet-config.json` is omitted. |

### Optional Runtime & Integration Variables

| Variable | Description |
| --- | --- |
| `PORT` | HTTP port the Express server binds to (`0.0.0.0:$PORT`, defaults to `3000`). |
| `APP_URL` | Hosted base URL for self-referential links and OAuth/API references. |
| `LEGACY_ENCRYPTION_KEYS` | Comma-separated prior `SERVICE_ACCOUNT_ENCRYPTION_KEY` values used during key rotation to decrypt and upgrade older vault files. |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Optional server-side Google Cloud Service Account JSON credential for background Google Sheets synchronization. |
| `GOOGLE_SPREADSHEET_ID` | Optional target Google Spreadsheet ID shared with the Service Account as Editor. |
| `DISCORD_WEBHOOK_URL` | Optional server-side Discord Incoming Webhook URL for automatic sale, purchase, expense, and low-inventory alerts. |
| `GEMINI_API_KEY` | Optional server-side Gemini API key (`>= 16` chars) used by `/api/upsell/suggest`. Local/co-occurrence upsell recommendations continue working when unset. |

## Available Scripts

| Command | Purpose |
| --- | --- |
| `npm run dev` | Start the development server (`tsx server.ts` + Vite middleware on port `3000`). |
| `npm run lint` | Run TypeScript type-checking (`tsc --noEmit`). |
| `npm test` | Run the Vitest test suite (`vitest run`). |
| `npm run build` | Build the Vite client bundle into `dist/` and compile `server.ts` into `dist-server/server.js`. |
| `npm start` | Start the compiled production server (`NODE_ENV=production node dist-server/server.js`). |
| `npm run preview` | Preview the Vite client bundle locally (`vite preview`). |
| `npm run clean` | Remove build outputs (`dist/`, `dist-server/`, `server.js`). |
| `npx eslint firestore.rules` | Lint Firestore security rules with `@firebase/eslint-plugin-security-rules`. |

## Production Build & Deployment

1. **Verify code quality and tests:**

   ```bash
   npm run lint
   npm test
   npx eslint firestore.rules
   ```

2. **Build client and server bundles:**

   ```bash
   npm run build
   ```

   This produces:
   - `dist/` — optimized Vite frontend assets
   - `dist-server/server.js` — bundled ESM Node.js server

3. **Start in production:**

   Ensure all required environment variables (`OWNER_GATE_SECRET`, `SESSION_SECRET`, `SERVICE_ACCOUNT_ENCRYPTION_KEY`, `OWNER_EMAIL`, and Firebase config) are configured in your hosting environment, then run:

   ```bash
   npm start
   ```

4. **Deploy Firestore Rules & Indexes:**

   Deploy `firestore.rules` and `firestore.indexes.json` to your target Firebase project using the Firebase CLI (or your Firebase deployment workflow) whenever rules or indexes change.

## Documentation

- [Security Policy](SECURITY.md) — Supported version and vulnerability reporting process.
- `docs/` — Internal architecture notes, performance audits, catalog reports, and implementation summaries.
