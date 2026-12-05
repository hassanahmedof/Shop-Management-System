# Care Mart — Production Build & Deployment Readiness Report

**Date:** 2026-12-05  
**Scope:** Read-only inspection of build configuration, server runtime, hosting setup, and safe publishing steps for Group 1 code. No files, Firebase configs, rules, indexes, secrets, or production data were modified or deployed.  
**Prerequisite Status:** The 11 Group 1 Firestore composite indexes on project `gen-lang-client-0942179409` / database `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` are confirmed manually created and **`Enabled`** in Firebase Console.

---

## 1. Is the production build configuration complete?

**YES** — for Node.js + Express full-stack deployment (such as Google Cloud Run / AI Studio deployment):
- **`package.json`:**
  - `build` compiles both the React/Vite frontend (`dist/`) and the Node/Express backend (`dist-server/server.js`).
  - `start` runs the compiled ESM server (`NODE_ENV=production node dist-server/server.js`).
  - Build-only tools (`vite`, `@vitejs/plugin-react`, `@tailwindcss/vite`, `esbuild`, `tsx`, `typescript`, `eslint`, `@firebase/eslint-plugin-security-rules`) are cleanly separated into `devDependencies`, while all runtime packages (`express`, `firebase`, `dotenv`, `@google/genai`, `react`, etc.) remain in `dependencies`.
- **`vite.config.ts`:** Configured for React + Tailwind v4 output to `dist/` and copies `src/assets` into `dist/src/assets` if present.
- **`server.ts` (lines 2572–2596):** When `NODE_ENV === 'production'`, serves static assets from `dist/`, falls back non-`/api/*` routes to `dist/index.html`, validates Firebase config + required secrets on startup, and listens on `0.0.0.0:${PORT || 3000}`.
- **Note on external IaC / static hosts:** There is no `Dockerfile`, `.github/workflows/`, `apphosting.yaml`, `firebase.json` (Hosting), `vercel.json`, or `render.yaml` in the repo, and Care Mart cannot run on static-only hosting because `/api/*` routes require `dist-server/server.js`.

---

## 2. What exact build command is required?

- **Production build command:**
  ```bash
  npm run build
  ```
  *(Executes: `vite build && esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist-server/server.js`)*
- **Recommended pre-build checks (do not touch production DB):**
  ```bash
  npm run lint && npm test && npx eslint firestore.rules
  ```
- **Production start command:**
  ```bash
  npm start
  ```
  *(Executes: `NODE_ENV=production node dist-server/server.js`)*

---

## 3. Where is the production app currently hosted, if identifiable?

- **Identified Environment (AI Studio on Google Cloud Run, `asia-southeast1`):**
  - **AI Studio Preview / Dev URL (`ais-dev-...asia-southeast1.run.app`):** Currently running `npm run dev` (`tsx server.ts`, `NODE_ENV=development`), serving the latest source code inside the preview (`LOCAL_HEALTH=200`, `DEV_URL_HEALTH=302` behind AI Studio auth proxy).
  - **AI Studio Shared URL (`ais-pre-...asia-southeast1.run.app`):** Returned HTTP `404 Page not found` on `/api/health`, indicating no active published revision is currently reachable at that Shared URL.
- **External Production Host:** **NOT IDENTIFIABLE from this repository.** No deployment manifest (`Dockerfile`, Cloud Build, GitHub Actions, Firebase Hosting, Vercel, etc.) exists in the workspace. If Care Mart is also deployed separately outside AI Studio, that host must be checked directly in its hosting dashboard.
- **Current Local Build Artifacts:** `dist/` and `dist-server/` do **not** currently exist on disk in this workspace.

---

## 4. What exact publishing steps are required?

Pushing code to GitHub updates source control **only**—it does **not** automatically rebuild or publish Care Mart.

1. **Verify Prerequisite (Done):** Confirm all 11 Group 1 composite indexes show green **`Enabled`** in Firebase Console on project `gen-lang-client-0942179409` / database `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`.
2. **Push Verified Code to GitHub:** Commit and push your latest repository state (Group 1 changes, `StaffPortalView` fix, and docs).
3. **Confirm Target Environment Secrets & Firebase Config:** Before building/starting on the target host, ensure `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID` (`ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`), `VITE_FIREBASE_*`, `OWNER_EMAIL`, `OWNER_GATE_SECRET`, `SESSION_SECRET`, and `SERVICE_ACCOUNT_ENCRYPTION_KEY` (plus optional `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SPREADSHEET_ID`, `DISCORD_WEBHOOK_URL`, `GEMINI_API_KEY`) are set in that host's environment/Secrets panel.
4. **Build & Publish:**
   - **If publishing via AI Studio (Share / Deploy App to Cloud Run):** Use AI Studio's **Publish / Deploy** action from the workspace and attach/verify the Secrets on the deployed Cloud Run service.
   - **If deploying from GitHub to Cloud Run or a Node.js host:** Pull the latest commit, install dependencies (`npm ci`), run `npm run build` (with `VITE_FIREBASE_*` present during build), and start with `npm start`.
5. **Read-Only Post-Publish Smoke Check:** Open the live app as Owner and visit **Activity Logs**, **Inventory**, **Stock Adjustments**, **Website Orders** (`Delivered` tab), **Settings → Backups**, and **Staff Portal Dashboard** to confirm fast loading and zero `"The query requires an index"` browser console errors.

---

## 5. What risks or missing configuration must be resolved first?

1. **GitHub Does Not Contain `firebase-applet-config.json` (`.gitignore`d):**
   - `firebase-applet-config.json` is excluded from GitHub (`.gitignore` line 13). If you build from a fresh GitHub clone without `VITE_FIREBASE_*` and `FIREBASE_*` environment variables set **at build time**, Vite bakes missing config into `dist/` and `src/lib/firebase.ts` / `server.ts` fall back to Firestore `(default)` instead of `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`.
2. **Mandatory Startup Secrets (`server.ts` Fails Hard if Unset):**
   - `OWNER_GATE_SECRET`, `SESSION_SECRET`, and `SERVICE_ACCOUNT_ENCRYPTION_KEY` (`>= 32` chars each) are enforced at boot by `validateRequiredSecrets()`, and `OWNER_EMAIL` is required for Owner sign-in verification. Any newly created Cloud Run / production service must have these Secrets configured or startup will exit with code `1`.
3. **No Auto-Deploy Pipeline & No Retained `dist/` Build on Disk:**
   - Because `dist/` and `dist-server/` are not present on disk and no CI/CD workflow exists in the repo, publishing requires explicitly running `npm run build` + `npm start` (or AI Studio's Deploy/Publish flow).
4. **Static-Only Hosting Will Break Backend Features:**
   - Hosting `dist/` alone without `dist-server/server.js` breaks `/api/auth/*` verification, session cookies, server-side Google Sheets sync, Discord notifications, and AI upsell routes.
5. **Container Ephemeral Cache Behavior on Cloud Run:**
   - Local server disk caches (`.caremart-secrets/`, upsell co-occurrence/feedback files) reset on Cloud Run container replacements; keeping `GOOGLE_SERVICE_ACCOUNT_JSON` and `GOOGLE_SPREADSHEET_ID` in server Secrets prevents Google Sheets credential loss across redeploys.
