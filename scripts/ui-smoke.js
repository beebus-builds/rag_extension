/**
 * UI smoke test: boots the server with a throwaway data dir, opens the IDE in
 * headless Chrome, opens a project, opens a file, types in the editor, and
 * saves screenshots to data/. Fails on any browser console/page error.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.UI_PORT || 4397);
const CDP_PORT = Number(process.env.UI_CDP_PORT || 9397);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ds-ide-ui-'));
const projectDir = path.join(tmp, 'demo-project');
await fsp.mkdir(path.join(projectDir, 'src'), { recursive: true });
await fsp.writeFile(path.join(projectDir, 'src', 'app.js'), 'export function greet(name) {\n  return `Hello ${name}`;\n}\n');
await fsp.writeFile(path.join(projectDir, 'src', 'styles.css'), 'body { color: #333; }\n');
await fsp.writeFile(path.join(projectDir, 'package.json'), '{\n  "name": "demo-project"\n}\n');
await fsp.writeFile(path.join(projectDir, 'README.md'), '# Demo project\n');

const server = spawn(process.execPath, ['server.js'], {
  cwd: APP_DIR,
  env: {
    ...process.env,
    PORT: String(PORT),
    DEEPSEEK_CDP_PORT: String(CDP_PORT),
    APP_DATA_DIR: path.join(tmp, 'data'),
    CHROME_PROFILE_DIR: path.join(tmp, 'profile'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let log = '';
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

let browser;
let code = 0;
try {
  const start = Date.now();
  for (;;) {
    try { if ((await fetch(BASE + '/api/state')).ok) break; } catch { /* wait */ }
    if (Date.now() - start > 20000) throw new Error('server did not start');
    await sleep(200);
  }

  const chromePath = ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'].find((p) => fs.existsSync(p));
  browser = await chromium.launch({ executablePath: chromePath, headless: true });
  const page = await browser.newPage({ viewport: { width: 1500, height: 900 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForSelector('#welcome:not([hidden])');
  const shotDir = path.join(APP_DIR, 'data');
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, 'ui-welcome.png') });

  await page.fill('#welcome-path', projectDir);
  await page.click('#welcome-open');
  await page.waitForSelector('.tree-row.file');
  const rows = await page.locator('.tree-row').allInnerTexts();
  console.log('tree rows:', rows.map((r) => r.trim().replace(/\s+/g, ' ')).join(' | '));

  // expand src and open app.js
  await page.locator('.tree-row.dir', { hasText: 'src' }).click();
  await page.locator('.tree-row.file', { hasText: 'app.js' }).click();
  await page.waitForSelector('.cm-editor');
  await page.waitForSelector('.tab.active');
  console.log('active tab:', (await page.locator('.tab.active .tab-name').innerText()).trim());
  console.log('editor path:', await page.locator('#editor-path').innerText());

  // type in the editor -> dirty indicator appears, then Ctrl+S saves
  await page.click('.cm-content');
  await page.waitForTimeout(200);
  await page.keyboard.press('Control+End');
  await page.keyboard.type('\n// edited in UI smoke test');
  await page.waitForTimeout(300);
  console.log('dirty text:', JSON.stringify(await page.locator('#dirty-indicator').innerText()));
  console.log('editor text:', JSON.stringify((await page.locator('.cm-content').innerText()).slice(-120)));
  await page.waitForFunction(() => document.querySelector('#dirty-indicator')?.textContent.includes('unsaved'), null, { timeout: 5000 });
  // fill the chat box with a sample prompt so the screenshot shows the full layout
  await page.fill('#chat-input', 'Add a greetAll(names) function to app.js that returns a greeting for every name.');
  await page.screenshot({ path: path.join(shotDir, 'ui-ide.png') });
  await page.keyboard.press('Control+s');
  await page.waitForFunction(() => !document.querySelector('#dirty-indicator')?.textContent.includes('unsaved'));
  const saved = await fsp.readFile(path.join(projectDir, 'src', 'app.js'), 'utf8');
  if (!saved.includes('// edited in UI smoke test')) throw new Error('Ctrl+S did not save the file');
  console.log('✓ editor edit + Ctrl+S saved to disk');

  if (errors.length) throw new Error('Browser errors:\n' + errors.join('\n'));
  console.log('UI SMOKE OK ✔  (screenshots in data/ui-*.png)');
} catch (e) {
  code = 1;
  console.error('UI SMOKE FAILED:', e?.stack || String(e));
  if (log.trim()) console.error(log.split('\n').slice(-20).join('\n'));
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  server.kill();
  await sleep(600);
  try { await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ }
  process.exit(code);
}
