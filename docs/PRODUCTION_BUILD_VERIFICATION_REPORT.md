# Care Mart — Safe Production Build Verification Report

**Date:** 2026-12-05  
**Scope:** Safe pre-publish verification of scripts, Firebase target configuration, startup secrets presence, lint/rules/unit tests, production build (`npm run build`), and compiled artifacts (`dist/`, `dist-server/server.js`).  
**Safety Guarantee:** No deployments, live server restarts, Firebase/rules/index changes, secret mutations, code edits, or production database writes were performed.

---

## Executive Summary

- **Production Build Status:** **PASS** (`npm run build` exited `0`, generating both `dist/` and `dist-server/server.js`).
- **Ready for Separate Google Cloud Run Publishing Step?** **YES — with two operational prerequisites/blockers to handle during publishing:**
  1. **Git / GitHub Commit Blocker (in this workspace):** This AI Studio workspace has no `.git` directory or GitHub remote (`fatal: not a git repository`), so `docs/PRODUCTION_BUILD_VERIFICATION_REPORT.md` was saved to disk and must be committed/pushed from your Git-connected environment.
  2. **Cloud Run Build/Runtime Env Parity:** Secrets are injected into the running AI Studio preview server process, **not** into `.env` or a fresh GitHub clone (and `firebase-applet-config.json` is `.gitignore`d). The target Google Cloud Run service must have all required startup secrets and Firebase variables configured at runtime (and `VITE_FIREBASE_*` at build time if building from GitHub).

---

## 1. `package.json` Scripts Verification (`PASS`)

Verified in `package.json`:

| Script | Command | Status |
| :--- | :--- | :--- |
| `build` | `vite build && esbuild server.ts --bundle --platform=node --format=esm --packages=external --outfile=dist-server/server.js` | **PASS** — Builds both frontend SPA and ESM backend server bundle |
| `start` | `NODE_ENV=production node dist-server/server.js` | **PASS** — Starts compiled production server on `0.0.0.0:${PORT || 3000}` |
| `lint` | `tsc --noEmit` | **PASS** — Full TypeScript type check |
| `test` | `vitest run` | **PASS** — Automated unit & integration test suite |

---

## 2. Firebase Configuration & Target Database Verification (`PASS`)

Checked `firebase-applet-config.json`, `src/lib/firebase.ts`, `server.ts`, and the running preview server environment (without printing any keys or secret values):

| Check | Result | Source / Verification |
| :--- | :--- | :--- |
| Firebase Project ID | **`gen-lang-client-0942179409`** (`PASS`) | Matches in `firebase-applet-config.json`, running server env (`FIREBASE_PROJECT_ID`, `VITE_FIREBASE_PROJECT_ID`), and compiled `dist/` bundle |
| Firestore Database ID | **`ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`** (`PASS`) | Matches in `firebase-applet-config.json`, running server env (`FIREBASE_DATABASE_ID`, `VITE_FIREBASE_DATABASE_ID`), and compiled `dist/` bundle |
| `VITE_FIREBASE_API_KEY` | **PRESENT** (`PASS`) | Present in `firebase-applet-config.json` and running server env (`len=39`) |
| `VITE_FIREBASE_APP_ID` | **PRESENT** (`PASS`) | Present in `firebase-applet-config.json` and running server env (`len=41`) |
| `VITE_FIREBASE_AUTH_DOMAIN` | **PRESENT** (`PASS`) | Present in `firebase-applet-config.json` and running server env (`len=42`) |
| Optional `VITE_FIREBASE_STORAGE_BUCKET` / `MESSAGING_SENDER_ID` / `MEASUREMENT_ID` | **PRESENT** (`PASS`) | Present in running server env (`len=46`, `len=12`, `len=2`) |
| Local `.env` file | **NOT PRESENT** (`INFO`) | Secrets are supplied via AI Studio runtime Secrets, not a `.env` file on disk |

---

## 3. Startup Secrets Verification (`PASS` in Running Runtime, `INFO` for External Host)

Verified against `server/vaultCrypto.ts` (`validateRequiredSecrets()`, minimum 32 chars) and `server.ts` (`getConfiguredOwnerEmail()`, `getFirebaseProjectId()`) without reading or printing any secret values:

| Variable | Requirement | Running Preview Server Env | Standalone CLI Shell |
| :--- | :--- | :--- | :--- |
| `OWNER_GATE_SECRET` | Required (`>= 32` chars) | **SET** (`len=64`) | UNSET (not injected into CLI shell) |
| `SESSION_SECRET` | Required (`>= 32` chars) | **SET** (`len=64`) | UNSET |
| `SERVICE_ACCOUNT_ENCRYPTION_KEY` | Required (`>= 32` chars) | **SET** (`len=40`) | UNSET |
| `OWNER_EMAIL` | Required for Owner login | **SET** (valid non-empty length) | UNSET |
| `GEMINI_API_KEY` | Optional/AI upsell | **SET** | UNSET |
| `APP_URL` | Host URL | **SET** | **SET** |
| `GOOGLE_SERVICE_ACCOUNT_JSON` | Optional 24/7 Sheets sync | **SET** | UNSET |
| `GOOGLE_SPREADSHEET_ID` | Optional Sheets target | **SET** | UNSET |
| `DISCORD_WEBHOOK_URL` | Optional transaction alerts | **SET** | UNSET |
| `LEGACY_ENCRYPTION_KEYS` | Optional key rotation | **SET** | UNSET |

> **Important:** Because the running AI Studio preview server environment already holds all required secrets while the standalone CLI shell does not, do **not** test-boot `npm start` inside the CLI shell unless those environment variables are passed. On Google Cloud Run, verify those Secrets/env vars are attached to the deployed service.

---

## 4. Safe Lint, Rules & Test Verification (`PASS`)

All checks ran read-only with mocked Firestore/jsdom and zero production database access:

| Check Command | Result | Details |
| :--- | :--- | :--- |
| `npm run lint` (`tsc --noEmit`) | **PASS** (`exit 0`) | Zero TypeScript errors |
| `npx eslint firestore.rules` | **PASS** (`exit 0`) | Zero Firestore security rules lint errors/warnings |
| `npm test` (`vitest run`) | **PASS** (`exit 0`) | **37 test files passed**, **182 tests passed** (`83.47s`) |

---

## 5. Production Build & Artifact Verification (`PASS`)

Executed `npm run build` after all checks passed:

- **`npm run build` Exit Code:** **`0`**
  - Vite frontend build: `2.81s` (note: standard Vite informational chunk-size warning `> 500 kB` on vendor/main bundle; non-fatal).
  - esbuild backend bundle: `36ms` (`177.7 kb`).
- **Frontend Artifacts (`dist/`):** **PASS**
  - `dist/index.html` exists (`2,097` bytes).
  - `dist/assets/` exists (`4.4 MB` total across CSS/JS chunks, including Group 1 lazy-loaded route bundles).
  - Verified compiled `dist/` assets embed project ID `gen-lang-client-0942179409` and database ID `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` (resolved from `firebase-applet-config.json`).
- **Backend Artifact (`dist-server/server.js`):** **PASS**
  - `dist-server/server.js` exists (`178K` / `177.7 kb`).
  - `node --check dist-server/server.js` passed (`exit 0`, valid ESM syntax).
- **Live Preview Process:** Confirmed `tsx server.ts --port 3000 --host 0.0.0.0` (PID `375`) remained running and untouched throughout verification.

---

## 6. Reported Blockers Before / During Next Steps

1. **Cannot Commit to GitHub From This Environment (Blocker for Auto-Commit):**
   - `git status`, `git branch -vv`, and `git remote -v` all returned `fatal: not a git repository (or any of the parent directories): .git`.
   - **Action needed:** Sync/copy `docs/PRODUCTION_BUILD_VERIFICATION_REPORT.md` to your local Git clone (or GitHub-synced workspace) and commit/push from there.
2. **External / Fresh Clone Build Requirement (`firebase-applet-config.json` is `.gitignore`d):**
   - Here in the AI Studio workspace, `vite build` embedded `gen-lang-client-0942179409` and `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe` from the local `firebase-applet-config.json` file.
   - If Cloud Run is built later from a fresh GitHub clone without `firebase-applet-config.json`, you **must** supply `VITE_FIREBASE_*` at **build time** and `FIREBASE_PROJECT_ID` / `FIREBASE_DATABASE_ID` + all required startup secrets (`OWNER_GATE_SECRET`, `SESSION_SECRET`, `SERVICE_ACCOUNT_ENCRYPTION_KEY`, `OWNER_EMAIL`) at **runtime**, otherwise Care Mart will either fail startup or fall back to `(default)`.
3. **11 Composite Indexes Verified Manually Earlier:**
   - Confirmed per user verification that all 11 Group 1 Firestore indexes are **`Enabled`** in Firebase Console for `gen-lang-client-0942179409` / `ai-studio-36596f53-ce10-4ba0-aae2-9d7f9051d6fe`.
