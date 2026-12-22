/**
 * Desktop (Electron) end-to-end smoke test.
 *
 * Launches the real Electron app with an isolated user-data dir, attaches to it
 * over Chromium remote debugging, opens a fixture project through the IDE UI,
 * runs the full chat flow against the local mock DeepSeek page (headless Chrome
 * launched by the desktop app), applies the proposed edit and verifies the file
 * on disk. Also checks the native folder-picker bridge is exposed.
 *
 * Usage:
 *   node scripts/desktop-smoke.js                 # dev mode: electron .
 *   DESKTOP_EXE=path\to\DeepSeek IDE.exe node scripts/desktop-smoke.js
 */
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SMOKE_PORT || 4396);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT || 9396);
const DEBUG_PORT = Number(process.env.SMOKE_DEBUG_PORT || 9224);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ds-ide-desktop-'));
const projectDir = path.join(tmp, 'demo-project');
await fsp.mkdir(path.join(projectDir, 'src'), { recursive: true });
await fsp.writeFile(path.join(projectDir, 'src', 'app.js'), 'export const version = 1;\n');
await fsp.writeFile(path.join(projectDir, 'package.json'), '{\n  "name": "demo-project"\n}\n');
await fsp.writeFile(path.join(projectDir, 'README.md'), '# Demo project\n');

const env = {
  ...process.env,
  PORT: String(PORT),
  DEEPSEEK_CDP_PORT: String(CDP_PORT),
  DEEPSEEK_URL: `${BASE}/mock/deepseek-mock.html`,
  APP_DATA_DIR: path.join(tmp, 'data'),
  CHROME_PROFILE_DIR: path.join(tmp, 'profile'),
  DEEPSEEK_IDE_USER_DATA: path.join(tmp, 'userdata'),
  CHROME_HEADLESS: '1',
};
const usingPackaged = !!process.env.DESKTOP_EXE;
const exe = usingPackaged ? process.env.DESKTOP_EXE : path.join(APP_DIR, 'node_modules', 'electron', 'dist', 'electron.exe');
const args = usingPackaged
  ? [`--remote-debugging-port=${DEBUG_PORT}`]
  : [APP_DIR, `--remote-debugging-port=${DEBUG_PORT}`];

let appLog = '';
const child = spawn(exe, args, { cwd: usingPackaged ? path.dirname(exe) : APP_DIR, env, stdio: ['ignore', 'pipe', 'pipe'] });
child.stdout.on('data', (d) => { appLog += d; });
child.stderr.on('data', (d) => { appLog += d; });

let browser = null;
let exitCode = 0;
try {
  // Wait for the Electron window's DevTools endpoint, then find the IDE page.
  let version = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 30000) {
    try {
      const r = await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/version`);
      if (r.ok) { version = await r.json(); break; }
    } catch { /* not up yet */ }
    await sleep(300);
  }
  if (!version) throw new Error('Electron DevTools endpoint did not come up');
  console.log('electron:', version.Browser);

  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    const targets = await (await fetch(`http://127.0.0.1:${DEBUG_PORT}/json/list`)).json();
    const t = targets.find((x) => x.type === 'page' && /^http:\/\/127\.0\.0\.1:/.test(x.url));
    if (t) {
      browser = await chromium.connectOverCDP(`http://127.0.0.1:${DEBUG_PORT}`);
      page = browser.contexts().flatMap((c) => c.pages()).find((p) => p.url().startsWith(BASE)) || null;
    }
    if (!page) await sleep(300);
  }
  if (!page) throw new Error('IDE page not found in Electron window');
  console.log('window title:', await page.title());

  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });

  await page.waitForSelector('#welcome:not([hidden])', { timeout: 15000 });
  const browse = await page.evaluate(() => ({
    desktop: !!window.deepseekDesktop?.isDesktop,
    browseHidden: document.getElementById('welcome-browse').hidden,
  }));
  if (!browse.desktop || browse.browseHidden) throw new Error('Desktop folder-picker bridge missing: ' + JSON.stringify(browse));
  console.log('✓ desktop window loads IDE + native folder-picker bridge exposed');

  const shotDir = path.join(APP_DIR, 'data');
  fs.mkdirSync(shotDir, { recursive: true });
  await page.screenshot({ path: path.join(shotDir, 'desktop-welcome.png') });

  await page.fill('#welcome-path', projectDir);
  await page.click('#welcome-open');
  await page.waitForSelector('.tree-row.file');
  await page.locator('.tree-row.dir', { hasText: 'src' }).click();
  await page.locator('.tree-row.file', { hasText: 'app.js' }).click();
  await page.waitForSelector('.tab.active .tab-name');
  await page.waitForSelector('.cm-editor');
  if ((await page.locator('#editor-path').innerText()).trim() !== 'src/app.js') throw new Error('editor did not open src/app.js');
  console.log('✓ opened project + file in embedded CodeMirror editor');

  // Launch the app's headless Chrome against the local mock DeepSeek page.
  await page.click('#open-browser-btn');
  await page.waitForFunction(() => document.querySelector('#status-dot')?.classList.contains('ok'), null, { timeout: 90000 });
  console.log('✓ desktop app launched Chrome via CDP and connected to DeepSeek (mock)');

  // Full chat round trip through the desktop UI.
  await page.fill('#chat-input', 'MOCK-EDIT src/app.js :: export const version = 42;');
  await page.click('#send-btn');
  await page.waitForSelector('.pending:not([hidden]) .edit-card', { timeout: 90000 });
  await page.waitForFunction(() => !document.querySelector('#send-btn')?.disabled, null, { timeout: 30000 });
  const cardPath = (await page.locator('.edit-card .edit-path').first().innerText()).trim();
  if (cardPath !== 'src/app.js') throw new Error('unexpected proposed file: ' + cardPath);
  const hasDiff = await page.locator('.edit-card .dline.add').count();
  if (!hasDiff) throw new Error('diff preview missing added lines');
  console.log('✓ chat reply parsed into proposed change with diff preview');

  await page.screenshot({ path: path.join(shotDir, 'desktop-chat.png') });

  await page.click('[data-action="apply-all"]');
  await page.waitForSelector('#pending[hidden]', { state: 'attached' });
  await page.waitForFunction(() => !document.querySelector('.toast')?.hidden && /Applied/.test(document.querySelector('.toast')?.textContent || ''), null, { timeout: 15000 });
  const disk = await fsp.readFile(path.join(projectDir, 'src', 'app.js'), 'utf8');
  if (disk !== 'export const version = 42;\n') throw new Error('applied content mismatch: ' + JSON.stringify(disk));
  const backupRoot = path.join(tmp, 'data', 'backups');
  let backupFiles = [];
  const walk = async (dir) => {
    for (const ent of await fsp.readdir(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) await walk(p); else backupFiles.push(p);
    }
  };
  await walk(backupRoot);
  if (!backupFiles.some((f) => f.endsWith('app.js'))) throw new Error('backup of overwritten file missing');
  console.log('✓ Apply wrote src/app.js and created a backup of the old version');

  if (errors.length) throw new Error('Renderer errors:\n' + errors.join('\n'));
  console.log('\nDESKTOP SMOKE OK ✔');
} catch (e) {
  exitCode = 1;
  console.error('\nDESKTOP SMOKE FAILED:', e?.stack || String(e));
  if (appLog.trim()) console.error('\n--- app log ---\n' + appLog.trim().split('\n').slice(-30).join('\n'));
} finally {
  try { await browser?.close(); } catch { /* ignore */ }
  // Ask the app to close cleanly (this also closes the Chrome it launched).
  try { child.kill(); } catch { /* ignore */ }
  await sleep(1500);
  if (!usingPackaged) {
    try { execFileSync('taskkill', ['/F', '/T', '/PID', String(child.pid)], { stdio: 'ignore' }); } catch { /* already gone */ }
  }
  // Make sure no headless Chrome from this test profile survives.
  try {
    execFileSync('powershell', ['-NoProfile', '-Command', `Get-CimInstance Win32_Process -Filter "Name='chrome.exe'" | Where-Object { $_.CommandLine -like '*${path.basename(tmp)}*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`], { stdio: 'ignore' });
  } catch { /* ignore */ }
  await sleep(500);
  try { await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 300 }); } catch { /* Chrome may still hold a file */ }
  process.exit(exitCode);
}
