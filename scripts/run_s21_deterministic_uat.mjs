/**
 * SecretSender: Deterministic S21 UAT Suite (Client Envelope v2 + Real BitBop Coordinator)
 *
 * Modes:
 *   - Default (Local Automated): Launches real SecretSender Worker + real BitBop Worker &
 *     SQLite BitBopCoordinator (unless BASE_URL / localhost:5179 is already running) and drives
 *     headless Chrome at Galaxy S21 Ultra geometry (412x915, touch/mobile) + 384x800 & 1440x900.
 *   - Physical Device (--adb or ADB_ENABLED=1): Connects Playwright over ADB/CDP to physical
 *     Samsung Galaxy S21 Ultra 5G (SM_G998B, serial R5CR60QL05P).
 *
 * Executes all 23 UAT specifications (including real PNG + jsQR pixel decoding of rendered QR SVG).
 * Output: logs/uat/deterministic-s21-report.json
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { PNG } from 'pngjs';
import jsQR from 'jsqr';
import { setupTestEnvironment, launchTestBrowser } from '../tests/e2e/harness.mjs';

const USE_ADB = process.argv.includes('--adb') || process.env.ADB_ENABLED === '1';
const S21_SERIAL = process.env.ADB_SERIAL || 'R5CR60QL05P';
const CDP_PORT = Number(process.env.CDP_PORT || 9222);
const DEFAULT_APP_PORT = Number(process.env.APP_PORT || 5179);
const OUTPUT_DIR = path.resolve('logs/uat');

function log(msg) {
  const ts = new Date().toISOString().slice(11, 19);
  console.log(`[${ts}] ${msg}`);
}

function withUatParam(urlStr) {
  const u = new URL(urlStr);
  u.searchParams.set('uat', '1');
  return u.toString();
}

function setupAdbAndWake(appPort) {
  log(`Setting up ADB reverse & CDP tunnels for S21 (${S21_SERIAL})...`);
  try {
    execSync(`adb -s ${S21_SERIAL} shell svc power stayon usb`, { stdio: 'ignore' });
    execSync(`adb -s ${S21_SERIAL} shell input keyevent KEYCODE_WAKEUP`, { stdio: 'ignore' });
    execSync(`adb -s ${S21_SERIAL} shell wm dismiss-keyguard`, { stdio: 'ignore' });
  } catch (e) {
    log(`Warning during device wake: ${e.message}`);
  }

  execSync(`adb -s ${S21_SERIAL} reverse tcp:${appPort} tcp:${appPort}`, { stdio: 'inherit' });
  execSync(`adb -s ${S21_SERIAL} forward tcp:${CDP_PORT} localabstract:chrome_devtools_remote`, { stdio: 'inherit' });
  execSync(
    `adb -s ${S21_SERIAL} shell am start -n com.android.chrome/com.google.android.apps.chrome.Main -d "about:blank"`,
    { stdio: 'ignore' }
  );
}

async function isServerHealthy(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function createIsolatedContext(browser, localEnv, options = {}) {
  if (localEnv && typeof localEnv.createBrowserContext === 'function') {
    return localEnv.createBrowserContext(browser, options);
  }
  return browser.newContext(options);
}

function attachDialogAutoAccept(page) {
  page.on('dialog', (d) => d.accept().catch(() => {}));
  return page;
}

async function waitForBusy(page, maxMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < maxMs) {
    const isBusy = await page
      .evaluate(() => {
        const w = window;
        return typeof w.__uatBusy === 'function' ? Boolean(w.__uatBusy()) : false;
      })
      .catch(() => false);
    if (!isBusy) break;
    await page.waitForTimeout(100);
  }
  await page.waitForTimeout(200);
}

const results = [];

async function testCase(id, area, description, fn) {
  const t0 = performance.now();
  log(`RUNNING [${id}] ${description}...`);
  try {
    await fn();
    const ms = Math.round(performance.now() - t0);
    results.push({ id, area, description, status: 'PASS', durationMs: ms });
    log(`  --> PASS [${id}] (${ms}ms)`);
  } catch (err) {
    const ms = Math.round(performance.now() - t0);
    const errMsg = err?.message || String(err);
    results.push({ id, area, description, status: 'FAIL', durationMs: ms, error: errMsg });
    log(`  --> FAIL [${id}] (${ms}ms): ${errMsg}`);
    throw err;
  }
}

async function main() {
  fs.mkdirSync(OUTPUT_DIR, { recursive: true });
  const suiteStartTime = Date.now();

  let localEnv = null;
  let baseUrl = process.env.BASE_URL ? process.env.BASE_URL.replace(/\/+$/, '') : `http://localhost:${DEFAULT_APP_PORT}`;
  let appPort = Number(new URL(baseUrl).port || DEFAULT_APP_PORT);

  if (!process.env.BASE_URL && !(await isServerHealthy(baseUrl))) {
    log('No running server on default port; starting live SecretSender + BitBop Coordinator harness...');
    localEnv = await setupTestEnvironment();
    appPort = localEnv.appPort;
    baseUrl = `http://127.0.0.1:${appPort}`;
  }

  let s21Browser = null;
  let s21Context = null;
  let s21Page = null;
  let desktopBrowser = null;

  try {
    log('================================================================');
    log(' SecretSender Deterministic S21 UAT Suite (Client Envelope v2)');
    log(` Execution Mode : ${USE_ADB ? `Physical ADB S21 (${S21_SERIAL})` : 'Local Headless Chrome (412x915 S21 Viewport)'}`);
    log(` Target URL     : ${baseUrl}/?uat=1`);
    log('================================================================\n');

    if (USE_ADB) {
      setupAdbAndWake(appPort);
      await new Promise((r) => setTimeout(r, 1000));
      log(`Connecting Playwright over CDP to http://127.0.0.1:${CDP_PORT}...`);
      s21Browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
      s21Context = s21Browser.contexts()[0] || (await s21Browser.newContext({ ignoreHTTPSErrors: true }));
      if (localEnv) {
        await s21Context.addInitScript((pubKeyB64) => {
          window.__BITBOP_LOOPBACK_TEST_PUBKEY_B64 = pubKeyB64;
        }, localEnv.releasePublicKeyB64);
      }
      const s21Pages = s21Context.pages();
      s21Page = attachDialogAutoAccept(s21Pages.length > 0 ? s21Pages[s21Pages.length - 1] : await s21Context.newPage());
      desktopBrowser = await launchTestBrowser();
    } else {
      desktopBrowser = await launchTestBrowser();
      s21Context = await createIsolatedContext(desktopBrowser, localEnv, {
        viewport: { width: 412, height: 915 },
        isMobile: true,
        hasTouch: true,
      });
      s21Page = attachDialogAutoAccept(await s21Context.newPage());
    }

    // --- AREA 1: Livery Tokens & BitBop Brand Identity ---
    await testCase('UAT-LIV-01', 'Area 1: Livery Tokens', 'Theme Token Compliance & Computed Style Integrity', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      const tokens = await s21Page.evaluate(() => {
        const bodyStyle = window.getComputedStyle(document.body);
        const shellStyle = window.getComputedStyle(document.querySelector('.shell'));
        const btnStyle = window.getComputedStyle(document.querySelector('#seal-btn'));
        const badgeStyle = window.getComputedStyle(document.querySelector('.header-status-badge'));

        return {
          bodyBg: bodyStyle.backgroundColor,
          shellBg: shellStyle.backgroundColor,
          shellBorder: shellStyle.borderColor,
          btnBg: btnStyle.backgroundColor,
          btnColor: btnStyle.color,
          badgeColor: badgeStyle.color,
          badgeBg: badgeStyle.backgroundColor,
          bodyFont: bodyStyle.fontFamily,
        };
      });

      if (!tokens.bodyBg.includes('15, 16, 18')) {
        throw new Error(`Expected body bg rgb(15, 16, 18), got ${tokens.bodyBg}`);
      }
      if (!tokens.shellBg.includes('22, 24, 29')) {
        throw new Error(`Expected shell bg rgb(22, 24, 29), got ${tokens.shellBg}`);
      }
      if (!tokens.btnBg.includes('255, 214, 0')) {
        throw new Error(`Expected #seal-btn bg rgb(255, 214, 0), got ${tokens.btnBg}`);
      }
      if (!tokens.btnColor.includes('26, 22, 0')) {
        throw new Error(`Expected #seal-btn text rgb(26, 22, 0), got ${tokens.btnColor}`);
      }
      if (!tokens.badgeColor.includes('16, 185, 129')) {
        throw new Error(`Expected badge text rgb(16, 185, 129), got ${tokens.badgeColor}`);
      }
    });

    await testCase('UAT-LIV-02', 'Area 1: Livery Tokens', 'Official BitBop SVG Asset Delivery & MIME Conformance', async () => {
      const svgPaths = [
        '/favicon.svg',
        '/badges/bitbop-favicon.svg',
        '/badges/bitbop-wordmark-dark.svg',
        '/badges/powered-by-bitbop-emerald.svg',
        '/badges/powered-by-bitbop-gold.svg',
      ];

      for (const p of svgPaths) {
        const res = await s21Page.evaluate(async (url) => {
          const r = await fetch(url);
          const ct = r.headers.get('content-type') || '';
          const text = await r.text();
          return { status: r.status, ct, isSvg: text.startsWith('<svg') && text.includes('</svg>') };
        }, `${baseUrl}${p}`);

        if (res.status !== 200) {
          throw new Error(`GET ${p} returned status ${res.status}`);
        }
        if (!res.ct.includes('image/svg+xml')) {
          throw new Error(`GET ${p} invalid Content-Type: ${res.ct}`);
        }
        if (!res.isSvg) {
          throw new Error(`GET ${p} payload does not contain valid <svg> markup`);
        }
      }
    });

    await testCase('UAT-LIV-03', 'Area 1: Livery Tokens', 'Glider Grid Radial Pattern & Telemetry Scanner Line Animation', async () => {
      const animCheck = await s21Page.evaluate(() => {
        const grid = document.querySelector('.glider-grid');
        const scanner = document.querySelector('.scanner-line');
        if (!grid || !scanner) return { ok: false, reason: 'Elements missing' };
        const gStyle = window.getComputedStyle(grid);
        const sStyle = window.getComputedStyle(scanner);
        return {
          ok: true,
          gridFixed: gStyle.position === 'fixed',
          gridPointerEvents: gStyle.pointerEvents === 'none',
          scannerBg: sStyle.backgroundColor,
          scannerAnim: sStyle.animationName,
        };
      });

      if (!animCheck.ok) throw new Error(animCheck.reason);
      if (!animCheck.gridFixed || !animCheck.gridPointerEvents) {
        throw new Error('Glider grid must be position:fixed with pointer-events:none');
      }
      if (!animCheck.scannerBg.includes('16, 185, 129')) {
        throw new Error(`Scanner line background should be emerald, got ${animCheck.scannerBg}`);
      }
    });

    // --- AREA 2: Mobile Viewport & Responsive Geometry ---
    await testCase('UAT-VIEW-01', 'Area 2: Mobile Viewport', 'S21 Admin View Zero Horizontal Overflow (412x915)', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      const audit = await s21Page.evaluate(() => {
        const vw = window.innerWidth;
        const sw = document.documentElement.scrollWidth;
        const overflow = Math.max(0, sw - vw);

        const clipped = [];
        const controls = Array.from(document.querySelectorAll('button, input, select, textarea, a.btn'));
        for (const el of controls) {
          const style = window.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden') continue;
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.right > vw + 4 || r.left < -4) {
            clipped.push(`${el.tagName}#${el.id}`);
          }
        }

        return { vw, sw, overflow, clipped };
      });

      if (audit.overflow > 0) {
        throw new Error(`Horizontal overflow on S21 Admin view: ${audit.overflow}px (scrollWidth=${audit.sw}, innerWidth=${audit.vw})`);
      }
      if (audit.clipped.length > 0) {
        throw new Error(`Clipped affordances on S21 Admin view: ${audit.clipped.join(', ')}`);
      }
    });

    await testCase('UAT-VIEW-02', 'Area 2: Mobile Viewport', 'S21 Claim View Zero Horizontal Overflow (412x915)', async () => {
      await s21Page.goto(`${baseUrl}/?escrow_id=dummy-view-test&uat=1#AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA`, {
        waitUntil: 'domcontentloaded',
      });
      await waitForBusy(s21Page);

      const audit = await s21Page.evaluate(() => {
        const vw = window.innerWidth;
        const sw = document.documentElement.scrollWidth;
        const overflow = Math.max(0, sw - vw);
        return { vw, sw, overflow };
      });

      if (audit.overflow > 0) {
        throw new Error(`Horizontal overflow on S21 Claim view: ${audit.overflow}px (scrollWidth=${audit.sw}, innerWidth=${audit.vw})`);
      }
    });

    await testCase('UAT-VIEW-03', 'Area 2: Mobile Viewport', 'Small Mobile Viewport Boundaries (384x800)', async () => {
      const ctx = await createIsolatedContext(desktopBrowser, localEnv, { viewport: { width: 384, height: 800 } });
      const p = attachDialogAutoAccept(await ctx.newPage());
      try {
        await p.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
        await waitForBusy(p);
        const overflow = await p.evaluate(() => Math.max(0, document.documentElement.scrollWidth - window.innerWidth));
        if (overflow > 0) {
          throw new Error(`Horizontal overflow on 384x800: ${overflow}px`);
        }
      } finally {
        await ctx.close();
      }
    });

    await testCase('UAT-VIEW-04', 'Area 2: Mobile Viewport', 'Desktop Viewport Scaling & Shell Centering (1440x900)', async () => {
      const ctx = await createIsolatedContext(desktopBrowser, localEnv, { viewport: { width: 1440, height: 900 } });
      const p = attachDialogAutoAccept(await ctx.newPage());
      try {
        await p.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
        await waitForBusy(p);
        const shellRect = await p.evaluate(() => {
          const r = document.querySelector('.shell').getBoundingClientRect();
          return { width: r.width, left: r.left, right: window.innerWidth - r.right };
        });
        if (shellRect.width > 500) {
          throw new Error(`Desktop shell max-width exceeded: ${shellRect.width}px`);
        }
        if (Math.abs(shellRect.left - shellRect.right) > 20) {
          throw new Error(`Desktop shell not centered: left=${shellRect.left}, right=${shellRect.right}`);
        }
      } finally {
        await ctx.close();
      }
    });

    // --- AREA 3: Admin Secret Sealing, Honest Tier Verification & Real QR Scan ---
    let sharedEscrowId = null;
    let sharedClaimUrl = null;
    let sharedPin = null;

    await testCase(
      'UAT-SEAL-01',
      'Area 3: Admin Sealing',
      'Honest Key Onboarding, Generated 8-Char PIN Sealing & Real PNG/jsQR Pixel Scan',
      async () => {
        await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
        await waitForBusy(s21Page);

        // 1. Verify prefix spoofing is impossible: arbitrary bb_live_ string shows Unverified Key
        await s21Page.fill('#api-key-input', 'bb_live_unverified_spoof_test');
        const unverifiedPill = await s21Page.textContent('#membership-tier-pill');
        if (!unverifiedPill.includes('Unverified Key')) {
          throw new Error(`Expected Unverified Key pill before /api/key-status check, got: "${unverifiedPill}"`);
        }

        // 2. Mint a real self-service Free Trial key via ML-KEM-768 and confirm verified status
        await s21Page.click('#mint-free-key-btn');
        await s21Page.waitForFunction(
          () => (document.getElementById('membership-tier-pill')?.textContent || '').includes('Free Trial'),
          undefined,
          { timeout: 10000 }
        );

        // 3. Load Builder key (when provided by env or local harness) so full 23-spec suite has 500-handover capacity
        const builderKey = process.env.BITBOP_API_KEY || (localEnv ? localEnv.senderApiKey : '');
        if (builderKey) {
          await s21Page.fill('#api-key-input', builderKey);
          await s21Page.click('#check-key-btn');
          await s21Page.waitForFunction(
            () => (document.getElementById('membership-tier-pill')?.textContent || '').includes('Builder'),
            undefined,
            { timeout: 10000 }
          );
        }

        // 4. Generate 8-char hex PIN via #gen-pin-btn and seal Client Envelope v2
        await s21Page.fill('#secret', 'QuantumSuperSecret101');
        await s21Page.click('#gen-pin-btn');
        sharedPin = (await s21Page.inputValue('#pin')).trim();
        if (!/^[0-9a-f]{8}$/i.test(sharedPin)) {
          throw new Error(`Expected 8-char hex PIN from #gen-pin-btn, got "${sharedPin}"`);
        }

        await s21Page.click('#seal-btn');
        await waitForBusy(s21Page);

        const sealData = await s21Page.evaluate(() => {
          const res = document.getElementById('result');
          const text = res ? res.innerText : '';
          const state = window.__uatState ? window.__uatState() : null;
          const claimUrl = document.getElementById('share-url-box')?.textContent?.trim() || '';
          const shownPin = document.getElementById('share-pin-box')?.textContent?.trim() || '';
          return { text, state, claimUrl, shownPin };
        });

        if (!sealData.text.includes('Secret Sealed')) {
          throw new Error(`Sealing confirmation missing from UI: ${sealData.text}`);
        }
        if (!sealData.text.includes('Commit verified: YES (ML-DSA-44)')) {
          throw new Error(`ML-DSA-44 commit verification missing: ${sealData.text}`);
        }
        if (!sealData.state || !sealData.state.escrowId) {
          throw new Error(`UAT state missing escrowId after seal: ${JSON.stringify(sealData.state)}`);
        }
        if (!/\?escrow_id=[^#]+#[A-Za-z0-9_-]{43}$/.test(sealData.claimUrl)) {
          throw new Error(`Claim URL missing #43-char Base64URL link_key fragment: "${sealData.claimUrl}"`);
        }
        if (sealData.shownPin !== sharedPin) {
          throw new Error(`Displayed PIN "${sealData.shownPin}" !== "${sharedPin}"`);
        }

        // 5. Real pixel-level PNG screenshot + jsQR ISO/IEC 18004 decode of rendered QR SVG
        const qrPngBytes = await s21Page.locator('#qr-container').screenshot({ type: 'png' });
        const png = PNG.sync.read(qrPngBytes);
        const decodedQr = jsQR(new Uint8ClampedArray(png.data), png.width, png.height);
        if (!decodedQr) {
          throw new Error(`jsQR failed to decode rendered #qr-container PNG (${png.width}x${png.height})`);
        }
        if (decodedQr.data !== sealData.claimUrl) {
          throw new Error(`Decoded QR payload "${decodedQr.data}" !== claim URL "${sealData.claimUrl}"`);
        }

        sharedEscrowId = sealData.state.escrowId;
        sharedClaimUrl = sealData.claimUrl;
        log(`  [UAT-SEAL-01] Minted Escrow=${sharedEscrowId}, PIN=${sharedPin}, QR Scanned OK (${png.width}x${png.height})`);
      }
    );

    await testCase('UAT-SEAL-02', 'Area 3: Admin Sealing', 'Custom PIN & Embargo Preset Sealing (+30s Demo)', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      await s21Page.fill('#secret', 'EmbargoDemoSecret777');
      await s21Page.fill('#pin', 'custom-demo-pin-1');
      await s21Page.locator('button.preset-btn:has-text("+30s (Demo)")').click();
      await s21Page.click('#seal-btn');
      await waitForBusy(s21Page);

      const resText = await s21Page.textContent('#result');
      if (!resText.includes('custom-demo-pin-1')) {
        throw new Error(`Custom PIN not rendered in result: ${resText}`);
      }
      if (!resText.includes('Available On (Time-Lock Embargo)')) {
        throw new Error(`Time-Lock Embargo timestamp missing: ${resText}`);
      }
    });

    await testCase('UAT-SEAL-03', 'Area 3: Admin Sealing', 'Future Datetime-Local Picker Sealing (+48h Embargo)', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      const targetDate = new Date(Date.now() + 48 * 3600 * 1000);
      const localIso = new Date(targetDate.getTime() - targetDate.getTimezoneOffset() * 60000).toISOString().slice(0, 16);

      await s21Page.fill('#unlock-dt', localIso);
      await s21Page.fill('#secret', 'LongEmbargoSecret48h');
      await s21Page.fill('#pin', 'embargo-48h-pin');
      await s21Page.click('#seal-btn');
      await waitForBusy(s21Page);

      const resText = await s21Page.textContent('#result');
      if (!resText.includes('Available On (Time-Lock Embargo)')) {
        throw new Error(`48h embargo timestamp missing from UI: ${resText}`);
      }
    });

    await testCase('UAT-SEAL-04', 'Area 3: Admin Sealing', 'Empty Secret & Missing PIN Refusal with Zero-Network Guard', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);
      await s21Page.waitForTimeout(250);

      await s21Page.evaluate(() => {
        if (window.__uatRecorder) window.__uatRecorder.clear();
        document.getElementById('secret').value = '';
        document.getElementById('pin').value = 'valid-pin-123';
      });

      await s21Page.click('#seal-btn');

      const emptySecretCheck = await s21Page.evaluate(() => {
        const res = document.getElementById('result');
        const alertText = res ? res.innerText : '';
        const netCalls = window.__uatRecorder ? window.__uatRecorder.events().filter((e) => e.type === 'network') : [];
        return { alertText, netCallsCount: netCalls.length };
      });

      if (!emptySecretCheck.alertText.includes('Enter a secret password.')) {
        throw new Error(`Empty secret validation banner missing: ${emptySecretCheck.alertText}`);
      }
      if (emptySecretCheck.netCallsCount > 0) {
        throw new Error(`Network request dispatched on empty secret: ${emptySecretCheck.netCallsCount} calls`);
      }

      // Also verify mandatory 4-64 char PIN enforcement in browser
      await s21Page.fill('#secret', 'NonEmptySecret');
      await s21Page.fill('#pin', '12');
      await s21Page.click('#seal-btn');

      const shortPinCheck = await s21Page.evaluate(() => {
        const res = document.getElementById('result');
        const alertText = res ? res.innerText : '';
        const netCalls = window.__uatRecorder ? window.__uatRecorder.events().filter((e) => e.type === 'network') : [];
        return { alertText, netCallsCount: netCalls.length };
      });
      if (!shortPinCheck.alertText.includes('4 to 64 characters')) {
        throw new Error(`Short PIN validation banner missing: ${shortPinCheck.alertText}`);
      }
      if (shortPinCheck.netCallsCount > 0) {
        throw new Error(`Network request dispatched on invalid PIN: ${shortPinCheck.netCallsCount} calls`);
      }
    });

    // --- AREA 4: Timelock Embargo & 24h Countdown Auto-Reveal ---
    let shortEmbargoClaimUrl = null;
    const shortEmbargoPin = 'quick-pin-99';

    await testCase('UAT-TIME-01', 'Area 4: Timelock Embargo', 'Future Reveal Embargo Detection (time_locked Status & Locked UI)', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);
      await s21Page.fill('#secret', 'AutoRevealSecret123');
      await s21Page.fill('#pin', shortEmbargoPin);
      await s21Page.locator('button.preset-btn:has-text("+30s (Demo)")').click();
      await s21Page.click('#seal-btn');
      await waitForBusy(s21Page);

      shortEmbargoClaimUrl = (await s21Page.textContent('#share-url-box')).trim();
      if (!shortEmbargoClaimUrl.includes('#')) {
        throw new Error(`Embargo claim URL missing #link_key fragment: ${shortEmbargoClaimUrl}`);
      }

      await s21Page.goto(withUatParam(shortEmbargoClaimUrl), { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      const timelockCheck = await s21Page.evaluate(() => {
        const box = document.getElementById('timelock-box');
        const heading = document.getElementById('timelock-heading')?.textContent || '';
        const btn = document.getElementById('reveal-btn');
        const st = window.__uatState();
        return {
          hashAfterLoad: window.location.hash,
          boxVisible: box && box.style.display !== 'none',
          heading,
          btnDisabled: btn?.disabled,
          timelockActive: st?.timelockActive,
        };
      });

      if (timelockCheck.hashAfterLoad !== '') {
        throw new Error(`URL fragment was not scrubbed from address bar: "${timelockCheck.hashAfterLoad}"`);
      }
      if (!timelockCheck.boxVisible) {
        throw new Error('Timelock box is not visible after embargo status probe');
      }
      if (!timelockCheck.heading.includes('Time-Locked Secret')) {
        throw new Error(`Heading does not indicate time-lock: ${timelockCheck.heading}`);
      }
      if (!timelockCheck.btnDisabled) {
        throw new Error('Reveal button should be disabled during embargo');
      }
      if (!timelockCheck.timelockActive) {
        throw new Error('window.__uatState().timelockActive should be true');
      }
    });

    await testCase('UAT-TIME-02', 'Area 4: Timelock Embargo', 'Final 24h Countdown Clock Formatting (HH:MM:SS)', async () => {
      const clockText = await s21Page.textContent('#countdown-clock');
      if (!/^\d{2}:\d{2}:\d{2}$/.test(clockText.trim())) {
        throw new Error(`Clock does not match HH:MM:SS format: "${clockText}"`);
      }
      const subText = await s21Page.textContent('#countdown-sub');
      if (!subText.includes('Final 24-hour countdown')) {
        throw new Error(`Countdown subtext missing 24-hour notice: "${subText}"`);
      }
    });

    await testCase('UAT-TIME-03', 'Area 4: Timelock Embargo', 'Automatic Reveal & Decrypt at 00:00:00 Countdown Expiry', async () => {
      await s21Page.fill('#unlock', shortEmbargoPin);

      log('  [UAT-TIME-03] PIN pre-entered, waiting for countdown to reach 00:00:00 and auto-reveal...');
      await s21Page.waitForFunction(
        () => {
          const st = window.__uatState ? window.__uatState() : null;
          return st && st.revealed === true;
        },
        undefined,
        { timeout: 36000 }
      );

      const plaintext = await s21Page.textContent('#pw-display');
      if (!plaintext.includes('AutoRevealSecret123')) {
        throw new Error(`Auto-revealed secret mismatch: "${plaintext}"`);
      }
    });

    // --- AREA 5: Wrong PIN 403 Non-Burn Preservation ---
    await testCase('UAT-AUTH-01', 'Area 5: Wrong PIN 403', 'Wrong Unlock Key (HTTP 403) Non-Burn Preservation', async () => {
      await s21Page.goto(withUatParam(sharedClaimUrl), { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      await s21Page.fill('#unlock', 'wrong-pin-8888');
      await s21Page.click('#reveal-btn');
      await waitForBusy(s21Page);

      const authCheck = await s21Page.evaluate(() => {
        const banner = document.getElementById('result')?.innerText || '';
        const st = window.__uatState ? window.__uatState() : null;
        return { banner, st };
      });

      if (!authCheck.banner.includes('Wrong unlock key (403). Secret NOT burned.')) {
        throw new Error(`Expected 403 non-burn warning banner, got: "${authCheck.banner}"`);
      }
      if (authCheck.st.burned !== false || authCheck.st.revealed !== false) {
        throw new Error(`Escrow state burned prematurely: ${JSON.stringify(authCheck.st)}`);
      }
    });

    await testCase('UAT-AUTH-02', 'Area 5: Wrong PIN 403', 'Subsequent Valid Unlock Following Wrong Key Attempt', async () => {
      await s21Page.fill('#unlock', sharedPin);
      await s21Page.click('#reveal-btn');
      await waitForBusy(s21Page);

      const st = await s21Page.evaluate(() => window.__uatState());
      if (!st.revealed) {
        throw new Error(`Secret failed to reveal with valid PIN after 403: ${JSON.stringify(st)}`);
      }
      const pw = await s21Page.textContent('#pw-display');
      if (!pw.includes('QuantumSuperSecret101')) {
        throw new Error(`Decrypted password mismatch: "${pw}"`);
      }
    });

    // --- AREA 6: Valid ML-KEM-768 Decrypt & Pinned ML-DSA-44 Provenance Verify ---
    let cryptoClaimUrl = null;
    let cryptoPin = null;
    let secondTabContext = null;
    let secondTabPage = null;

    await testCase(
      'UAT-CRYPTO-01',
      'Area 6: Cryptographic Decapsulation',
      'Browser ML-KEM-768 Unsealing + Client Envelope v2 HKDF-SHA256 AES-256-GCM Decryption',
      async () => {
        await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
        await waitForBusy(s21Page);

        const secretPlain = 'ML-KEM-768-QuantumProofSecret-42';
        await s21Page.fill('#secret', secretPlain);
        await s21Page.click('#gen-pin-btn');
        cryptoPin = (await s21Page.inputValue('#pin')).trim();
        await s21Page.click('#seal-btn');
        await waitForBusy(s21Page);

        cryptoClaimUrl = (await s21Page.textContent('#share-url-box')).trim();

        // Pre-open a second competing claimant tab BEFORE first reveal so UAT-BURN-01 can test live POST /escrow/reveal -> 409
        secondTabContext = await createIsolatedContext(desktopBrowser, localEnv, {
          viewport: { width: 412, height: 915 },
          isMobile: true,
          hasTouch: true,
        });
        secondTabPage = attachDialogAutoAccept(await secondTabContext.newPage());
        await secondTabPage.goto(withUatParam(cryptoClaimUrl), { waitUntil: 'domcontentloaded' });
        await waitForBusy(secondTabPage);

        // Reveal on primary S21 page
        await s21Page.goto(withUatParam(cryptoClaimUrl), { waitUntil: 'domcontentloaded' });
        await waitForBusy(s21Page);

        await s21Page.fill('#unlock', cryptoPin);
        await s21Page.click('#reveal-btn');
        await waitForBusy(s21Page);

        const pw = await s21Page.textContent('#pw-display');
        if (pw.trim() !== secretPlain) {
          throw new Error(`Decrypted secret mismatch! Expected "${secretPlain}", got "${pw}"`);
        }
      }
    );

    await testCase('UAT-CRYPTO-02', 'Area 6: Cryptographic Decapsulation', 'Pinned Post-Quantum ML-DSA-44 Beacon Receipt Verification', async () => {
      const receiptBanner = await s21Page.evaluate(() => {
        const res = document.getElementById('result');
        return res ? res.innerText : '';
      });
      if (!receiptBanner.includes('Reveal verified: YES (ML-DSA-44 Beacon #')) {
        throw new Error(`ML-DSA-44 reveal verification badge missing from result: ${receiptBanner}`);
      }
    });

    await testCase('UAT-CRYPTO-03', 'Area 6: Cryptographic Decapsulation', 'Plaintext DOM Rendering & XSS Injection Immunization', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      const xssPayload = `<script>window.__xss_fired=true</script><img src=x onerror='window.__xss_fired=true'>`;
      await s21Page.fill('#secret', xssPayload);
      await s21Page.fill('#pin', 'xss-pin-99');
      await s21Page.click('#seal-btn');
      await waitForBusy(s21Page);

      const xssClaimUrl = (await s21Page.textContent('#share-url-box')).trim();

      await s21Page.goto(withUatParam(xssClaimUrl), { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);
      await s21Page.fill('#unlock', 'xss-pin-99');
      await s21Page.click('#reveal-btn');
      await waitForBusy(s21Page);

      const xssFired = await s21Page.evaluate(() => window.__xss_fired);
      if (xssFired) {
        throw new Error('CRITICAL VULNERABILITY: XSS payload executed in DOM during reveal!');
      }

      const pwText = await s21Page.textContent('#pw-display');
      if (!pwText.includes('<script>') || !pwText.includes('onerror=')) {
        throw new Error(`XSS payload was not safely rendered as text: ${pwText}`);
      }
    });

    // --- AREA 7: 409 Burn-on-Read Replay Enforcement ---
    await testCase('UAT-BURN-01', 'Area 7: 409 Burn-on-Read', 'Burn-on-Read Replay Enforcement (HTTP 409 Conflict on Second Claimant)', async () => {
      try {
        await secondTabPage.fill('#unlock', cryptoPin);
        await secondTabPage.click('#reveal-btn');
        await waitForBusy(secondTabPage);

        const burnCheck = await secondTabPage.evaluate(() => {
          const res = document.getElementById('result');
          const banner = res ? res.innerText : '';
          const st = window.__uatState ? window.__uatState() : null;
          return { banner, st };
        });

        if (!burnCheck.banner.includes('Secret permanently burned (409)')) {
          throw new Error(`Expected HTTP 409 burned message, got: ${burnCheck.banner}`);
        }
        if (burnCheck.st.burned !== true) {
          throw new Error(`Expected state.burned === true, got: ${JSON.stringify(burnCheck.st)}`);
        }
      } finally {
        if (secondTabContext) {
          await secondTabContext.close();
          secondTabContext = null;
        }
      }
    });

    await testCase('UAT-BURN-02', 'Area 7: 409 Burn-on-Read', 'Claim Page Direct Load on Burned Escrow (Status Probe Burn Lock)', async () => {
      await s21Page.goto(withUatParam(cryptoClaimUrl), { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);

      const probeState = await s21Page.evaluate(() => {
        const res = document.getElementById('result');
        const st = window.__uatState ? window.__uatState() : null;
        const btn = document.getElementById('reveal-btn');
        return {
          text: res ? res.innerText : '',
          burned: st?.burned === true,
          btnDisabled: Boolean(btn?.disabled),
        };
      });

      if (!probeState.burned || !probeState.btnDisabled || !probeState.text.includes('Secret permanently burned (409)')) {
        throw new Error(`Status probe did not lock burned escrow on load: ${JSON.stringify(probeState)}`);
      }
    });

    // --- AREA 8: Zero-Knowledge Fragment Isolation & Split-Channel Native SMS Handoff ---
    await testCase(
      'UAT-NET-01',
      'Area 8: Zero-Knowledge Network Isolation',
      'Zero Link-Key / Plaintext Leakage on Wire & UAT Flight Recorder Redaction',
      async () => {
        const netSecret = 'ZeroWireLeakVerifiedSecret99';
        const netPin = 'zero-query-77';

        await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
        await waitForBusy(s21Page);
        await s21Page.fill('#secret', netSecret);
        await s21Page.fill('#pin', netPin);
        await s21Page.click('#seal-btn');
        await waitForBusy(s21Page);

        const netClaimUrl = (await s21Page.textContent('#share-url-box')).trim();
        const linkKeyB64u = new URL(netClaimUrl).hash.slice(1);
        if (linkKeyB64u.length !== 43) {
          throw new Error(`Expected 43-char linkKeyB64u, got "${linkKeyB64u}"`);
        }

        const leakedRequests = [];
        const unexpectedApiCalls = [];
        const requestListener = (req) => {
          const u = req.url();
          const post = req.postData() || '';
          const headersStr = JSON.stringify(req.headers() || {});
          if (
            u.includes(linkKeyB64u) ||
            post.includes(linkKeyB64u) ||
            headersStr.includes(linkKeyB64u) ||
            u.includes(netSecret) ||
            post.includes(netSecret)
          ) {
            leakedRequests.push(u);
          }
          if (u.includes('/api/') && !u.includes('/api/escrow/status') && !u.includes('/api/escrow/reveal') && !u.includes('/api/escrow/verify')) {
            unexpectedApiCalls.push(u);
          }
        };

        s21Page.on('request', requestListener);
        try {
          await s21Page.goto(withUatParam(netClaimUrl), { waitUntil: 'domcontentloaded' });
          await waitForBusy(s21Page);
          await s21Page.fill('#unlock', netPin);
          await s21Page.click('#reveal-btn');
          await waitForBusy(s21Page);

          const pw = await s21Page.textContent('#pw-display');
          if (!pw.includes(netSecret)) {
            throw new Error(`Reveal failed during zero-leak check: ${pw}`);
          }
          if (leakedRequests.length > 0) {
            throw new Error(`CRITICAL: link_key or plaintext leaked in HTTP request(s): ${leakedRequests.join(', ')}`);
          }
          if (unexpectedApiCalls.length > 0) {
            throw new Error(`Unexpected API endpoints called during recipient claim: ${unexpectedApiCalls.join(', ')}`);
          }

          const exportedLogStr = JSON.stringify(await s21Page.evaluate(() => window.__uatRecorder.exportLog()));
          if (exportedLogStr.includes(linkKeyB64u) || exportedLogStr.includes(netSecret) || exportedLogStr.includes(netPin)) {
            throw new Error('CRITICAL: Sensitive secret, PIN, or link_key leaked into __uatRecorder.exportLog()!');
          }
        } finally {
          s21Page.off('request', requestListener);
        }
      }
    );

    await testCase('UAT-SMS-01', 'Area 8: Zero-Knowledge Network Isolation', 'Split-Channel Native SMS Handoff Link Formatting', async () => {
      await s21Page.goto(`${baseUrl}/?uat=1`, { waitUntil: 'domcontentloaded' });
      await waitForBusy(s21Page);
      await s21Page.fill('#secret', 'SMSFormatSecretPayload');
      const smsPin = 'sms-out-of-band-91';
      await s21Page.fill('#pin', smsPin);
      await s21Page.click('#seal-btn');
      await waitForBusy(s21Page);

      const smsCheck = await s21Page.evaluate(() => {
        const a = document.querySelector('a.btn-sms');
        const prov = Array.from(document.querySelectorAll('#result a')).find((el) =>
          (el.textContent || '').includes('Provenance')
        );
        return {
          smsHref: a ? a.getAttribute('href') : null,
          provHref: prov ? prov.getAttribute('href') : null,
        };
      });

      if (!smsCheck.smsHref || (!smsCheck.smsHref.startsWith('sms:?body=') && !smsCheck.smsHref.startsWith('sms:?&body='))) {
        throw new Error(`SMS link invalid: "${smsCheck.smsHref}"`);
      }

      const encodedBody = smsCheck.smsHref.replace(/^sms:\?&?body=/, '');
      const decoded = decodeURIComponent(encodedBody);
      if (!decoded.includes('BitBop One-Time Secret:')) {
        throw new Error(`SMS body missing title: "${decoded}"`);
      }
      if (!/\?escrow_id=[^#\s]+#[A-Za-z0-9_-]{43}/.test(decoded)) {
        throw new Error(`SMS body missing claim link with #43-char link_key fragment: "${decoded}"`);
      }
      if (!decoded.includes('Share PIN separately')) {
        throw new Error(`SMS body missing split-channel PIN instruction: "${decoded}"`);
      }
      if (decoded.includes(smsPin)) {
        throw new Error(`CRITICAL: Out-of-band PIN was leaked inside SMS body: "${decoded}"`);
      }
      if (!smsCheck.provHref || !smsCheck.provHref.startsWith('https://www.bitbop.dev/provenance?')) {
        throw new Error(`Provenance link missing from seal result card: "${smsCheck.provHref}"`);
      }
    });

    const durationMs = Date.now() - suiteStartTime;
    const passed = results.filter((r) => r.status === 'PASS').length;
    const failed = results.filter((r) => r.status === 'FAIL').length;

    const report = {
      suite: 'SecretSender Deterministic S21 UAT (Client Envelope v2)',
      mode: USE_ADB ? 'adb-physical-s21' : 'local-emulated-s21-412x915',
      device: USE_ADB
        ? {
            serial: S21_SERIAL,
            model: 'SM_G998B',
            viewport: { width: 412, height: 915 },
          }
        : {
            emulated: true,
            profile: 'Samsung Galaxy S21 Ultra (Playwright Headless Chrome)',
            viewport: { width: 412, height: 915 },
          },
      completedAt: new Date().toISOString(),
      durationMs,
      summary: {
        total: results.length,
        passed,
        failed,
      },
      results,
    };

    const reportPath = path.join(OUTPUT_DIR, 'deterministic-s21-report.json');
    fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

    log('\n================================================================');
    log(` DETERMINISTIC S21 SUMMARY: ${passed}/${results.length} PASSED (${failed} failed, ${durationMs}ms)`);
    log(` Report written to: ${reportPath}`);
    log('================================================================\n');

    process.exitCode = failed > 0 ? 1 : 0;
  } finally {
    if (s21Context && !USE_ADB) {
      await s21Context.close().catch(() => {});
    }
    if (s21Browser) {
      await s21Browser.close().catch(() => {});
    }
    if (desktopBrowser) {
      await desktopBrowser.close().catch(() => {});
    }
    if (localEnv) {
      await localEnv.cleanup().catch(() => {});
    }
  }
}

main().catch((err) => {
  log(`FATAL SUITE ERROR: ${err.message}`);
  process.exit(1);
});
