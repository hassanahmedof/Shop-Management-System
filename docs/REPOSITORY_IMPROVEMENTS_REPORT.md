# Care Mart Repository Improvements Report

## 1. Summary of Changes

All repository maintenance and hardening improvements were implemented without modifying business logic, FIFO inventory costing, packaging calculations, sales/purchase/cancellation flows, financial reports, Google Sheets sync, Discord notifications, Firestore security rules, or database schemas/indexes.

### Modified Files
- **`package.json`**
  - Updated `"name"` from `"react-example"` to `"care-mart"` and `"version"` from `"0.0.0"` to `"1.0.0"`.
  - Updated `"build"` to compile both the Vite SPA (`dist/`) and the Express server (`server.ts` -> `dist-server/server.js` via `esbuild` ESM Node bundling with `--packages=external`).
  - Updated `"start"` to execute `NODE_ENV=production node dist-server/server.js` instead of running `tsx server.ts` directly.
  - Updated `"clean"` to remove `dist`, `dist-server`, and any stray `server.js`.
  - Moved `@firebase/eslint-plugin-security-rules`, `@tailwindcss/vite`, `@vitejs/plugin-react`, `eslint`, and `vite` from `"dependencies"` to `"devDependencies"` while retaining all runtime dependencies (`@google/genai`, `dotenv`, `express`, `firebase`, `jspdf`, `jspdf-autotable`, `lucide-react`, `motion`, `react`, `react-dom`, `react-is`, `recharts`, `xlsx`).
- **`tsconfig.json`**
  - Added `"dist-server"` to `"exclude"` so TypeScript type-checking ignores compiled server output.
- **`.gitignore`**
  - Added `dist-server/` and `server.js` to prevent accidental commits of compiled server artifacts.
- **`src/contexts/AuthContext.tsx`**
  - Wrapped `rejectUnauthorizedSession` in `useCallback(..., [])` so its identity remains stable across re-renders.
  - Derived `adminMapUid = user?.uid || null` and narrowed the `adminAuthMap/{uid}` `onSnapshot` `useEffect` dependency array to `[adminMapUid, sessionRole, shopId, rejectUnauthorizedSession]`.
  - Preserved immediate revocation when `adminAuthMap/{uid}` is deleted or `isActive !== true`, as well as primary-owner skip (`user.uid === shopId`) and `verifyOnlineSession` / `staffAuthMap` listeners.
- **`SECURITY.md`**
  - Replaced the generic version-table template with Care Mart's `1.0.x` security policy, overview of existing cryptographic/auth/Firestore controls, and private responsible vulnerability reporting guidance (without fabricating contact emails or URLs).
- **`docs/SALES_PERFORMANCE_AUDIT.md`**
  - Updated its internal file reference from `SALES_PERFORMANCE_AUDIT.md` to `docs/SALES_PERFORMANCE_AUDIT.md` after relocating markdown audit reports into `docs/`.

### Created Files
- **`README.md`**
  - Documented Care Mart architecture, prerequisites, local setup, required and optional environment variables (`OWNER_EMAIL`, `OWNER_GATE_SECRET`, `SESSION_SECRET`, `SERVICE_ACCOUNT_ENCRYPTION_KEY`, `LEGACY_ENCRYPTION_KEYS`, `FIREBASE_PROJECT_ID`, `FIREBASE_DATABASE_ID`, `VITE_FIREBASE_*`, `GEMINI_API_KEY`, `DISCORD_WEBHOOK_URL`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GOOGLE_SPREADSHEET_ID`, `APP_URL`, `PORT` with zero actual secrets), npm scripts, and production deployment instructions.
- **`src/contexts/AuthContext.test.tsx`**
  - Added 2 unit tests verifying `adminAuthMap/{uid}` subscribes once without resubscribing across unrelated `AuthProvider` re-renders, immediately revokes access on deactivation or document deletion, and skips the `adminAuthMap` listener for the Primary Owner.
- **`docs/REPOSITORY_IMPROVEMENTS_REPORT.md`**
  - This summary report.

### Moved Files (Root `/` -> `docs/`)
1. `docs/BUTTON_DUPLICATE_CLICK_AUDIT.md`
2. `docs/CATALOG_CLEANUP_AND_NOFEA_SUMMARY.md`
3. `docs/CATALOG_EXPANSION_REPORT.md`
4. `docs/CATALOG_TEMPLATE_FILTER_FIX.md`
5. `docs/FIREBASE_OPTIMIZATION_REPORT.md`
6. `docs/FIREBASE_USAGE_COST_AUDIT.md`
7. `docs/FIRESTORE_RULES_LIST_VALIDATION_REPORT.md`
8. `docs/LOW_INVENTORY_NOTIFICATION_AUDIT.md`
9. `docs/SALES_PERFORMANCE_AUDIT.md`
10. `docs/security_spec.md`
11. `docs/walkthrough.md`

Only `README.md` and `SECURITY.md` remain at the repository root as Markdown files.

---

## 2. Verification Commands & Results

| Check | Command | Outcome | Notes |
| --- | --- | --- | --- |
| TypeScript Type-Check | `npm run lint` (`tsc --noEmit`) | **Passed (exit 0)** | 0 errors after fixing a TypeScript mock signature issue in `src/contexts/AuthContext.test.tsx`. |
| Full Test Suite | `npm test` (`vitest run`) | **Passed (exit 0)** | **35 test files passed, 169 tests passed** (includes `src/contexts/AuthContext.test.tsx` + all existing FIFO, purchase, sale, cancellation, reporting, Sheets, Discord, security, and Firestore rules regressions). |
| Production Build | `npm run build` | **Passed (exit 0)** | Vite built 2,548 modules into `dist/` in 2.48s; esbuild bundled `server.ts` into `dist-server/server.js` (177.7kb) in 35ms. |
| Firestore Rules Lint | `npx eslint firestore.rules` | **Passed (exit 0)** | 0 lint errors or warnings. |
| Server Runtime Dependency Audit | Inline Node script inspecting `dist-server/server.js` imports vs `package.json` `dependencies` | **Passed (exit 0)** | Verified external non-`node:` imports (`dotenv/config`, `express`, `@google/genai`) are all listed in `"dependencies"`, with zero missing packages and zero production imports from `devDependencies`. |
| Production Startup Verification | `PORT=3100 NODE_ENV=production node dist-server/server.js` (via `npm start`) | **Passed (exit 0)** | Server booted cleanly (`CareMart server listening on http://0.0.0.0:3100`), `GET /api/health` returned `200` JSON, `GET /` returned `200` `dist/index.html`, `GET /assets/index-CF94CoTC.js` returned `200` JavaScript, and `GET /api/nonexistent` returned `404` JSON. |
| Lockfile Security Audit | `bun audit` | **Reported 4 upstream advisories (exit 1)** | Reported pre-existing advisories in `xlsx@0.18.5` (2 high: Prototype Pollution & ReDoS; 0.18.5 is the latest version published on npm) and `@grpc/grpc-js@1.9.16` (1 high, 1 low transitive via `firebase`). No modified or newly introduced vulnerable dependencies. |

---

## 3. Remaining Concerns & Notes

- **Upstream dependency advisories (`xlsx`, `firebase`):** `bun audit` flags pre-existing advisories on `xlsx@0.18.5` and `@grpc/grpc-js@1.9.16` (nested under `firebase`). Upgrading or replacing `xlsx` requires explicit product validation of Excel import/export behavior and was kept untouched to protect business logic.
- **Production environment configuration:** Running `npm start` in production requires `OWNER_GATE_SECRET`, `SESSION_SECRET`, `SERVICE_ACCOUNT_ENCRYPTION_KEY` (>= 32 chars each), plus Firebase project configuration (`firebase-applet-config.json` or `FIREBASE_PROJECT_ID` / `VITE_FIREBASE_*`).
- **Firestore rules/indexes deployment:** `firestore.rules` and `firestore.indexes.json` were untouched; ensure they remain deployed to the target Firebase project when releasing.

---

## 4. Root Audit Cleanup & Archive Preservation

### Verification Scope
- **Repository Root (`/`):** Verified only `README.md` and `SECURITY.md` remain as root-level Markdown files.
- **Archived Copies (`docs/audits/`):** Verified all 10 archived audit/report files remain intact and unmodified in `docs/audits/`:
  1. `docs/audits/BUTTON_DUPLICATE_CLICK_AUDIT.md`
  2. `docs/audits/CATALOG_CLEANUP_AND_NOFEA_SUMMARY.md`
  3. `docs/audits/CATALOG_EXPANSION_REPORT.md`
  4. `docs/audits/CATALOG_TEMPLATE_FILTER_FIX.md`
  5. `docs/audits/FIREBASE_USAGE_COST_AUDIT.md`
  6. `docs/audits/FIRESTORE_RULES_LIST_VALIDATION_REPORT.md`
  7. `docs/audits/LOW_INVENTORY_NOTIFICATION_AUDIT.md`
  8. `docs/audits/SALES_PERFORMANCE_AUDIT.md`
  9. `docs/audits/security_spec.md`
  10. `docs/audits/walkthrough.md`

### Redundant Root Files Accounted For
- **Eight duplicate root-level files scoped for removal (verified absent from `/` in the workspace, with archived copies preserved under `docs/audits/`):**
  1. `CATALOG_EXPANSION_REPORT.md`
  2. `CATALOG_TEMPLATE_FILTER_FIX.md`
  3. `FIREBASE_USAGE_COST_AUDIT.md`
  4. `FIRESTORE_RULES_LIST_VALIDATION_REPORT.md`
  5. `LOW_INVENTORY_NOTIFICATION_AUDIT.md`
  6. `SALES_PERFORMANCE_AUDIT.md`
  7. `security_spec.md`
  8. `walkthrough.md`
- **Two root-level files manually deleted on GitHub (not restored at `/`, with archived copies preserved under `docs/audits/`):**
  1. `BUTTON_DUPLICATE_CLICK_AUDIT.md`
  2. `CATALOG_CLEANUP_AND_NOFEA_SUMMARY.md`

> **Note:** No application source files, business logic, dependencies, Firebase configuration, Firestore rules/indexes, or data were modified. Local workspace has no `.git` metadata (`git status` exited with `128`).

