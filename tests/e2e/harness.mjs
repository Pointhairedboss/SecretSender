import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { MlKem768 } from 'mlkem';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { chromium } from 'playwright';
import secretSenderWorker, {
  encryptSyntheticEnvelopeV2InIsolate,
  decryptSyntheticEnvelopeV2InIsolate,
  verifySealedEnvelopeCommitment,
} from '../../worker/index.mjs';
import bitbopWorker, {
  BitBopCoordinator,
  sealBeaconEntropyBlock,
  mintA3Token,
  sha256,
} from '../../../bitbop-quantum-node/source_payload/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

/**
 * Finds an available TCP port on loopback (127.0.0.1).
 */
export function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close(() => resolve(port));
    });
  });
}

/**
 * Launches headless Chromium using the Windows system Chrome channel first, falling back cleanly.
 */
export async function launchTestBrowser(extraOpts = {}) {
  try {
    return await chromium.launch({ headless: true, channel: 'chrome', ...extraOpts });
  } catch {
    return await chromium.launch({ headless: true, ...extraOpts });
  }
}

/**
 * Creates a Playwright BrowserContext configured with the loopback-only ML-DSA-44 test public key hook.
 */
export async function createTestBrowserContext(browser, servicePubKeyB64, contextOptions = {}) {
  const context = await browser.newContext(contextOptions);
  if (servicePubKeyB64) {
    await context.addInitScript((pubB64) => {
      window.__BITBOP_LOOPBACK_TEST_PUBKEY_B64 = pubB64;
    }, servicePubKeyB64);
  }
  return context;
}

// Cache the deterministic test beacon chain (16 x 64 KiB hardware-sealed blocks + Ed25519 + ML-DSA-44 keys)
// across setupTestEnvironment() invocations in the same Node process so BitBop's isolateEntropyLease
// always references authentic, verifiable beacon blocks in KV.
let cachedFixturePromise = null;

async function getOrCreateBitBopCryptoFixture() {
  if (!cachedFixturePromise) {
    cachedFixturePromise = (async () => {
      const dsaKeys = ml_dsa44.keygen();
      const servicePubB64 = Buffer.from(dsaKeys.publicKey).toString('base64');
      const serviceSecB64 = Buffer.from(dsaKeys.secretKey).toString('base64');

      const edKeyPair = await crypto.webcrypto.subtle.generateKey(
        { name: 'Ed25519' },
        true,
        ['sign', 'verify'],
      );
      const edPubRaw = new Uint8Array(
        await crypto.webcrypto.subtle.exportKey('raw', edKeyPair.publicKey),
      );
      const beaconPubHex = Buffer.from(edPubRaw).toString('hex');

      const sealKeyHex = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
      const a3Secret = 'test-a3-hmac-secret-2026-remediation-zero-mock';
      const sessionSecret = 'test-session-wrap-secret-2026-remediation-zero-mock';

      const beaconBlocks = new Map();
      let prevHash = 'sha256:' + '0'.repeat(64);

      for (let seq = 200; seq <= 215; seq++) {
        const rawEntropy = crypto.randomBytes(65536);
        const rawEntropyHex = rawEntropy.toString('hex');
        const sealedEntropy = await sealBeaconEntropyBlock(new Uint8Array(rawEntropy), sealKeyHex);
        const blockTimestamp = new Date(Date.now() - (216 - seq) * 1000).toISOString();
        const blockHash =
          'sha256:' +
          crypto
            .createHash('sha256')
            .update(`${seq}:${blockTimestamp}:${rawEntropyHex}:${prevHash}`, 'utf8')
            .digest('hex');

        const msgBytes = new TextEncoder().encode(blockHash);
        const edSigBuf = await crypto.webcrypto.subtle.sign(
          'Ed25519',
          edKeyPair.privateKey,
          msgBytes,
        );
        const pqcSig = ml_dsa44.sign(msgBytes, dsaKeys.secretKey);

        const block = {
          version: '2.0',
          sequence: seq,
          timestamp: blockTimestamp,
          chain: { entry_hash: blockHash, prev_hash: prevHash },
          previous_hash: prevHash,
          hash: blockHash,
          entropy: {
            ...sealedEntropy,
            byte_count: 65536,
          },
          source: { id: 'usb-trng-1', type: 'hardware' },
          key_id: 'mldsa44-release-2026-01',
          signature_scheme: 'ml-dsa-44',
          signature: 'ed25519:' + Buffer.from(edSigBuf).toString('hex'),
          signature_mldsa44: 'mldsa44:' + Buffer.from(pqcSig).toString('hex'),
        };

        prevHash = blockHash;
        beaconBlocks.set(`beacon:${seq}`, JSON.stringify(block));
      }

      const poolIndexJson = JSON.stringify({
        pool_depth: 16,
        latest_sequence: 215,
        cursor_sequence: 200,
        updated_at: new Date().toISOString(),
      });

      return Object.freeze({
        servicePubB64,
        serviceSecB64,
        beaconPubHex,
        sealKeyHex,
        a3Secret,
        sessionSecret,
        beaconBlocks,
        poolIndexJson,
      });
    })();
  }
  return cachedFixturePromise;
}

/**
 * Instantiates a genuine SQLite-backed BitBopCoordinator Durable Object + BitBop Worker runtime.
 */
async function createRealBitBopRuntime() {
  const fixture = await getOrCreateBitBopCryptoFixture();
  const kvStore = new Map(fixture.beaconBlocks);
  kvStore.set('pool:cursor', '200');
  kvStore.set('pool:index', fixture.poolIndexJson);

  const BITBOP_KV = {
    async get(key, opts) {
      const val = kvStore.get(key) ?? null;
      if (val === null) return null;
      if (opts && opts.type === 'json') return JSON.parse(val);
      return val;
    },
    async put(key, val) {
      kvStore.set(key, String(val));
    },
    async delete(key) {
      kvStore.delete(key);
    },
    async list({ prefix = '' } = {}) {
      const keys = [];
      for (const k of kvStore.keys()) {
        if (k.startsWith(prefix)) keys.push({ name: k });
      }
      return { keys, list_complete: true };
    },
  };

  const db = new DatabaseSync(':memory:');
  const sqlExec = (query, ...bindings) => {
    const trimmed = query.trim();
    if (!bindings.length && trimmed.includes(';') && !trimmed.toUpperCase().startsWith('SELECT')) {
      db.exec(query);
      return { toArray: () => [] };
    }
    const stmt = db.prepare(query);
    if (/^(SELECT|PRAGMA|WITH)/i.test(trimmed)) {
      const rows = stmt.all(...bindings);
      return { toArray: () => rows };
    }
    stmt.run(...bindings);
    return { toArray: () => [] };
  };

  let bcwChain = Promise.resolve();
  const doState = {
    storage: {
      sql: { exec: sqlExec },
      getAlarm: async () => null,
      setAlarm: async () => {},
    },
    blockConcurrencyWhile: (fn) => {
      const next = bcwChain.then(fn, fn);
      bcwChain = next.catch(() => {});
      return next;
    },
  };

  const bitbopEnv = {
    BITBOP_KV,
    BEACON_KV: BITBOP_KV,
    BEACON_SEAL_KEY: fixture.sealKeyHex,
    BEACON_PUBLIC_KEY: fixture.beaconPubHex,
    BEACON_PUBLIC_KEY_MLDSA44_B64: fixture.servicePubB64,
    SERVICE_PRIVATE_KEY_MLDSA44_B64: fixture.serviceSecB64,
    SERVICE_PUBLIC_KEY_MLDSA44_B64: fixture.servicePubB64,
    API_KEY_HMAC_SECRET: fixture.a3Secret,
    SESSION_SEAL_SECRET: fixture.sessionSecret,
  };

  const coordinator = new BitBopCoordinator(doState, bitbopEnv);
  bitbopEnv.BITBOP_COORDINATOR = {
    idFromName: () => 'global-singleton',
    get: () => ({
      fetch: (reqOrUrl, init) => {
        const req =
          typeof reqOrUrl === 'string' ? new Request(reqOrUrl, init) : reqOrUrl;
        return coordinator.fetch(req);
      },
    }),
  };

  const execCtx = { waitUntil: () => {} };

  // Register a real paid Builder key (bb_live_...) in BitBopCoordinator SQLite (api_keys + customer_keys)
  const liveTrngHex = crypto.randomBytes(32).toString('hex');
  const liveApiKey = await mintA3Token('live', 'ffffffff', liveTrngHex, bitbopEnv);
  const liveKeyHash = await sha256(liveApiKey);
  const liveKeyPrefix = `${liveApiKey.slice(0, 18)}...${liveApiKey.slice(-6)}`;
  const customerHash = await sha256('customer:builder@test.bitbop.dev');

  const regLiveRes = await coordinator.fetch(
    new Request('https://coordinator.internal/register-live-key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        customer_hash: customerHash,
        stripe_customer_id: 'cus_test_builder_harness',
        subscription_id: 'sub_test_builder_harness',
        customer_email: 'builder@test.bitbop.dev',
        key_hash: liveKeyHash,
        key_prefix: liveKeyPrefix,
      }),
    }),
  );
  if (!regLiveRes.ok) {
    throw new Error(`Failed to register live Builder key in BitBopCoordinator (${regLiveRes.status})`);
  }

  return {
    servicePubB64: fixture.servicePubB64,
    bitbopEnv,
    coordinator,
    db,
    liveApiKey,
    fetch(request) {
      return bitbopWorker.fetch(request, bitbopEnv, execCtx);
    },
    advanceTimeMs(deltaMs) {
      const base = coordinator.getNowMs();
      coordinator._testNowMs = base + Number(deltaMs || 0);
      return coordinator._testNowMs;
    },
    close() {
      try {
        db.close();
      } catch {}
    },
  };
}

/**
 * Serves pre-built static assets from public/ read-only (zero disk writes, zero JS monkey-patching).
 */
function createReadOnlyStaticAssetsBinding() {
  const indexHtmlPath = path.join(PUBLIC_DIR, 'index.html');
  const mlkemJsPath = path.join(PUBLIC_DIR, 'mlkem.browser.js');
  if (!fs.existsSync(indexHtmlPath) || !fs.existsSync(mlkemJsPath)) {
    throw new Error(
      'Missing built static assets in public/. Run "npm run build:cf" before running tests.',
    );
  }

  const MIME_MAP = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
  };

  return {
    async fetch(request) {
      const url = new URL(request.url);
      if (url.pathname.length > 1 && url.pathname.endsWith('/')) {
        return new Response('Not found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      const relPath = url.pathname === '/' ? '/index.html' : url.pathname;
      const resolved = path.resolve(PUBLIC_DIR, '.' + relPath);
      if (
        (resolved !== PUBLIC_DIR && !resolved.startsWith(PUBLIC_DIR + path.sep)) ||
        !fs.existsSync(resolved) ||
        fs.statSync(resolved).isDirectory()
      ) {
        return new Response('Not found', {
          status: 404,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }
      const ext = path.extname(resolved).toLowerCase();
      const contentType = MIME_MAP[ext] || 'application/octet-stream';
      const headers = { 'Content-Type': contentType };
      if (ext === '.js') {
        headers['Cache-Control'] = 'public, max-age=3600';
      } else if (ext === '.svg') {
        headers['Cache-Control'] = 'public, max-age=86400';
      }
      const buf = fs.readFileSync(resolved);
      headers['Content-Length'] = String(buf.length);
      return new Response(request.method === 'HEAD' ? null : buf, {
        status: 200,
        headers,
      });
    },
  };
}

/**
 * Mints a real bb_free_... API key through SecretSender Worker -> BitBop /api/keys/free using ML-KEM-768.
 */
async function mintRealFreeApiKey(workerEnv, kem, clientIp = '198.51.100.1') {
  const [mintPk, mintSk] = await kem.generateKeyPair();
  const mintPkHex = Buffer.from(mintPk).toString('hex');
  const res = await secretSenderWorker.fetch(
    new Request('https://secret.bitbop.io/api/keys/free', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'CF-Connecting-IP': clientIp,
      },
      body: JSON.stringify({
        kyber_public_key: mintPkHex,
        signature_scheme: 'ml-dsa-44',
      }),
    }),
    workerEnv,
  );
  if (res.status !== 200) {
    throw new Error(`Failed to mint test free API key via /api/keys/free (HTTP ${res.status})`);
  }
  const data = await res.json();
  const sharedSecret = await kem.decap(
    Buffer.from(data.cipher.kyber_ciphertext_hex, 'hex'),
    mintSk,
  );
  const aesKey = await crypto.webcrypto.subtle.importKey(
    'raw',
    sharedSecret,
    { name: 'AES-GCM' },
    false,
    ['decrypt'],
  );
  const plainBuf = await crypto.webcrypto.subtle.decrypt(
    { name: 'AES-GCM', iv: Buffer.from(data.cipher.aes_iv_hex, 'hex') },
    aesKey,
    Buffer.from(data.cipher.aes_ciphertext_hex, 'hex'),
  );
  return new TextDecoder().decode(plainBuf).trim();
}

/**
 * Starts the full zero-mock E2E test environment:
 * - Real SQLite-backed BitBopCoordinator + BitBop Platform Worker (source_payload/index.js)
 * - Real Cloudflare Worker (worker/index.mjs) + read-only Static Assets from public/
 * - Real Coordinator-backed bb_live_... and bb_free_... API keys
 */
export async function setupTestEnvironment(customEnv = {}) {
  const bitbopRuntime = await createRealBitBopRuntime();
  const appPort = customEnv.port || (await getFreePort());
  const assetsBinding = createReadOnlyStaticAssetsBinding();
  const kem = new MlKem768();

  const workerEnv = {
    BITBOP_API_BASE: 'https://api.bitbop.dev',
    BITBOP_API_KEY: bitbopRuntime.liveApiKey,
    BITBOP_SAMPLE_API_KEY: bitbopRuntime.liveApiKey,
    SERVICE_PUBLIC_KEY_MLDSA44_B64: bitbopRuntime.servicePubB64,
    ASSETS: assetsBinding,
    BITBOP_API: {
      fetch: (req) => bitbopRuntime.fetch(req),
    },
    ...customEnv,
  };

  const freeApiKey = await mintRealFreeApiKey(workerEnv, kem, '198.51.100.1');

  const appLogs = [];
  const linkKeyRegistry = new Map();

  const handleNodeHttpReq = async (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      try {
        const rawReqUrl = String(req.url || '');
        if (rawReqUrl.startsWith('\\') || rawReqUrl.includes('\x00')) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        const host = req.headers.host || `127.0.0.1:${appPort}`;
        const proto = req.headers['x-forwarded-proto'] || 'http';
        const fullUrl = `${proto}://${host}${rawReqUrl}`;
        appLogs.push({ method: req.method, url: rawReqUrl, timestamp: Date.now() });

        const headers = new Headers();
        for (const [k, v] of Object.entries(req.headers)) {
          if (Array.isArray(v)) headers.set(k, v.join(', '));
          else if (v !== undefined) headers.set(k, String(v));
        }
        if (!headers.has('CF-Connecting-IP') && !headers.has('X-Forwarded-For')) {
          headers.set('CF-Connecting-IP', req.socket?.remoteAddress || '127.0.0.1');
        }

        const bodyBuf = Buffer.concat(chunks);
        let fetchReq;
        const lowerRaw = rawReqUrl.toLowerCase();
        const needsRawRequestProxy =
          req.method === 'TRACE' ||
          rawReqUrl.includes('..') ||
          lowerRaw.includes('%2e') ||
          lowerRaw.includes('%2f') ||
          rawReqUrl.includes('\\') ||
          lowerRaw.includes('%5c') ||
          lowerRaw.includes('%00') ||
          lowerRaw.includes('::$data');
        if (needsRawRequestProxy) {
          fetchReq = {
            url: fullUrl,
            method: req.method,
            headers,
            text: async () => bodyBuf.toString('utf8'),
          };
        } else {
          fetchReq = new Request(fullUrl, {
            method: req.method,
            headers,
            body: req.method === 'GET' || req.method === 'HEAD' ? undefined : bodyBuf,
          });
        }

        const workerResp = await secretSenderWorker.fetch(fetchReq, workerEnv);
        const respHeaders = {};
        workerResp.headers.forEach((v, k) => {
          respHeaders[k] = v;
        });
        if (req.method === 'HEAD') {
          res.writeHead(workerResp.status, respHeaders);
          res.end();
          return;
        }
        const respBuf = Buffer.from(await workerResp.arrayBuffer());
        res.writeHead(workerResp.status, respHeaders);
        res.end(respBuf);
      } catch (err) {
        res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: err.message }));
      }
    });
  };

  const ipv4Server = http.createServer(handleNodeHttpReq);
  await new Promise((resolve, reject) => {
    ipv4Server.once('error', reject);
    ipv4Server.listen(appPort, '127.0.0.1', resolve);
  });

  // Also bind ::1 on the same port when IPv6 loopback is available so http://localhost:<port>
  // and http://127.0.0.1:<port> both reach the same Worker cleanly on Windows & Linux.
  let ipv6Server = null;
  try {
    const candidateV6 = http.createServer(handleNodeHttpReq);
    await new Promise((resolve, reject) => {
      candidateV6.once('error', reject);
      candidateV6.listen(appPort, '::1', resolve);
    });
    ipv6Server = candidateV6;
  } catch {
    ipv6Server = null;
  }

  const appUrl = `http://127.0.0.1:${appPort}`;

  return {
    appPort,
    appUrl,
    localhostUrl: `http://localhost:${appPort}`,
    servicePubB64: bitbopRuntime.servicePubB64,
    appLogs,
    kem,
    senderApiKey: bitbopRuntime.liveApiKey,
    builderApiKey: bitbopRuntime.liveApiKey,
    freeApiKey,

    async createBrowserContext(browser, contextOptions = {}) {
      return createTestBrowserContext(browser, bitbopRuntime.servicePubB64, contextOptions);
    },

    advanceTimeMs(deltaMs) {
      return bitbopRuntime.advanceTimeMs(deltaMs);
    },

    async generateKeyPair() {
      const kp = await kem.generateKeyPair();
      return {
        publicKey: kp[0],
        secretKey: kp[1],
        publicKeyHex: Buffer.from(kp[0]).toString('hex'),
      };
    },

    async createClientEnvelope(secretPlaintext) {
      const { linkKeyB64u, client_envelope } =
        await encryptSyntheticEnvelopeV2InIsolate(secretPlaintext);
      linkKeyRegistry.set(client_envelope.share_id, linkKeyB64u);
      return { linkKeyB64u, client_envelope };
    },

    async buildShareRequest(secretPlaintext, opts = {}) {
      const { linkKeyB64u, client_envelope } = await this.createClientEnvelope(secretPlaintext);
      const body = {
        client_envelope,
        unlockKey: opts.unlockKey !== undefined ? opts.unlockKey : 'pin-1234',
      };
      if (opts.unlockAfterSeconds !== undefined) body.unlockAfterSeconds = opts.unlockAfterSeconds;
      if (opts.unlockAtIso !== undefined) body.unlockAtIso = opts.unlockAtIso;
      if (opts.ttlSeconds !== undefined) body.ttlSeconds = opts.ttlSeconds;
      if (opts.is_sample !== undefined) body.is_sample = opts.is_sample;
      return { linkKeyB64u, client_envelope, body };
    },

    async decryptReveal(revealData, secretKeyBytes, explicitLinkKeyB64u = null) {
      verifySealedEnvelopeCommitment(revealData);

      const kyberCt = Buffer.from(revealData.cipher.kyber_ciphertext_hex, 'hex');
      const sharedSecret = await kem.decap(kyberCt, secretKeyBytes);

      const transitKey = await crypto.webcrypto.subtle.importKey(
        'raw',
        sharedSecret,
        { name: 'AES-GCM' },
        false,
        ['decrypt'],
      );
      const transitIv = Buffer.from(revealData.cipher.aes_iv_hex, 'hex');
      const transitCt = Buffer.from(revealData.cipher.aes_ciphertext_hex, 'hex');
      const rawEntropyBuf = await crypto.webcrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: transitIv },
        transitKey,
        transitCt,
      );
      const entropyHex = Buffer.from(rawEntropyBuf).toString('hex');

      const envKeyDigest = await crypto.webcrypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(entropyHex),
      );
      const envKey = await crypto.webcrypto.subtle.importKey(
        'raw',
        envKeyDigest,
        { name: 'AES-GCM' },
        false,
        ['decrypt'],
      );
      const envIv = Buffer.from(revealData.sealed_envelope.iv_hex, 'hex');
      const envCt = Buffer.from(revealData.sealed_envelope.ciphertext_b64, 'base64');
      const plainBuf = await crypto.webcrypto.subtle.decrypt(
        { name: 'AES-GCM', iv: envIv },
        envKey,
        envCt,
      );
      const outerJsonStr = new TextDecoder().decode(plainBuf);

      let parsedEnv = null;
      try {
        parsedEnv = JSON.parse(outerJsonStr);
      } catch {
        return outerJsonStr;
      }
      if (parsedEnv && parsedEnv.v === 2 && parsedEnv.share_id) {
        const lk = explicitLinkKeyB64u || linkKeyRegistry.get(parsedEnv.share_id);
        if (lk) {
          return await decryptSyntheticEnvelopeV2InIsolate(parsedEnv, lk);
        }
      }
      return outerJsonStr;
    },

    fetchApp(pathname, init = {}) {
      const headers = new Headers(init.headers || {});
      if (
        pathname === '/api/share' &&
        !headers.has('Authorization') &&
        init.omitAuth !== true
      ) {
        headers.set('Authorization', `Bearer ${this.senderApiKey}`);
      }
      return fetch(`${appUrl}${pathname}`, { ...init, headers });
    },

    fetchUpstream(pathname, init = {}) {
      const url = `https://api.bitbop.dev${pathname}`;
      return bitbopRuntime.fetch(new Request(url, init));
    },

    async cleanup() {
      await new Promise((resolve) => ipv4Server.close(resolve));
      if (ipv6Server) {
        await new Promise((resolve) => ipv6Server.close(resolve));
      }
      bitbopRuntime.close();
    },
  };
}
