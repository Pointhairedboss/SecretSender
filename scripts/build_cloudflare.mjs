import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
import { buildHtml } from './client_template.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const publicDir = path.join(rootDir, 'public');

fs.mkdirSync(publicDir, { recursive: true });

// 1. Bundle ML-KEM-768, ML-DSA-44, and ISO/IEC 18004 QR core from npm sources into mlkem.browser.js
const bundleEntry = path.join(__dirname, 'browser_bundle_entry.mjs');
const srcMlkem = path.join(rootDir, 'mlkem.browser.js');
const dstMlkem = path.join(publicDir, 'mlkem.browser.js');

esbuild.buildSync({
  entryPoints: [bundleEntry],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  legalComments: 'none',
  outfile: srcMlkem,
});

// 2. Copy bundled mlkem.browser.js into public/ for Cloudflare Static Assets
fs.copyFileSync(srcMlkem, dstMlkem);

// 3. Write static index.html from scripts/client_template.mjs buildHtml()
const htmlPath = path.join(publicDir, 'index.html');
fs.writeFileSync(htmlPath, buildHtml(), 'utf8');

console.log('[build:cf] Bundled mlkem.browser.js and wrote public/index.html + public/mlkem.browser.js');
