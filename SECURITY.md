# Security Policy

## Supported Versions

Security updates and patches are provided for the current Care Mart `1.0.x` release line matching `package.json`.

| Version | Supported          |
| ------- | ------------------ |
| 1.0.x   | :white_check_mark: |
| < 1.0   | :x:                |

## Security Architecture Highlights

Care Mart is designed with strict separation between server-side secrets, tenant data, and browser clients:

- **Server-Side Token & Session Verification:** Firebase ID tokens are verified server-side against Google's RS256 JWKS before issuing `HttpOnly`, HMAC-SHA256 signed `caremart_session` cookies (`SESSION_SECRET`).
- **Fail-Closed Secret Validation:** Server startup aborts unless `OWNER_GATE_SECRET`, `SESSION_SECRET`, and `SERVICE_ACCOUNT_ENCRYPTION_KEY` are configured with at least 32 random characters.
- **Encrypted Credential Vaults:** Optional server-side service account and webhook vaults are encrypted at rest using HKDF-SHA256 key derivation and AES-256-GCM authenticated encryption with atomic file writes and safe key rotation support (`LEGACY_ENCRYPTION_KEYS`).
- **Role-Based Access & Tenant Isolation:** Primary Owner, delegated Admin, and Sales Staff roles are enforced across both Express API middleware and `firestore.rules` (`shopId`-scoped paths, active `adminAuthMap`/`staffAuthMap` lookups, and real-time revocation).
- **Secret Hygiene:** `OWNER_EMAIL`, `DISCORD_WEBHOOK_URL`, `GOOGLE_SERVICE_ACCOUNT_JSON`, `GEMINI_API_KEY`, and cryptographic secrets are restricted to the Node.js backend and are never exposed in frontend `VITE_*` environment variables or `/api/health` responses.

## Reporting a Vulnerability

If you discover a security vulnerability in Care Mart, please report it responsibly **and do not disclose it in a public issue, pull request, or commit**.

### How to Report

- Use the hosting platform's private **Security Advisories** feature (preferred) or contact the repository maintainer directly through a private channel.
- Never include live `.env` values, `firebase-applet-config.json` secrets, service account keys, session cookies, or customer PII in any report or reproduction payload.

### What to Include

- A clear description of the vulnerability and affected component or route
- Steps to reproduce or a minimal proof of concept
- Potential security impact (such as privilege escalation, tenant data exposure, or secret leakage)

### Response Expectations

- **Initial acknowledgment:** Within 3 business days of receiving a private report.
- **Triage & status updates:** Ongoing updates as the issue is reproduced, scoped, and prioritized.
- **Remediation & disclosure:** Confirmed vulnerabilities are patched on the supported `1.0.x` branch before coordinated public disclosure.
