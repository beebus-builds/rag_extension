/**
 * End-to-end test of the whole bridge without a DeepSeek account:
 * server -> real Chrome (headless) via Playwright/CDP -> local mock DeepSeek page
 * -> reply extraction (SSE / DOM / clipboard) -> edit parsing -> apply to disk.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PORT = Number(process.env.E2E_PORT || 4399);
const CDP_PORT = Number(process.env.E2E_CDP_PORT || 9399);
const BASE = `http://127.0.0.1:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'ds-ide-e2e-'));
const dataDir = path.join(tmp, 'data');
const profileDir = path.join(tmp, 'profile');
const projectDir = path.join(tmp, 'project');

await fsp.mkdir(path.join(projectDir, 'src'), { recursive: true });
await fsp.writeFile(path.join(projectDir, 'README.md'), '# E2E fixture\n');
await fsp.writeFile(path.join(projectDir, 'src', 'app.js'), 'export const version = 1;\n');
await fsp.writeFile(path.join(projectDir, 'src', 'old.js'), 'console.log("old");\n');

let serverLog = '';
const server = spawn(process.execPath, ['server.js'], {
  cwd: APP_DIR,
  env: {
    ...process.env,
    PORT: String(PORT),
    DEEPSEEK_CDP_PORT: String(CDP_PORT),
    DEEPSEEK_URL: `${BASE}/mock/deepseek-mock.html`,
    APP_DATA_DIR: dataDir,
    CHROME_PROFILE_DIR: profileDir,
    CHROME_HEADLESS: '1',
    CHAT_TIMEOUT_MS: '120000',
  },
  stdio: ['ignore', 'pipe', 'pipe'],
});
server.stdout.on('data', (d) => { serverLog += d; });
server.stderr.on('data', (d) => { serverLog += d; });

function fail(msg) {
  console.error('\nE2E FAILED:', msg);
  if (serverLog.trim()) console.error('\n--- server log ---\n' + serverLog.trim().split('\n').slice(-40).join('\n'));
}

async function api(url, opts = {}) {
  const res = await fetch(BASE + url, {
    method: opts.method || 'GET',
    headers: opts.body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = text; }
  if (!res.ok) throw new Error(`${url} -> ${res.status}: ${typeof data === 'string' ? data : JSON.stringify(data)}`);
  return data;
}

async function waitForServer() {
  const start = Date.now();
  while (Date.now() - start < 20000) {
    try {
      const r = await fetch(BASE + '/api/state');
      if (r.ok) return;
    } catch { /* not up yet */ }
    await sleep(200);
  }
  throw new Error('Server did not start in time');
}

async function chat(payload) {
  const res = await fetch(BASE + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!res.ok || !res.body) {
    throw new Error(`chat -> ${res.status}: ${await res.text().catch(() => '')}`);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  const events = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = chunk.split('\n').find((l) => l.startsWith('data:'));
      if (line) { try { events.push(JSON.parse(line.slice(5).trim())); } catch { /* ignore */ } }
    }
  }
  const doneEv = events.find((e) => e.type === 'done');
  const errEv = events.find((e) => e.type === 'error');
  const deltas = events.filter((e) => e.type === 'delta').length;
  return { events, done: doneEv, error: errEv, deltas };
}

let exitCode = 0;
try {
  await waitForServer();
  console.log('✓ server up');

  // --- project loading ---
  const proj = await api('/api/project', { method: 'POST', body: { path: projectDir } });
  assert.equal(proj.projectRoot, fs.realpathSync(projectDir));
  const flat = JSON.stringify(proj.tree);
  assert.match(flat, /src\/app\.js/);
  const file = await api('/api/file?path=src/app.js');
  assert.equal(file.content, 'export const version = 1;\n');
  console.log('✓ project tree + file read');

  // path traversal must be rejected
  let blocked = false;
  try { await api('/api/file?path=../outside.txt'); } catch { blocked = true; }
  assert.ok(blocked, 'traversal should be blocked');

  // --- browser launch (own Chrome, dedicated profile, headless for test) ---
  const opened = await api('/api/browser/open', { method: 'POST' });
  assert.equal(opened.connected, true, 'Chrome should be connected');
  assert.equal(opened.loggedIn, true, 'mock page should look logged in');
  console.log('✓ Chrome launched via CDP and mock chat page detected');

  // --- scenario 1: default extraction (SSE sniff) creates a new file ---
  const r1 = await chat({ message: 'MOCK-EDIT hello.js :: console.log("Hello from E2E");', activeFile: 'src/app.js', includeActiveFile: true });
  assert.ok(!r1.error, `unexpected chat error: ${JSON.stringify(r1.error)}`);
  assert.equal(r1.done.source, 'sse', 'expected SSE extraction');
  assert.equal(r1.done.edits.length, 1);
  assert.equal(r1.done.edits[0].path, 'hello.js');
  assert.equal(r1.done.edits[0].content, 'console.log("Hello from E2E");\n');
  assert.equal(r1.done.edits[0].exists, false);
  assert.ok(r1.deltas >= 1, 'expected live preview delta events');
  console.log(`✓ chat (SSE) -> 1 proposed edit, ${r1.deltas} live preview update(s)`);

  const ap1 = await api('/api/apply', { method: 'POST', body: { edits: r1.done.edits.map(({ path: p, content }) => ({ path: p, content })) } });
  assert.equal(ap1.applied[0].created, true);
  assert.equal(await fsp.readFile(path.join(projectDir, 'hello.js'), 'utf8'), 'console.log("Hello from E2E");\n');
  console.log('✓ apply created hello.js');

  // --- scenario 2: DOM extraction modifies an existing file, backup is made ---
  const r2 = await chat({ message: 'MOCK-EDIT src/app.js :: export const version = 2;', extraction: 'dom' });
  assert.ok(!r2.error, `unexpected chat error: ${JSON.stringify(r2.error)}`);
  assert.equal(r2.done.source, 'dom', 'expected DOM extraction');
  assert.equal(r2.done.edits[0].path, 'src/app.js');
  assert.equal(r2.done.edits[0].exists, true);
  assert.equal(r2.done.edits[0].oldContent, 'export const version = 1;\n');
  assert.equal(r2.done.edits[0].content, 'export const version = 2;\n');
  console.log('✓ chat (DOM fallback) -> edit parsed from rendered code block');

  // the think text must not leak into the reply
  assert.ok(!/The user wants a file change/.test(r2.done.reply), 'THINK fragment leaked into reply');

  // --- scenario 2b: DeepSeek "Content is too long" error is surfaced, not returned as a reply ---
  const rTooLong = await chat({ message: 'MOCK-TOO-LONG please explain this project', activeFile: 'src/app.js', includeActiveFile: true });
  assert.ok(rTooLong.error, 'expected an error event for the too-long response');
  assert.equal(rTooLong.error.code, 'PROMPT_TOO_LONG');
  assert.match(rTooLong.error.message, /input is too long/i);
  assert.ok(!rTooLong.done, 'no done event should be sent for a rejected message');
  console.log('✓ DeepSeek "Content is too long" error surfaced as PROMPT_TOO_LONG');

  const ap2 = await api('/api/apply', { method: 'POST', body: { edits: r2.done.edits.map(({ path: p, content }) => ({ path: p, content })) } });
  assert.equal(ap2.applied[0].created, false);
  assert.ok(ap2.backupsDir, 'backup dir expected for overwritten file');
  const backupFile = path.join(ap2.backupsDir, 'src', 'app.js');
  assert.equal(await fsp.readFile(backupFile, 'utf8'), 'export const version = 1;\n');
  assert.equal(await fsp.readFile(path.join(projectDir, 'src', 'app.js'), 'utf8'), 'export const version = 2;\n');
  console.log('✓ apply overwrote src/app.js and kept a backup of the old content');

  // --- scenario 3: clipboard extraction ---
  const r3 = await chat({ message: 'MOCK-EDIT from-clipboard.txt :: clipboard rules', extraction: 'clipboard' });
  if (r3.done && r3.done.source === 'clipboard') {
    assert.equal(r3.done.edits[0].path, 'from-clipboard.txt');
    console.log('✓ chat (clipboard Copy button) -> edit parsed');
  } else {
    console.log(`⚠ clipboard extraction not available in this headless environment (${JSON.stringify(r3.error || r3.done?.source)}) — skipped`);
  }

  // --- editor save endpoint ---
  await api('/api/file', { method: 'PUT', body: { path: 'README.md', content: '# Updated by editor\n' } });
  assert.equal(await fsp.readFile(path.join(projectDir, 'README.md'), 'utf8'), '# Updated by editor\n');
  console.log('✓ manual editor save');

  // --- new chat / status ---
  const st = await api('/api/browser/status');
  assert.equal(st.connected, true);
  const nc = await api('/api/browser/new-chat', { method: 'POST' });
  assert.equal(nc.connected, true);
  console.log('✓ new chat navigation + status');

  await api('/api/browser/close', { method: 'POST' });
  console.log('\nE2E OK ✔');
} catch (e) {
  exitCode = 1;
  fail(e?.stack || String(e));
} finally {
  try { await api('/api/browser/close', { method: 'POST' }); } catch { /* ignore */ }
  server.kill();
  await sleep(700);
  try { await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 }); } catch { /* Chrome may still lock a file */ }
  process.exit(exitCode);
}
