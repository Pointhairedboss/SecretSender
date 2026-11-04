# SecretSender — Zero-Knowledge Post-Quantum One-Time Secret Handover

**Production URL:** `https://secrets.bitbop.dev` (`secretsender-edge` Cloudflare Worker)  
**Upstream Hardware Entropy & Escrow Engine:** `https://api.bitbop.dev` (`bitbop-api` Cloudflare Worker Service Binding)

SecretSender is a single-runtime **Cloudflare Edge Worker + Static Assets** application (`worker/index.mjs` + `wrangler.jsonc`, built via `scripts/build_cloudflare.mjs`) for one-time password and credential sharing with future reveal embargoes, cross-platform SMS handoff, local ISO/IEC 18004 QR scanning, and browser-side post-quantum cryptography powered by BitBop Hardware Quantum Escrow.

---

## 1. Architecture & Sender Access Model (Single-Runtime Cloudflare Edge)

- **Edge Worker Entrypoint (`worker/index.mjs`, Worker `secretsender-edge`):** Configured in `wrangler.jsonc` (`routes`: `secrets.bitbop.dev`) with `assets.directory = "./public"` and `assets.run_worker_first = true` so strict security headers (`Content-Security-Policy`, `Strict-Transport-Security`, `Referrer-Policy: no-referrer`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`), path-traversal defenses, and `/api/*` routes execute at the Cloudflare edge before static asset serving.
- **Zero-Hop Upstream Binding (`BITBOP_API` -> `bitbop-api`):** Communicates directly with the `bitbop-api` Worker via Cloudflare Service Binding (`wrangler.jsonc`), eliminating public-internet round-trips between `SecretSender` and `BitBopCoordinator`.
- **Self-Contained Browser Bundle (`mlkem.browser.js` -> `public/mlkem.browser.js`):** Built deterministically by `scripts/build_cloudflare.mjs` from `scripts/browser_bundle_entry.mjs` (plus `public/index.html` from `scripts/client_template.mjs`) using `esbuild`, bundling:
  - `mlkem` (`MlKem768` NIST FIPS 203 ML-KEM-768 key encapsulation)
  - `@noble/post-quantum/ml-dsa.js` (`ml_dsa44` NIST FIPS 204 ML-DSA-44 signature verification pinned to `mldsa44-release-2026-01`)
  - `qrcode/lib/core/qrcode.js` (`createQrMatrix` ISO/IEC 18004 scannable QR matrix encoder with zero external network calls)
- **Zero Shared Demo Keys & Explicit Sender Billing Tiers:** `POST /api/share` strictly requires `Authorization: Bearer <key>` on every request with zero shared or fallback server demo keys:
  - **Free Trial (`bb_free_...`):** Self-service E2EE key minted on click of `Start Free Trial (10/day)` via `POST /api/keys/free` (`ML-KEM-768` + `AES-256-GCM`); `10` handovers/UTC day (`50` credits/handover out of `500` credits/UTC day).
  - **Builder (`bb_live_...`):** Paid tier (`$5.00 USD/mo` via `https://www.bitbop.dev/pricing`); `500` handovers/UTC month (`100` credits/handover out of `50,000` credits/UTC month).
- **Single Source of Truth:** Retired standalone Node servers and external Cloud Run reflector containers are permanently removed in favor of `worker/index.mjs`.

---

## 2. Client Envelope v2 Zero-Knowledge Protocol

Neither `SecretSender` nor `bitbop-api` ever receives the user's plaintext secret or URL fragment key:

1. **Browser Envelope Encryption (Sender):**
   - Validates UTF-8 secret size (`1..512` bytes) and mandatory out-of-band Unlock Key / PIN (`4..64` characters).
   - Generates a random 256-bit `linkKey` (encoded as a 43-char Base64URL `#<linkKeyB64u>` URL fragment that never leaves the browser over HTTP), 128-bit `salt`, 96-bit `nonce`, and UUIDv4 `share_id`.
   - Derives an `AES-256-GCM` key via `HKDF-SHA256` (`info = "secretsender:envelope:v2:aes256gcm"`) and seals the UTF-8 secret with authenticated additional data (`AAD = "secretsender:envelope:v2:<share_id>:<salt_b64u>:<nonce_b64u>"`).
   - Submits only the opaque `client_envelope` (`v: 2`), `unlockKey` (PIN), optional embargo (`0..518400s` / max 6 days), and retention TTL (`60..604800s` / max 7 days, invariant `ttl >= delay + 3600s`) to `POST /api/share` with `Authorization: Bearer <bb_free_...|bb_live_...>`. Plaintext fields (`password`, `secret`, `plaintext`) are rejected with `HTTP 400`.
2. **Hardware Quantum Escrow Commit (`escrow_profile: "secretsender-v2"`):**
   - `worker/index.mjs` commits the canonicalized `client_envelope` to BitBop `/escrow/commit` using `idempotency_key = share_id`, `store_sealed_envelope: true`, and `reveal_policy: "once"`.
   - Verifies the returned `ML-DSA-44` `evidence_receipt` (`receipt_version: 2`) both locally in the Worker isolate (`verifyReceiptSignatureInWorker`) and via upstream `/verify`, then verifies again locally in the sender's browser before displaying the share card.
3. **Local Scannable QR Code & Cross-Platform Out-of-Band Handoff:**
   - Renders an offline, camera-scannable ISO/IEC 18004 SVG QR code (`errorCorrectionLevel: 'M'`, mandatory 4-module white quiet zone, `shape-rendering="crispEdges"`, `188×188 px`) encoding the full claim URL (`https://<origin>/?escrow_id=<uuid>#<43-char-linkKeyB64u>`).
   - Generates a cross-platform `sms:` URI (`sms:?&body=...` on iOS, `sms:?body=...` on Android/other) containing the claim link and `Share PIN separately` so the link and PIN are never bundled in a single message.
4. **Recipient Fragment Scrubbing, Status Probe & Dual-Layer Browser Decryption:**
   - On load of `/?escrow_id=<uuid>#<linkKeyB64u>`, the recipient browser extracts `#<linkKeyB64u>` into a 5-minute `sessionStorage` claim session alongside an ephemeral `ML-KEM-768` keypair + `claim_id`, and immediately scrubs the URL bar via `history.replaceState(null, '', '/?escrow_id=<uuid>')`.
   - Probes `GET /api/escrow/status` (non-consuming): handles `available`, `time_locked` (rendering a live `HH:MM:SS` countdown in the final 24h and auto-decrypting at `00:00:00` if the PIN is pre-entered), `claimed` / `revealed_and_burned` (`409`), `expired` (`410`), and `404`.
   - On reveal (`POST /api/escrow/reveal`), wrong PIN attempts return `HTTP 403` without burning the secret, escalating to `HTTP 429` exponential PIN backoff on repeated failures per IP.
   - A valid PIN returns a `delivery_version: 2` response (`cipher` + `sealed_envelope` + `evidence_receipt` + `delivery_signature`). Same-claimant retries (`claim_id` + `kyber_public_key` hash) remain idempotent for 5 minutes against network drops, while any competing claimant receives `HTTP 409 Conflict`, and a 30-day cryptographic `evidence_receipt` tombstone is preserved after burn.
   - The browser strictly verifies `envelope_commitment_sha256` (`SHA-256("${cipher}:${kdf}:${iv_hex}:${ciphertext_b64}")`), verifies both `evidence_receipt` and `delivery_signature` (`ML-DSA-44`) locally and via `/api/escrow/verify`, decapsulates `ML-KEM-768` + `AES-256-GCM` to recover `client_envelope`, and decrypts the inner secret using `#<linkKeyB64u>`.

---

## 3. Native Edge Synthetic Self-Test Reflector (`POST /api/reflect`)

To support external zero-knowledge synthetic diagnostics without Cloud Run or external containers, `worker/index.mjs` exposes `POST /api/reflect`.

### Security & Zero-Knowledge Guardrails
- **Fixed Synthetic Constants Only:** Uses internal constants `REFLECTOR_SYNTHETIC_PLAINTEXT` (`"SYNTHETIC-REFLECTOR-PROBE-V2"`) and `REFLECTOR_SYNTHETIC_LINK_KEY_B64U`.
- **Strict Rejection (`HTTP 400`):** Any request body supplying `password`, `secret`, `plaintext`, `synthetic_secret`, `link_key`, `link_key_b64u`, or a `claim_url` containing a `#` fragment is immediately rejected with `HTTP 400`.

### Actions & Schemas

1. **Ping (`{"action": "ping"}`):**
   Returns `{ "ok": true, "action": "ping", "edge_telemetry": { "colo", "country", "httpProtocol", "tlsVersion", ... } }`.
2. **Synthetic Seal (`{"action": "seal", "pin": "948201", "ttlSeconds": 3600}`):**
   Wraps `REFLECTOR_SYNTHETIC_PLAINTEXT` in a fresh Client Envelope v2 inside the Worker isolate and commits it via `secretsender-v2` (using caller `Authorization: Bearer <key>` or `BITBOP_API_KEY`). Returns `{ "ok": true, "action": "seal", "share": { "escrow_id", "claim_url", "pin", "commit_verified": true, ... } }`.
3. **Synthetic Claim & 5-Step Audit (`{"action": "claim", "escrow_id": "<uuid>", "pin": "948201"}`):**
   Executes and verifies all five protocol invariants against live `bitbop-api`:
   - `status_precheck`: `GET /escrow/status` returns `200`, `status === "available"`, `escrow_profile === "secretsender-v2"`, `requires_unlock_key === true`.
   - `wrong_pin_probe`: `POST /escrow/reveal` with an invalid PIN returns `HTTP 403` without burning the escrow.
   - `mlkem768_aes256gcm_decrypt`: `POST /escrow/reveal` with valid PIN + ephemeral `ML-KEM-768` keypair unseals both hardware outer envelope and inner Client Envelope v2 to match `REFLECTOR_SYNTHETIC_PLAINTEXT`.
   - `mldsa44_receipt_verify`: Dual local (`ML-DSA-44`) + upstream `/verify` validation of `evidence_receipt` and `delivery_signature`.
   - `burn_on_read_409_check`: Second reveal with a distinct `claim_id` returns `HTTP 409 Conflict`.

---

## 4. Local Development, Build & Verification

### Build Static Assets & Browser Bundle
```bash
npm install
npm run build
```
(Alias: `npm run build:cf`) Bundles `scripts/browser_bundle_entry.mjs` into `mlkem.browser.js` + `public/mlkem.browser.js` and generates `public/index.html` from `scripts/client_template.mjs`.

### Local Edge Preview
```bash
npm start
```
Builds Cloudflare assets and launches `wrangler dev --port 5179`.

### Deploy to Cloudflare (`secretsender-edge` -> `https://secrets.bitbop.dev`)
```bash
npm run deploy
```
Rebuilds `public/` assets via `scripts/build_cloudflare.mjs` and deploys `worker/index.mjs` via `wrangler deploy`.

### Full E2E, Adversarial & Cross-Repo Verification (`npm test`)
```bash
npm test
```
Runs all test suites against the real `worker/index.mjs` coupled directly in-process to the real `bitbop-quantum-node` Worker + SQLite-backed `BitBopCoordinator` (`node:sqlite` `DatabaseSync`, hardware-sealed 64 KiB beacon blocks, real `Ed25519` + `ML-DSA-44` cryptographic signing, and real `pngjs` + `jsqr` QR pixel decoding in headless Chromium):
- `tests/e2e/tier1_features.test.mjs` — Atomic feature, API validation, PIN backoff (`429`), and scannable QR pixel decode tests
- `tests/e2e/tier2_boundaries.test.mjs` — Payload size, PIN length, embargo, and retention TTL boundary matrix
- `tests/e2e/tier3_combinations.test.mjs` — Pairwise timelock + wrong PIN + burn-on-read state transitions
- `tests/e2e/tier4_scenarios.test.mjs` — Multi-tab sender/recipient journeys, live `HH:MM:SS` auto-reveal, mobile S21 QR camera scan simulation, and receipt tampering rejection
- `tests/adversarial_challenge_m1.test.mjs` — Raw TCP/HTTP path-traversal, verb fuzzing, and SVG asset header integrity
- `tests/cross_repo_live_bitbop.test.mjs` — Direct Worker-to-Worker `SecretSender` <-> `BitBop` integration suite
- `tests/verify_m1_challenger2.mjs` — Cryptographic & live runtime Challenger verification

### UAT Suites
- **Deterministic Galaxy S21 (`412×915`) UAT (with real `jsqr` PNG pixel decode):**
  ```bash
  npm run uat:deterministic
  ```
- **Model-Driven Exploratory UAT (requires OpenAI-compatible LLM server at `UAT_LLM_URL` / `http://localhost:8084/v1/chat/completions`; fails fast if unreachable unless `--deterministic-fallback` is passed explicitly):**
  ```bash
  npm run uat:model
  ```
- **External Reflector + S21 Loop:**
  ```bash
  npm run uat:external
  ```
