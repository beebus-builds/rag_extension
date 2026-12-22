/**
 * Smoke test against the real chat.deepseek.com (no account needed):
 * launches Chrome headless with a throwaway profile, opens the chat page,
 * prints what the IDE detects, and saves a screenshot to data/smoke-real.png.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.SMOKE_PORT || 4398);
const CDP_PORT = Number(process.env.SMOKE_CDP_PORT || 9398);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ds-ide-smoke-'));
let log = '';
const server = spawn(process.execPath, ['server.js'], {
  cwd: APP_DIR,
  env: {
    ...process.env,
    PORT: String(PORT),
    DEEPSEEK_CDP_PORT: String(CDP_PORT),
    APP_DATA_DIR: path.join(tmp, 'data'),
    CHROME_PROFILE_DIR: path.join(tmp, 'profile'),
    CHROME_HEADLESS: process.env.SMOKE_HEADLESS || '',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => { log += d; });
server.stderr.on('data', (d) => { log += d; });

try {
  const start = Date.now();
  for (;;) {
    try { if ((await fetch(BASE + '/api/state')).ok) break; } catch { /* wait */ }
    if (Date.now() - start > 20000) throw new Error('server did not start');
    await sleep(200);
  }
  const opened = await (await fetch(BASE + '/api/browser/open', { method: 'POST' })).json();
  console.log('openBrowser:', JSON.stringify({ connected: opened.connected, loggedIn: opened.loggedIn, url: opened.url, error: opened.error }));
  await sleep(2500);
  const status = await (await fetch(BASE + '/api/browser/status')).json();
  console.log('status     :', JSON.stringify({ connected: status.connected, loggedIn: status.loggedIn, url: status.url, error: status.error }));

  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${CDP_PORT}`);
  const page = browser.contexts()[0].pages().find((p) => p.url().includes('deepseek'));
  if (page) {
    const shotDir = path.join(APP_DIR, 'data');
    fs.mkdirSync(shotDir, { recursive: true });
    const shot = path.join(shotDir, 'smoke-real.png');
    await page.screenshot({ path: shot });
    console.log('screenshot :', shot);
    console.log('title      :', await page.title());
    console.log('body text  :', (await page.evaluate(() => document.body.innerText)).replace(/\s+/g, ' ').slice(0, 300));
  } else {
    console.log('no deepseek page found; pages:', browser.contexts()[0].pages().map((p) => p.url()));
  }
  await fetch(BASE + '/api/browser/close', { method: 'POST' }).catch(() => {});
} catch (e) {
  console.error('SMOKE ERROR:', e.message);
  if (log.trim()) console.error(log.split('\n').slice(-20).join('\n'));
} finally {
  server.kill();
  await sleep(800);
  try { await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* ignore */ }
  process.exit(0);
}
