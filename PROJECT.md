# Project: SecretSender — Zero-Knowledge Post-Quantum Secret Handover (`secrets.bitbop.dev`)

## Production Architecture
- **Production URL:** `https://secrets.bitbop.dev`
- **Cloudflare Edge Worker (`secretsender-edge`):**
  - Entrypoint: `worker/index.mjs` configured via `wrangler.jsonc` (`assets.directory = "./public"`, `assets.run_worker_first = true`, custom domain `secrets.bitbop.dev`).
  - Zero-hop Cloudflare Service Binding `BITBOP_API` -> `bitbop-api` (`https://api.bitbop.dev`), eliminating public-internet round-trips between `SecretSender` and `BitBopCoordinator`.
  - Static assets built deterministically by `scripts/build_cloudflare.mjs`:
    - `public/index.html` generated from `scripts/client_template.mjs` adhering to the `www.bitbop.dev` dark design system.
    - `mlkem.browser.js` and `public/mlkem.browser.js` bundled from `scripts/browser_bundle_entry.mjs` via `esbuild` (`MlKem768`, `@noble/post-quantum` `ml_dsa44`, and offline ISO/IEC 18004 `createQrMatrix`).
    - Static SVG brand assets served from `public/favicon.svg` and `public/badges/*.svg`.
- **Security & Zero-Knowledge Protocol (Client Envelope v2):**
  - Browser wraps UTF-8 secrets (`1..512` bytes) in Client Envelope v2 (`HKDF-SHA256` + `AES-256-GCM` with authenticated additional data) using a random 256-bit `linkKey` encoded as a 43-char Base64URL `#<link_key>` URL fragment that is never transmitted over HTTP.
  - Mandatory `4..64` character out-of-band Unlock Key / PIN enforced in both client and Worker (`escrow_profile: "secretsender-v2"`, `reveal_policy: "once"`).
  - Dual post-quantum `ML-DSA-44` signature verification (`mldsa44-release-2026-01`) in both `worker/index.mjs` and the browser (`evidence_receipt` + `delivery_signature`) alongside `SHA-256` `envelope_commitment_sha256` binding.
  - Immediate recipient address-bar fragment scrubbing (`history.replaceState`) into a 5-minute tab-scoped `sessionStorage` claim session with same-claimant retry idempotency (`claim_id` + `kyber_public_key`).
  - White-box UAT flight recorder seam (`window.__uatRecorder`, `window.__uatState()`, `window.__uatBusy()`) gated to loopback or `?uat=1` with strict secret, PIN, API key, and `#link_key` redaction.
- **Sender Access & Billing Model (Zero Shared Demo Keys):**
  - `POST /api/share` strictly requires `Authorization: Bearer <key>` on every request (`HTTP 401` when missing); zero shared sandbox keys or server-side demo key fallbacks exist.
  - **Free Trial (`bb_free_...`):** Self-service key minted via `Start Free Trial (10/day)` (`POST /api/keys/free`, `ML-KEM-768` + `AES-256-GCM` E2EE) providing `10` handovers/UTC day (`50` credits/handover out of `500` credits/UTC day).
  - **Builder (`bb_live_...`):** Paid subscription (`$5.00 USD/mo`) providing `500` handovers/UTC month (`100` credits/handover out of `50,000` credits/UTC month).

## Code Layout
- `c:\code\projects\SecretSender\worker\index.mjs`: Cloudflare Worker entrypoint (`secretsender-edge`), security headers, path-traversal defenses, Client Envelope v2 validation, `ML-DSA-44` verification, `/api/*` routes, and synthetic `/api/reflect` diagnostics.
- `c:\code\projects\SecretSender\wrangler.jsonc`: Cloudflare Worker configuration (`secretsender-edge`, `secrets.bitbop.dev` custom domain, `ASSETS` binding, `BITBOP_API` -> `bitbop-api` Service Binding).
- `c:\code\projects\SecretSender\scripts\client_template.mjs`: Single-source HTML/CSS/JS client template (`buildHtml()`).
- `c:\code\projects\SecretSender\scripts\browser_bundle_entry.mjs`: Browser crypto & QR bundle entrypoint (`MlKem768`, `ml_dsa44`, `createQrMatrix`).
- `c:\code\projects\SecretSender\scripts\build_cloudflare.mjs`: Build script producing `mlkem.browser.js`, `public/mlkem.browser.js`, and `public/index.html`.
- `c:\code\projects\SecretSender\public\`: Built static assets (`index.html`, `mlkem.browser.js`, `favicon.svg`, `badges/*.svg`).
- `c:\code\projects\SecretSender\tests\`: Zero-mock 7-suite E2E, adversarial, challenger, and cross-repo test harness (`tests/e2e/runner.mjs`, `tests/e2e/harness.mjs`, `tests/e2e/tier1..4_*.test.mjs`, `tests/adversarial_challenge_m1.test.mjs`, `tests/cross_repo_live_bitbop.test.mjs`, `tests/verify_m1_challenger2.mjs`).
- `c:\code\projects\SecretSender\scripts\run_s21_deterministic_uat.mjs`: Deterministic Playwright S21 (`412x915` / ADB) UAT suite.
- `c:\code\projects\SecretSender\scripts\run_model_uat.mjs`: Model-driven exploratory UAT persona runner.
- `c:\code\projects\SecretSender\scripts\run_external_s21_reflector_uat.mjs`: Split-horizon external Cloudflare Edge Reflector <-> physical Galaxy S21 Ultra UAT runner.

## Build, Verification & Deployment Commands
- `npm run build` (or `npm run build:cf`): Bundles `mlkem.browser.js` + `public/mlkem.browser.js` and generates `public/index.html`.
- `npm test`: Executes the full 7-suite zero-mock E2E, browser QR pixel-decode, adversarial, and cross-repo `BitBopCoordinator` verification runner (`node tests/e2e/runner.mjs`).
- `npm start`: Builds static assets and starts local Worker preview (`npx wrangler dev --port 5179`).
- `npm run deploy`: Builds static assets and deploys `secretsender-edge` to `https://secrets.bitbop.dev` (`npx wrangler deploy`).
- `npm run uat:deterministic` / `npm run uat:model` / `npm run uat:external`: Runs S21 deterministic, model-driven, and split-horizon UAT suites.

## Interface Contracts
### `worker/index.mjs` (`secretsender-edge`) ↔ Browser Client
- Static & Health Routes:
  - `GET /`: returns `public/index.html` (`text/html; charset=utf-8`, `Cache-Control: no-store`, strict CSP & HSTS).
  - `GET /favicon.svg` & `GET /badges/:filename`: returns SVG brand assets (`image/svg+xml; charset=utf-8`).
  - `GET /mlkem.browser.js`: returns self-contained PQC + QR bundle (`application/javascript; charset=utf-8`).
  - `GET /health`: returns `{ status: 'ok', service: 'SecretSender', profile: 'secretsender-v2' }`.
- API Routes (forwarded via `BITBOP_API` Service Binding to `bitbop-api`):
  - `POST /api/keys/free`: mints an `ML-KEM-768` + `AES-256-GCM` E2EE `bb_free_...` key (`10` handovers/UTC day at `50` credits/handover out of `500`).
  - `GET /api/key-status`: verifies `Authorization: Bearer <bb_free_...|bb_live_...>` tier and remaining handover/credit quota against `/api/keys/status`.
  - `POST /api/share`: requires `Authorization: Bearer <key>`, validates `client_envelope` (`v: 2`, rejecting any plaintext fields with `400`) and mandatory `unlockKey` (`4..64` chars), commits `secretsender-v2` escrow via `/escrow/commit`, verifies `ML-DSA-44` signature locally and via `/verify`, and returns `{ escrow_id, share_id, base_claim_url, evidence_receipt, commit_verified, ... }`.
  - `GET /api/escrow/status`: non-consuming status precheck (`available`, `time_locked`, `claimed`, `expired`) for `secretsender-v2`.
  - `POST /api/escrow/reveal`: forwards `{ escrow_id, claim_id, unlock_key, kyber_public_key, signature_scheme: 'ml-dsa-44' }` to `/escrow/reveal` (`403` wrong PIN non-burn, `429` PIN backoff, `425` embargo, `409` burned, `200` `delivery_version: 2` E2EE delivery).
  - `POST /api/escrow/verify`: verifies `ML-DSA-44` commit/reveal receipts both locally in `worker/index.mjs` and via upstream `/verify`.
  - `POST /api/reflect`: fixed-constant zero-knowledge synthetic diagnostics (`ping`, `seal`, `claim`), rejecting any caller-supplied secrets or `#` fragments with `400`.

### Browser Client ↔ White-Box Flight Recorder
- `window.__uatRecorder`: captures redacted action, network, hold, state, and error telemetry on loopback or `?uat=1`.
- `window.__uatState()`: returns `{ view: 'admin'|'claim', escrowId, hasLinkKey, timelockActive, remainingSeconds, revealed, burned, error, secretPlaintext: '[REDACTED]'|null }`.
- `window.__uatBusy()`: returns boolean indicating in-flight fetches, holds, sealing, or decryption.
