#!/usr/bin/env node
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const TIERS = [
  { id: 1, name: 'Tier 1: Core Feature Coverage', file: 'tier1_features.test.mjs', mode: 'tap' },
  { id: 2, name: 'Tier 2: Boundary Value Analysis & Edge Cases', file: 'tier2_boundaries.test.mjs', mode: 'tap' },
  { id: 3, name: 'Tier 3: Cross-Feature Pairwise Combinations', file: 'tier3_combinations.test.mjs', mode: 'tap' },
  { id: 4, name: 'Tier 4: Real-World & Browser QR Scenarios', file: 'tier4_scenarios.test.mjs', mode: 'tap' },
  { id: 5, name: 'Tier 5: Adversarial Security & Traversal', file: '../adversarial_challenge_m1.test.mjs', mode: 'tap' },
  { id: 6, name: 'Tier 6: Cross-Repo Live BitBop Integration', file: '../cross_repo_live_bitbop.test.mjs', mode: 'script' },
  { id: 7, name: 'Tier 7: Challenger DOM, Crypto & QR Harness', file: '../verify_m1_challenger2.mjs', mode: 'script' },
];

function parseArgs() {
  const args = process.argv.slice(2);
  let requestedTier = null;
  for (const arg of args) {
    const m = arg.match(/^--tier=(\d+)$/);
    if (m) {
      requestedTier = Number(m[1]);
    }
  }
  return { requestedTier };
}

async function runTier(tier) {
  const filePath = path.resolve(__dirname, tier.file);
  const startTime = Date.now();
  const spawnArgs = tier.mode === 'tap' ? ['--test', filePath] : [filePath];

  return new Promise((resolve) => {
    const child = spawn(process.execPath, spawnArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env,
    });

    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (d) => {
      stdout += d.toString();
    });

    child.stderr.on('data', (d) => {
      stderr += d.toString();
    });

    child.on('close', (code) => {
      const durationMs = Date.now() - startTime;
      let tests = 0;
      let pass = 0;
      let fail = 0;

      if (tier.mode === 'tap') {
        const passMatch = stdout.match(/# pass (\d+)/);
        const failMatch = stdout.match(/# fail (\d+)/);
        const cancelMatch = stdout.match(/# cancelled (\d+)/);
        const testsMatch = stdout.match(/# tests (\d+)/);

        tests = testsMatch ? Number(testsMatch[1]) : 0;
        pass = passMatch ? Number(passMatch[1]) : 0;
        const cancelled = cancelMatch ? Number(cancelMatch[1]) : 0;
        fail = (failMatch ? Number(failMatch[1]) : 0) + cancelled + (code !== 0 && !failMatch && !cancelled ? 1 : 0);
      } else {
        const chalMatch = stdout.match(/TOTAL TESTS:\s*(\d+)\s*\|\s*PASSED:\s*(\d+)\s*\|\s*FAILED:\s*(\d+)/);
        if (chalMatch) {
          tests = Number(chalMatch[1]);
          pass = Number(chalMatch[2]);
          fail = Number(chalMatch[3]);
        } else {
          const stepMatches = stdout.match(/^\d+\.\s+/gm);
          const count = stepMatches ? stepMatches.length : 1;
          tests = count;
          pass = code === 0 ? count : 0;
          fail = code === 0 ? 0 : 1;
        }
      }

      resolve({
        id: tier.id,
        name: tier.name,
        file: tier.file,
        code,
        durationMs,
        tests,
        pass,
        fail,
        stdout,
        stderr,
      });
    });
  });
}

async function main() {
  const { requestedTier } = parseArgs();
  const tiersToRun = requestedTier
    ? TIERS.filter((t) => t.id === requestedTier)
    : TIERS;

  if (tiersToRun.length === 0) {
    console.error(`Unknown tier specified: ${requestedTier}. Available: 1..7.`);
    process.exit(1);
  }

  console.log('================================================================');
  console.log('       SecretSender Zero-Mock E2E & Cross-Repo Test Runner       ');
  console.log('================================================================');
  console.log(`Execution Mode: ${requestedTier ? `Single Suite (${requestedTier})` : 'Full 7-Suite Zero-Mock Verification'}`);
  console.log(`Node Runtime  : ${process.version}`);
  console.log(`Target Suites : ${tiersToRun.map((t) => `T${t.id}`).join(', ')}`);
  console.log('----------------------------------------------------------------\n');

  const suiteStartTime = Date.now();
  const results = [];
  let totalTests = 0;
  let totalPass = 0;
  let totalFail = 0;

  for (const tier of tiersToRun) {
    process.stdout.write(`[RUNNING] ${tier.name} (${tier.file})... `);
    const res = await runTier(tier);
    results.push(res);
    totalTests += res.tests;
    totalPass += res.pass;
    totalFail += res.fail;

    if (res.code === 0 && res.fail === 0) {
      console.log(`PASS (${res.pass}/${res.tests} checks, ${res.durationMs}ms)`);
    } else {
      console.log(`FAIL (${res.fail} failed, ${res.pass} passed, exit=${res.code})`);
      if (res.stderr) console.error(res.stderr);
      if (res.stdout) console.log(res.stdout);
    }
  }

  const totalDuration = Date.now() - suiteStartTime;

  console.log('\n================================================================');
  console.log('                     TEST EXECUTION SUMMARY                     ');
  console.log('================================================================');
  for (const r of results) {
    const status = r.code === 0 && r.fail === 0 ? '✔ PASS' : '✖ FAIL';
    console.log(
      ` ${status}  [Suite ${r.id}] ${r.name.padEnd(45)} ${String(r.pass).padStart(3)}/${String(r.tests).padEnd(3)} checks (${(r.durationMs + 'ms').padStart(7)})`
    );
  }
  console.log('----------------------------------------------------------------');
  console.log(` Total Suites  : ${results.length}`);
  console.log(` Total Checks  : ${totalTests}`);
  console.log(` Passed Checks : ${totalPass}`);
  console.log(` Failed Checks : ${totalFail}`);
  console.log(` Total Time    : ${(totalDuration / 1000).toFixed(2)}s`);
  console.log('================================================================');

  if (totalFail > 0 || results.some((r) => r.code !== 0)) {
    console.error('\n✖ TEST SUITE FAILED: One or more assertions did not satisfy contract.');
    process.exit(1);
  } else {
    console.log('\n✔ TEST SUITE PASSED: 100% of zero-mock E2E & cross-repo assertions verified.');
    process.exit(0);
  }
}

main().catch((err) => {
  console.error('Fatal test runner error:', err);
  process.exit(1);
});
