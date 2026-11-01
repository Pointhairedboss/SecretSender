/**
 * SecretSender: Model-Driven Web UAT Harness (Client Envelope v2)
 *
 * Modes:
 *   - Default (Model-Driven): Requires a live OpenAI-compatible LLM endpoint at
 *     UAT_LLM_URL (or driverLlm.endpoint in config/uat.config.json). Fails fast with
 *     exit code 1 before launching Playwright/ADB if the LLM endpoint is unreachable.
 *   - Explicit Deterministic Fallback (--deterministic-fallback): Executes deterministic
 *     Client Envelope v2 persona policies and explicitly tags console & JSON reports as
 *     [DETERMINISTIC FALLBACK — NOT MODEL-DRIVEN].
 *
 * Usage:
 *   node scripts/run_model_uat.mjs --config config/uat.config.json
 *   node scripts/run_model_uat.mjs --config config/uat.config.json --persona happy-path
 *   node scripts/run_model_uat.mjs --deterministic-fallback
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { chromium } from 'playwright';
import { setupTestEnvironment, launchTestBrowser } from '../tests/e2e/harness.mjs';

function parseArg(flag, fallback) {
  const idx = process.argv.indexOf(flag);
  if (idx >= 0 && idx + 1 < process.argv.length && !process.argv[idx + 1].startsWith('--')) {
    return process.argv[idx + 1];
  }
  return fallback;
}

function redactFragmentUrl(urlStr) {
  if (!urlStr || typeof urlStr !== 'string') return urlStr;
  const hashIdx = urlStr.indexOf('#');
  return hashIdx >= 0 ? `${urlStr.slice(0, hashIdx)}#REDACTED_LINK_KEY` : urlStr;
}

function withUatParam(urlStr) {
  const u = new URL(urlStr);
  u.searchParams.set('uat', '1');
  return u.toString();
}

async function isServerHealthy(baseUrl) {
  try {
    const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false;
  }
}

async function verifyLlmEndpointReachable(llmCfg) {
  const endpoint = process.env.UAT_LLM_URL || llmCfg?.endpoint || 'http://localhost:8084/v1/chat/completions';
  const apiKeyEnv = llmCfg?.apiKeyEnv || 'UAT_LLM_API_KEY';
  const apiKey = process.env[apiKeyEnv] || '';
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  let res;
  try {
    res = await fetch(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        model: llmCfg?.model || 'model',
        messages: [{ role: 'user', content: 'Return JSON: {"ready":true}' }],
        max_tokens: 16,
        temperature: 0,
      }),
      signal: AbortSignal.timeout(4000),
    });
  } catch (err) {
    const reason = err?.cause?.code || err?.message || String(err);
    throw new Error(
      `Model-driven UAT requires a reachable LLM endpoint at ${endpoint} (${reason}). ` +
        `Start the LLM server (or set UAT_LLM_URL) or pass --deterministic-fallback explicitly.`
    );
  }

  if (!res.ok) {
    throw new Error(
      `Model-driven UAT LLM endpoint ${endpoint} returned HTTP ${res.status}. ` +
        `Configure a working LLM server or pass --deterministic-fallback explicitly.`
    );
  }

  return endpoint;
}

function setupAdbTunnels(serial, cdpPort, reversePorts, keepScreenOn) {
  console.log(`[ADB] Setting up USB tunnels for ${serial} (CDP=${cdpPort}, reverse=${reversePorts.join(',')})...`);
  for (const port of reversePorts) {
    execSync(`adb -s ${serial} reverse tcp:${port} tcp:${port}`, { stdio: 'inherit' });
  }
  execSync(`adb -s ${serial} forward tcp:${cdpPort} localabstract:chrome_devtools_remote`, { stdio: 'inherit' });
  if (keepScreenOn) {
    try {
      execSync(`adb -s ${serial} shell svc power stayon usb`, { stdio: 'ignore' });
      execSync(`adb -s ${serial} shell input keyevent KEYCODE_WAKEUP`, { stdio: 'ignore' });
      execSync(`adb -s ${serial} shell wm dismiss-keyguard`, { stdio: 'ignore' });
    } catch {}
  }
}

async function waitForAppIdle(page, pollMs = 150, maxWaitMs = 15000, settleMs = 250) {
  const started = Date.now();
  while (Date.now() - started < maxWaitMs) {
    const busy = await page
      .evaluate(() => {
        const w = window;
        return typeof w.__uatBusy === 'function' ? Boolean(w.__uatBusy()) : false;
      })
      .catch(() => false);
    if (!busy) break;
    await page.waitForTimeout(pollMs);
  }
  if (settleMs > 0) await page.waitForTimeout(settleMs);
}

async function extractDomObservation(page) {
  return page.evaluate(() => {
    const w = window;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const scrollW = document.documentElement.scrollWidth;

    const isVisible = (el) => {
      const style = window.getComputedStyle(el);
      if (style.display === 'none' || style.visibility === 'hidden' || Number(style.opacity) === 0) {
        return false;
      }
      const r = el.getBoundingClientRect();
      return r.width > 2 && r.height > 2;
    };

    const uniqueSelector = (el, idx) => {
      if (el.id) return `#${CSS.escape(el.id)}`;
      const uat = el.getAttribute('data-uat') || el.getAttribute('data-testid');
      if (uat) return `[data-uat="${uat}"], [data-testid="${uat}"]`;
      const name = el.getAttribute('name');
      if (name) return `${el.tagName.toLowerCase()}[name="${name}"]`;
      const aria = el.getAttribute('aria-label');
      if (aria) return `${el.tagName.toLowerCase()}[aria-label="${aria.replace(/"/g, '\\"')}"]`;
      el.setAttribute('data-uat-idx', String(idx));
      return `[data-uat-idx="${idx}"]`;
    };

    const candidates = Array.from(
      document.querySelectorAll(
        'button, a[href], input, select, textarea, [role="button"], [role="tab"], [data-uat], .btn'
      )
    ).filter(isVisible);

    const clippedElements = [];
    const affordances = candidates.slice(0, 50).map((el, i) => {
      const index = i + 1;
      const r = el.getBoundingClientRect();
      const label = (
        el.getAttribute('aria-label') ||
        el.getAttribute('placeholder') ||
        el.innerText ||
        el.getAttribute('name') ||
        el.tagName
      )
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 80);

      if (r.right > vw + 4 || r.left < -4) {
        clippedElements.push(`${el.tagName.toLowerCase()}("${label}")`);
      }

      const isSensitiveInput = ['secret', 'pin', 'unlock', 'api-key-input'].includes(el.id);
      return {
        index,
        tag: el.tagName.toLowerCase(),
        type: el.getAttribute('type') || undefined,
        label,
        selector: uniqueSelector(el, index),
        disabled: el.disabled === true || el.getAttribute('aria-disabled') === 'true',
        hasValue: 'value' in el && typeof el.value === 'string' && el.value.trim().length > 0,
        value:
          !isSensitiveInput && 'value' in el && typeof el.value === 'string'
            ? el.value.slice(0, 60)
            : undefined,
        rect: {
          x: Math.round(r.x),
          y: Math.round(r.y),
          width: Math.round(r.width),
          height: Math.round(r.height),
        },
      };
    });

    const headings = Array.from(document.querySelectorAll('h1, h2, h3, .brand-text, #timelock-heading'))
      .filter(isVisible)
      .map((h) => h.innerText.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 8);

    const alerts = Array.from(
      document.querySelectorAll('#result, #status-banner, [role="alert"], .err, .warn, .ok')
    )
      .filter(isVisible)
      .map((a) => a.innerText.replace(/\s+/g, ' ').trim())
      .filter(Boolean)
      .slice(0, 6);

    const appState = typeof w.__uatState === 'function' ? w.__uatState() : null;
    const eventCount =
      w.__uatRecorder && typeof w.__uatRecorder.events === 'function'
        ? w.__uatRecorder.events().length
        : 0;

    return {
      url: window.location.href,
      title: document.title,
      headings,
      alerts,
      affordances,
      shareUrl: document.getElementById('share-url-box')?.textContent?.trim() || null,
      sharePin: document.getElementById('share-pin-box')?.textContent?.trim() || null,
      pinInputValue: document.getElementById('pin')?.value?.trim() || '',
      hasApiKeyLoaded: Boolean(document.getElementById('api-key-input')?.value?.trim()),
      viewportAudit: {
        viewportWidth: vw,
        viewportHeight: vh,
        scrollWidth: scrollW,
        horizontalOverflowPx: Math.max(0, scrollW - vw),
        clippedElements,
      },
      appState,
      eventCount,
    };
  });
}

async function callLiveLlmDriver(llmCfg, endpoint, persona, stepNum, history, obs) {
  const apiKeyEnv = llmCfg?.apiKeyEnv || 'UAT_LLM_API_KEY';
  const apiKey = process.env[apiKeyEnv] || '';
  const headers = { 'Content-Type': 'application/json' };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

  const systemPrompt = [
    `You are an autonomous UAT agent testing SecretSender (Client Envelope v2) as persona "${persona.name}".`,
    `Goal: ${persona.goal}`,
    ...(persona.instructions || []),
    `Output ONLY valid JSON matching this schema:`,
    `{ "thought": "short reasoning", "action": "click"|"type"|"navigate"|"done", "selector": "<css selector>", "text": "<text>", "url": "<full url>", "expectedOutcome": "<outcome>" }`,
  ].join('\n');

  const userPrompt = [
    `Step ${stepNum}/${persona.maxSteps}`,
    `URL: ${obs.url}`,
    `Headings: ${JSON.stringify(obs.headings)}`,
    `Alerts: ${JSON.stringify(obs.alerts)}`,
    `ShareURL: ${JSON.stringify(obs.shareUrl)}`,
    `SharePIN: ${JSON.stringify(obs.sharePin)}`,
    `AppState: ${JSON.stringify(obs.appState)}`,
    `History: ${JSON.stringify(history.slice(-5))}`,
    `Controls: ${JSON.stringify(obs.affordances.map((a) => `[${a.index}] <${a.tag}> "${a.label}" (${a.selector}, disabled=${a.disabled}, hasValue=${a.hasValue})`))}`,
  ].join('\n');

  const res = await fetch(endpoint, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: llmCfg?.model || 'model',
      temperature: llmCfg?.temperature ?? 0.2,
      max_tokens: llmCfg?.maxTokens ?? 512,
      messages: [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    }),
    signal: AbortSignal.timeout(llmCfg?.timeoutMs || 15000),
  });

  if (!res.ok) {
    throw new Error(`LLM driver HTTP ${res.status} on step ${stepNum}`);
  }
  const data = await res.json();
  const content = data?.choices?.[0]?.message?.content || '';
  const match = content.match(/\{[\s\S]*\}/);
  if (!match) {
    throw new Error(`LLM driver did not return valid JSON on step ${stepNum}: ${content.slice(0, 180)}`);
  }
  return JSON.parse(match[0]);
}

function decideDeterministicFallbackAction(persona, obs, sharedMemory, builderApiKey) {
  const { id } = persona;
  const isClaim = obs.url.includes('escrow_id=');
  const appState = obs.appState || {};

  // 1. HAPPY PATH PERSONA
  if (id === 'happy-path') {
    if (!isClaim) {
      if (!obs.hasApiKeyLoaded) {
        if (builderApiKey) {
          return {
            thought: 'Load BitBop API key into #api-key-input',
            action: 'type',
            selector: '#api-key-input',
            text: builderApiKey,
            expectedOutcome: 'Sender API key loaded',
          };
        }
        return {
          thought: 'Mint self-service Free Trial key via ML-KEM-768',
          action: 'click',
          selector: '#mint-free-key-btn',
          expectedOutcome: 'Free Trial key minted',
        };
      }
      if (!sharedMemory.secretTyped) {
        sharedMemory.secretTyped = true;
        return {
          thought: 'Enter secure password into #secret field',
          action: 'type',
          selector: '#secret',
          text: 'HappyPathQuantumSecret99',
          expectedOutcome: 'Secret input populated',
        };
      }
      if (!obs.pinInputValue) {
        return {
          thought: 'Click Generate 8-Char PIN button to populate mandatory PIN',
          action: 'click',
          selector: '#gen-pin-btn',
          expectedOutcome: '8-char hex PIN generated',
        };
      }
      if (!obs.shareUrl) {
        return {
          thought: 'Click Seal & Create Share Link button to seal Client Envelope v2',
          action: 'click',
          selector: '#seal-btn',
          expectedOutcome: 'Secret sealed and claim URL with #link_key rendered',
        };
      }
      sharedMemory.pin = obs.sharePin || obs.pinInputValue;
      sharedMemory.claimUrl = withUatParam(obs.shareUrl);
      return {
        thought: 'Navigate to Claim URL preserving #link_key fragment',
        action: 'navigate',
        url: sharedMemory.claimUrl,
        expectedOutcome: 'Claim view loaded with fragment key scrubbed into sessionStorage',
      };
    }

    const unlockField = obs.affordances.find((a) => a.selector === '#unlock');
    if (!appState.revealed && !unlockField?.hasValue) {
      return {
        thought: 'Enter out-of-band Unlock Key / PIN into #unlock',
        action: 'type',
        selector: '#unlock',
        text: sharedMemory.pin,
        expectedOutcome: 'Unlock Key populated',
      };
    }
    if (!appState.revealed) {
      return {
        thought: 'Click Reveal / Decrypt to decapsulate ML-KEM-768, verify ML-DSA-44, and decrypt Client Envelope v2',
        action: 'click',
        selector: '#reveal-btn',
        expectedOutcome: 'Plaintext secret rendered in DOM',
      };
    }
    return {
      thought: 'Plaintext secret revealed and verified with pinned ML-DSA-44.',
      action: 'done',
      expectedOutcome: 'Happy path finished',
    };
  }

  // 2. ADVERSARIAL VALIDATION PERSONA
  if (id === 'adversarial-validation') {
    if (!isClaim) {
      if (!sharedMemory.testedEmptyRefusal) {
        sharedMemory.testedEmptyRefusal = true;
        return {
          thought: 'Click Seal button with empty secret to verify client refusal and zero network traffic',
          action: 'click',
          selector: '#seal-btn',
          expectedOutcome: 'Validation banner shown with 0 network calls',
        };
      }
      if (!obs.hasApiKeyLoaded) {
        if (builderApiKey) {
          return {
            thought: 'Load BitBop API key into #api-key-input',
            action: 'type',
            selector: '#api-key-input',
            text: builderApiKey,
            expectedOutcome: 'API key populated',
          };
        }
        return {
          thought: 'Mint Free Trial key via #mint-free-key-btn',
          action: 'click',
          selector: '#mint-free-key-btn',
          expectedOutcome: 'Free Trial key minted',
        };
      }
      if (!sharedMemory.advSecretTyped) {
        sharedMemory.advSecretTyped = true;
        return {
          thought: 'Enter valid secret for adversarial PIN/burn testing',
          action: 'type',
          selector: '#secret',
          text: 'AdversarialTestPassword1',
          expectedOutcome: 'Secret populated',
        };
      }
      if (!obs.pinInputValue) {
        return {
          thought: 'Enter custom 4-64 char PIN',
          action: 'type',
          selector: '#pin',
          text: 'adv-pin-777',
          expectedOutcome: 'PIN populated',
        };
      }
      if (!obs.shareUrl) {
        return {
          thought: 'Seal valid Client Envelope v2',
          action: 'click',
          selector: '#seal-btn',
          expectedOutcome: 'Confirmation card rendered',
        };
      }
      sharedMemory.advPin = 'adv-pin-777';
      sharedMemory.advClaimUrl = withUatParam(obs.shareUrl);
      return {
        thought: 'Navigate to Claim URL with #link_key to test wrong PIN non-burn',
        action: 'navigate',
        url: sharedMemory.advClaimUrl,
        expectedOutcome: 'Claim view loaded',
      };
    }

    if (!sharedMemory.wrongPinTyped) {
      sharedMemory.wrongPinTyped = true;
      return {
        thought: 'Enter incorrect PIN to test HTTP 403 non-burn preservation',
        action: 'type',
        selector: '#unlock',
        text: 'wrong-pin-000',
        expectedOutcome: 'Wrong PIN entered',
      };
    }
    if (!sharedMemory.wrongPinSubmitted) {
      sharedMemory.wrongPinSubmitted = true;
      return {
        thought: 'Submit wrong PIN and verify secret is NOT burned (HTTP 403)',
        action: 'click',
        selector: '#reveal-btn',
        expectedOutcome: '403 non-burn warning banner',
      };
    }
    if (!sharedMemory.rightPinTyped) {
      sharedMemory.rightPinTyped = true;
      return {
        thought: 'Enter genuine PIN after 403 non-burn',
        action: 'type',
        selector: '#unlock',
        text: sharedMemory.advPin,
        expectedOutcome: 'Genuine PIN entered',
      };
    }
    if (!sharedMemory.revealedOnce) {
      sharedMemory.revealedOnce = true;
      return {
        thought: 'Reveal secret with genuine PIN',
        action: 'click',
        selector: '#reveal-btn',
        expectedOutcome: 'Secret revealed and burned',
      };
    }
    if (!sharedMemory.reloadedBurnedUrl) {
      if (!appState.revealed) {
        throw new Error('Expected appState.revealed === true after valid PIN reveal');
      }
      sharedMemory.reloadedBurnedUrl = true;
      return {
        thought: 'Reload Claim URL to verify HTTP 409 burned state on status probe',
        action: 'navigate',
        url: sharedMemory.advClaimUrl,
        expectedOutcome: '409 burned warning displayed and #reveal-btn disabled',
      };
    }
    if (!appState.burned) {
      throw new Error('Expected appState.burned === true on reloaded Claim URL');
    }
    return {
      thought: 'Adversarial validation complete (empty refusal, 403 non-burn, valid reveal, 409 burn).',
      action: 'done',
      expectedOutcome: 'Edge cases verified',
    };
  }

  // 3. MOBILE UX PERSONA
  if (id === 'mobile-ux') {
    if (!obs.hasApiKeyLoaded) {
      if (builderApiKey) {
        return {
          thought: 'Load BitBop API key into #api-key-input',
          action: 'type',
          selector: '#api-key-input',
          text: builderApiKey,
          expectedOutcome: 'API key loaded',
        };
      }
      return {
        thought: 'Mint Free Trial key via #mint-free-key-btn',
        action: 'click',
        selector: '#mint-free-key-btn',
        expectedOutcome: 'Free Trial key minted',
      };
    }
    if (!sharedMemory.preset30s) {
      sharedMemory.preset30s = true;
      return {
        thought: 'Touch +30s (Demo) embargo preset button',
        action: 'click',
        selector: 'button.preset-btn[data-sec="30"]',
        expectedOutcome: '+30s preset active',
      };
    }
    if (!sharedMemory.preset1h) {
      sharedMemory.preset1h = true;
      return {
        thought: 'Touch +1h embargo preset button',
        action: 'click',
        selector: 'button.preset-btn[data-sec="3600"]',
        expectedOutcome: '+1h preset active',
      };
    }
    if (!sharedMemory.presetImmediate) {
      sharedMemory.presetImmediate = true;
      return {
        thought: 'Touch Immediate preset button to clear embargo',
        action: 'click',
        selector: 'button.preset-btn[data-sec="0"]',
        expectedOutcome: 'Immediate preset active',
      };
    }
    if (!sharedMemory.mobileSecretTyped) {
      sharedMemory.mobileSecretTyped = true;
      return {
        thought: 'Fill #secret input on mobile viewport',
        action: 'type',
        selector: '#secret',
        text: 'MobileGalaxyS21SecretKey',
        expectedOutcome: 'Secret populated',
      };
    }
    if (!obs.pinInputValue) {
      return {
        thought: 'Fill mandatory 4-64 char PIN on mobile viewport',
        action: 'type',
        selector: '#pin',
        text: 's21-pin-412',
        expectedOutcome: 'PIN populated',
      };
    }
    if (!obs.shareUrl) {
      return {
        thought: 'Click Seal & Create Share Link CTA',
        action: 'click',
        selector: '#seal-btn',
        expectedOutcome: 'Secret sealed with scannable QR SVG',
      };
    }
    if (!sharedMemory.copiedClaimLink) {
      sharedMemory.copiedClaimLink = true;
      return {
        thought: 'Click Copy Claim Link button to test mobile clipboard interaction',
        action: 'click',
        selector: '#copy-link-btn',
        expectedOutcome: 'Claim link copied cleanly',
      };
    }
    return {
      thought: 'Mobile UX viewport exploration complete with 0px horizontal overflow.',
      action: 'done',
      expectedOutcome: 'Mobile UX verified',
    };
  }

  return { thought: 'No more actions planned', action: 'done', expectedOutcome: 'Finished' };
}

async function runPersona(persona, cfg, context, options) {
  const { allowFallback, llmEndpoint, activeBaseUrl, builderApiKey } = options;
  const modeBanner = allowFallback
    ? '[DETERMINISTIC FALLBACK — NOT MODEL-DRIVEN]'
    : `[MODEL-DRIVEN: ${llmEndpoint}]`;

  console.log(`\n================================================================`);
  console.log(` ${modeBanner}`);
  console.log(` Starting UAT Persona: "${persona.name}" (${persona.id})`);
  console.log(`================================================================`);

  const outDir = path.resolve(cfg.outputDir || 'logs/uat');
  const shotsDir = path.join(outDir, 'screenshots', persona.id);
  fs.mkdirSync(shotsDir, { recursive: true });

  const pages = context.pages();
  const page = pages.length > 0 ? pages[pages.length - 1] : await context.newPage();

  const syncCfg = cfg.synchronization || {};
  const startUrl = new URL(persona.startPath || '/?uat=1', activeBaseUrl).toString();

  await page.goto(startUrl, { waitUntil: 'domcontentloaded' });
  await waitForAppIdle(page, syncCfg.pollIntervalMs, syncCfg.maxBusyWaitMs, syncCfg.settleDelayMs);

  const history = [];
  const stepLogs = [];
  const sharedMemory = {};
  let completedWithDone = false;

  for (let step = 1; step <= (persona.maxSteps || 15); step++) {
    const obsBefore = await extractDomObservation(page);
    const shotFile = `step-${String(step).padStart(2, '0')}.png`;
    const shotPath = path.join(shotsDir, shotFile);
    await page.screenshot({ path: shotPath });

    const decision = allowFallback
      ? decideDeterministicFallbackAction(persona, obsBefore, sharedMemory, builderApiKey)
      : await callLiveLlmDriver(cfg.driverLlm, llmEndpoint, persona, step, history, obsBefore);

    const safeTargetDisplay = decision.selector || redactFragmentUrl(decision.url) || '';
    console.log(`[Step ${step}] action=${decision.action} ${safeTargetDisplay} — "${decision.thought}"`);

    const sanitizedDecision = {
      ...decision,
      url: decision.url ? redactFragmentUrl(decision.url) : undefined,
      text:
        decision.text && ['#secret', '#pin', '#unlock', '#api-key-input'].includes(decision.selector)
          ? '[REDACTED]'
          : decision.text,
    };

    if (decision.action === 'done') {
      completedWithDone = true;
      stepLogs.push({
        step,
        decision: sanitizedDecision,
        actionResult: 'ok',
        deadClickWarning: false,
        viewportAudit: obsBefore.viewportAudit,
        screenshot: `logs/uat/screenshots/${persona.id}/${shotFile}`,
      });
      break;
    }

    let actionResult = 'ok';
    let actionError = undefined;

    try {
      if (decision.action === 'click') {
        if (!decision.selector) throw new Error('No selector provided for click action');
        await page.locator(decision.selector).first().click({ timeout: 6000 });
      } else if (decision.action === 'type') {
        if (!decision.selector) throw new Error('No selector provided for type action');
        await page.locator(decision.selector).first().fill(decision.text || '', { timeout: 6000 });
      } else if (decision.action === 'navigate') {
        if (!decision.url) throw new Error('No url provided for navigate action');
        await page.goto(decision.url, { waitUntil: 'domcontentloaded' });
      } else {
        throw new Error(`Unsupported action "${decision.action}"`);
      }
    } catch (err) {
      actionResult = 'error';
      actionError = String(err?.message || err);
      console.warn(`  [Action Error] ${actionError}`);
    }

    await waitForAppIdle(page, syncCfg.pollIntervalMs, syncCfg.maxBusyWaitMs, syncCfg.settleDelayMs);

    const delta = await page.evaluate((sinceIdx) => {
      const w = window;
      const newEvents =
        w.__uatRecorder && typeof w.__uatRecorder.events === 'function'
          ? w.__uatRecorder.events(sinceIdx)
          : [];
      const stateAfter = typeof w.__uatState === 'function' ? w.__uatState() : null;
      return { newEvents, stateAfter };
    }, obsBefore.eventCount);

    const deadClickWarning =
      actionResult === 'ok' &&
      decision.action === 'click' &&
      delta.newEvents.length === 0 &&
      JSON.stringify(obsBefore.appState) === JSON.stringify(delta.stateAfter);

    history.push(`Step ${step}: ${decision.action} ${safeTargetDisplay} -> ${actionResult}`);

    stepLogs.push({
      step,
      decision: sanitizedDecision,
      actionResult,
      actionError,
      deadClickWarning,
      viewportAudit: obsBefore.viewportAudit,
      stateBefore: obsBefore.appState,
      stateAfter: delta.stateAfter,
      newEvents: delta.newEvents,
      screenshot: `logs/uat/screenshots/${persona.id}/${shotFile}`,
    });

    if (actionResult === 'error') {
      throw new Error(`Persona ${persona.id} failed on step ${step}: ${actionError}`);
    }
  }

  if (!completedWithDone) {
    throw new Error(`Persona ${persona.id} exhausted maxSteps (${persona.maxSteps}) without reaching 'done'`);
  }

  const flightExport = await page.evaluate(() => {
    const w = window;
    return w.__uatRecorder && typeof w.__uatRecorder.exportLog === 'function'
      ? w.__uatRecorder.exportLog()
      : null;
  });

  const deadClicks = stepLogs.filter((s) => s.deadClickWarning).map((s) => s.step);
  const maxOverflow = cfg.thresholds?.maxHorizontalOverflowPx ?? 0;
  const viewportOverflowSteps = stepLogs
    .filter((s) => (s.viewportAudit?.horizontalOverflowPx ?? 0) > maxOverflow)
    .map((s) => s.step);

  const report = {
    persona: persona.id,
    executionMode: allowFallback ? 'deterministic-fallback' : 'model-driven',
    modelDriven: !allowFallback,
    llmEndpoint: allowFallback ? null : llmEndpoint,
    completedAt: new Date().toISOString(),
    stepsExecuted: stepLogs.length,
    deadClicks,
    viewportOverflowSteps,
    steps: stepLogs,
    flightRecorder: flightExport,
  };

  const reportFile = path.join(outDir, `uat-report-${persona.id}.json`);
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));

  console.log(`[Report] Saved: ${reportFile}`);
  console.log(`[Summary] Mode: ${report.executionMode}, Steps: ${stepLogs.length}, Dead Clicks: ${deadClicks.length}, Overflows: ${viewportOverflowSteps.length}`);

  if (deadClicks.length > 0) {
    throw new Error(`Detected ${deadClicks.length} dead clicks in persona ${persona.id}`);
  }
  if (viewportOverflowSteps.length > 0) {
    throw new Error(`Detected horizontal overflow at steps: ${viewportOverflowSteps.join(', ')}`);
  }
  return report;
}

async function main() {
  const configPath = path.resolve(parseArg('--config', 'config/uat.config.json'));
  const targetPersona = parseArg('--persona', null);
  const allowFallback = process.argv.includes('--deterministic-fallback');
  const useAdb = process.argv.includes('--adb') || process.env.ADB_ENABLED === '1';

  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));

  // Fail-fast BEFORE launching ADB or Playwright if LLM endpoint is unreachable and --deterministic-fallback was NOT passed
  let llmEndpoint = null;
  if (!allowFallback) {
    llmEndpoint = await verifyLlmEndpointReachable(cfg.driverLlm);
  } else {
    console.log('================================================================');
    console.log(' [DETERMINISTIC FALLBACK — NOT MODEL-DRIVEN]');
    console.log(' Running deterministic persona fallback (--deterministic-fallback).');
    console.log('================================================================');
  }

  let localEnv = null;
  let activeBaseUrl = (process.env.BASE_URL || cfg.baseUrl || 'http://localhost:5179').replace(/\/+$/, '');
  if (!process.env.BASE_URL && !(await isServerHealthy(activeBaseUrl))) {
    console.log('[Harness] No running server on configured baseUrl; starting live SecretSender + BitBop Coordinator...');
    localEnv = await setupTestEnvironment();
    activeBaseUrl = `http://127.0.0.1:${localEnv.appPort}`;
  }

  let browser = null;
  let context = null;

  try {
    const adbCfg = cfg.adbDevice || {};
    if (useAdb) {
      const appPort = Number(new URL(activeBaseUrl).port || 5179);
      setupAdbTunnels(
        adbCfg.serial || 'R5CR60QL05P',
        adbCfg.cdpPort || 9222,
        [appPort],
        adbCfg.keepScreenOn !== false
      );
      await new Promise((r) => setTimeout(r, 1000));
      console.log(`Connecting Playwright over CDP to http://127.0.0.1:${adbCfg.cdpPort || 9222}...`);
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${adbCfg.cdpPort || 9222}`);
      context = browser.contexts()[0] || (await browser.newContext({ ignoreHTTPSErrors: true }));
      if (localEnv) {
        await context.addInitScript((pubKeyB64) => {
          window.__BITBOP_LOOPBACK_TEST_PUBKEY_B64 = pubKeyB64;
        }, localEnv.releasePublicKeyB64);
      }
    } else {
      browser = await launchTestBrowser();
      const s21Cfg = cfg.viewports?.s21 || { width: 412, height: 915, isMobile: true, hasTouch: true };
      const ctxOptions = {
        viewport: { width: s21Cfg.width || 412, height: s21Cfg.height || 915 },
        isMobile: Boolean(s21Cfg.isMobile ?? true),
        hasTouch: Boolean(s21Cfg.hasTouch ?? true),
      };
      context = localEnv
        ? await localEnv.createBrowserContext(browser, ctxOptions)
        : await browser.newContext(ctxOptions);
    }

    context.on('page', (p) => {
      p.on('dialog', (d) => d.accept().catch(() => {}));
    });
    for (const p of context.pages()) {
      p.on('dialog', (d) => d.accept().catch(() => {}));
    }

    const personasToRun = targetPersona
      ? cfg.personas.filter((p) => p.id === targetPersona)
      : cfg.personas;

    if (personasToRun.length === 0) {
      throw new Error(`No matching persona found for "${targetPersona}"`);
    }

    const builderApiKey = process.env.BITBOP_API_KEY || (localEnv ? localEnv.senderApiKey : '');

    for (const persona of personasToRun) {
      await runPersona(persona, cfg, context, {
        allowFallback,
        llmEndpoint,
        activeBaseUrl,
        builderApiKey,
      });
    }

    console.log('\n================================================================');
    if (allowFallback) {
      console.log(' [DETERMINISTIC FALLBACK — NOT MODEL-DRIVEN]');
      console.log(' ALL FALLBACK UAT PERSONAS PASSED WITH 0 DEAD CLICKS & 0 OVERFLOWS');
    } else {
      console.log(' ALL MODEL-DRIVEN UAT PERSONAS PASSED WITH 0 DEAD CLICKS & 0 OVERFLOWS');
    }
    console.log('================================================================\n');

    process.exitCode = 0;
  } finally {
    if (context && !useAdb) {
      await context.close().catch(() => {});
    }
    if (browser) {
      await browser.close().catch(() => {});
    }
    if (localEnv) {
      await localEnv.cleanup().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error(`[FATAL] ${err?.message || err}`);
  process.exit(1);
});
