/**
 * Drives the real Chrome on this machine through playwright-core (CDP) and
 * talks to the DeepSeek Chat web app exactly like a person would:
 * type the message in the composer, press Enter, wait for the reply to finish.
 *
 * The reply text is recovered from (in order of preference):
 *   1. the SSE response of /api/v0/chat/completion   -> raw markdown, best
 *   2. the message's Copy button + clipboard         -> raw markdown
 *   3. the rendered DOM (code blocks rebuilt as fences) -> fallback
 */
import { chromium } from 'playwright-core';
import { spawn, execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  CHAT_URL, CDP_URL, CDP_PORT, EXTERNAL_CDP_URL, PROFILE_DIR, CHROME_HEADLESS, CHAT_TIMEOUT_MS,
} from './config.js';
import { parseDeepSeekSse, parseDeepSeekError } from './deepseek-sse.js';

const COMPLETION_PATH = '/api/v0/chat/completion';

export const INPUT_SELECTORS = [
  'textarea#chat-input',
  'textarea[placeholder*="DeepSeek"]',
  'textarea[placeholder*="发送"]',
  'textarea',
];

const SEND_SELECTORS = [
  '[data-testid="send-button"]',
  'div[role="button"][aria-label*="Send" i]',
  'button[aria-label*="Send" i]',
  'div[role="button"][aria-label*="发送"]',
  'button[aria-label*="发送"]',
  '.ds-button--primary',
];

const ANSWER_SELECTOR = '.ds-markdown';

let browser = null;
let page = null;
let launchedByUs = false;
let chromeProc = null;
let chatLock = false;
let net = freshNet();

function freshNet() {
  return { inflight: 0, seq: 0, lastRaw: null, lastRawAt: 0 };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function appError(code, message) {
  const e = new Error(message);
  e.code = code;
  return e;
}

export function isBusy() { return chatLock; }

function findChrome() {
  const fromEnv = process.env.CHROME_PATH;
  if (fromEnv && fs.existsSync(fromEnv)) return fromEnv;
  let candidates = [];
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const local = process.env.LOCALAPPDATA || '';
    candidates = [
      path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    ];
  } else if (process.platform === 'darwin') {
    candidates = [
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    ];
  } else {
    candidates = ['/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge'];
  }
  return candidates.filter(Boolean).find((p) => fs.existsSync(p)) || null;
}

async function isCdpUp() {
  try {
    const r = await fetch(`${CDP_URL}/json/version`, { signal: AbortSignal.timeout(1200) });
    return r.ok;
  } catch { return false; }
}

function resetRefs() {
  browser = null;
  page = null;
  net = freshNet();
}

function attachNet(pg) {
  pg.on('response', (res) => {
    try {
      const req = res.request();
      if (req.method() !== 'POST') return;
      if (!res.url().includes(COMPLETION_PATH)) return;
      net.inflight++;
      res.text()
        .then((text) => { net.lastRaw = text; net.lastRawAt = Date.now(); net.seq++; })
        .catch(() => { net.lastRaw = null; net.lastRawAt = Date.now(); net.seq++; })
        .finally(() => { net.inflight = Math.max(0, net.inflight - 1); });
    } catch { /* ignore */ }
  });
}

async function connectToChrome({ navigate }) {
  const conn = await chromium.connectOverCDP(CDP_URL);
  conn.on('disconnected', () => {
    if (browser === conn) resetRefs();
  });
  browser = conn;
  const ctx = conn.contexts()[0];
  if (!ctx) throw appError('NO_CONTEXT', 'Chrome has no browser context');

  const chatOrigin = new URL(CHAT_URL).origin;
  const live = ctx.pages().filter((p) => !p.isClosed());
  page = live.find((p) => {
    try { return new URL(p.url()).origin === chatOrigin; } catch { return false; }
  }) || null;

  if (!page && navigate) {
    const blank = live.find((p) => p.url() === 'about:blank');
    page = blank || await ctx.newPage();
    try {
      await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 60000 });
    } catch { /* page may still be loading; status check will report */ }
  }
  if (page) attachNet(page);
  try {
    await ctx.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: chatOrigin });
  } catch { /* CDP-attached browsers may refuse; clipboard fallback has a PowerShell path */ }
  return { conn, ctx };
}

async function launchOwnChrome() {
  if (EXTERNAL_CDP_URL) {
    throw appError('CDP_DOWN', `Could not reach Chrome at ${CDP_URL}. Is the Chrome you started with --remote-debugging-port still running?`);
  }
  const exe = findChrome();
  if (!exe) throw appError('NO_CHROME', 'Chrome (or Edge) was not found. Set CHROME_PATH to chrome.exe and try again.');
  fs.mkdirSync(PROFILE_DIR, { recursive: true });
  const args = [
    `--remote-debugging-port=${CDP_PORT}`,
    `--user-data-dir=${PROFILE_DIR}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=Translate,MediaRouter',
    '--window-size=1400,960',
    ...(CHROME_HEADLESS ? ['--headless=new'] : []),
    'about:blank',
  ];
  const proc = spawn(exe, args, { detached: true, stdio: 'ignore' });
  proc.unref();
  chromeProc = proc;
  launchedByUs = true;

  const start = Date.now();
  while (Date.now() - start < 30000) {
    if (await isCdpUp()) return;
    await sleep(250);
  }
  throw appError('CHROME_START_FAILED',
    `Chrome was started (${exe}) but its debugging port ${CDP_PORT} did not open within 30s. ` +
    `Another Chrome window may already be using the profile at ${PROFILE_DIR}. Close it and try again.`);
}

async function ensureBrowser({ launch = true, navigate = true } = {}) {
  if (browser && browser.isConnected() && page && !page.isClosed()) return;
  if (browser) {
    // Chat tab was closed or the old connection died: drop references (never
    // close a Chrome we do not own) and reconnect below.
    resetRefs();
  }
  if (!(await isCdpUp())) {
    if (!launch) return false;
    await launchOwnChrome();
  }
  await connectToChrome({ navigate });
  return true;
}

async function detectState(pg) {
  const info = await pg.evaluate((sels) => {
    const visible = (el) => {
      if (!el) return false;
      const r = el.getBoundingClientRect();
      const s = getComputedStyle(el);
      return r.width > 1 && r.height > 1 && s.visibility !== 'hidden' && s.display !== 'none';
    };
    let input = null;
    for (const sel of sels) {
      const el = document.querySelector(sel);
      if (visible(el)) { input = el; break; }
    }
    if (!input) {
      const ce = document.querySelector('[contenteditable="true"]');
      if (visible(ce)) input = ce;
    }
    const password = !!document.querySelector('input[type="password"]');
    return { hasInput: !!input, hasPassword: password, href: location.href };
  }, INPUT_SELECTORS).catch(() => null);
  if (!info) return { loggedIn: false, hasInput: false, url: pg.url() };
  const onAuthPage = /\/sign_in|\/login/i.test(info.href) || info.hasPassword;
  return { loggedIn: info.hasInput && !onAuthPage, hasInput: info.hasInput, url: info.href };
}

export async function getStatus() {
  try {
    if (!browser || !browser.isConnected() || !page || page.isClosed()) {
      if (await isCdpUp()) {
        if (!browser || !browser.isConnected()) resetRefs();
        await ensureBrowser({ launch: false, navigate: false });
      } else {
        return { connected: false, loggedIn: false, url: null, external: !!EXTERNAL_CDP_URL, profileDir: PROFILE_DIR };
      }
    }
    if (!page) {
      // Chrome is reachable but has no DeepSeek tab open; report "not connected"
      // so the UI button opens the chat page instead of pretending to be signed in.
      return { connected: false, loggedIn: false, url: null, chromeRunning: true, external: !!EXTERNAL_CDP_URL, profileDir: PROFILE_DIR };
    }
    const st = await detectState(page);
    return { connected: true, loggedIn: st.loggedIn, url: st.url, external: !!EXTERNAL_CDP_URL, profileDir: PROFILE_DIR };
  } catch (e) {
    return { connected: false, loggedIn: false, url: null, error: e.message, external: !!EXTERNAL_CDP_URL, profileDir: PROFILE_DIR };
  }
}

export async function openBrowser() {
  await ensureBrowser({ launch: true, navigate: true });
  await page.bringToFront().catch(() => {});
  if (!page.url() || page.url() === 'about:blank') {
    await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  }
  await sleep(400);
  const st = await detectState(page);
  return { connected: true, loggedIn: st.loggedIn, url: st.url, external: !!EXTERNAL_CDP_URL, profileDir: PROFILE_DIR };
}

export async function newChat() {
  await ensureBrowser({ launch: true, navigate: true });
  await page.goto(CHAT_URL, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
  await page.bringToFront().catch(() => {});
  await sleep(600);
  const st = await detectState(page);
  return { connected: true, loggedIn: st.loggedIn, url: st.url, external: !!EXTERNAL_CDP_URL, profileDir: PROFILE_DIR };
}

export async function closeBrowser() {
  try {
    if (browser && launchedByUs) {
      const s = await browser.newBrowserCDPSession().catch(() => null);
      if (s) await s.send('Browser.close').catch(() => {});
    }
  } catch { /* ignore */ }
  try {
    if (chromeProc?.pid) { try { chromeProc.kill(); } catch { /* ignore */ } }
  } catch { /* ignore */ }
  resetRefs();
  launchedByUs = false;
  chromeProc = null;
}

async function findInput(pg) {
  for (const sel of INPUT_SELECTORS) {
    const loc = pg.locator(sel).first();
    try {
      if ((await loc.count()) > 0 && await loc.isVisible()) return { loc, kind: 'textarea', sel };
    } catch { /* keep looking */ }
  }
  const ce = pg.locator('[contenteditable="true"]').first();
  try {
    if ((await ce.count()) > 0 && await ce.isVisible()) return { loc: ce, kind: 'contenteditable', sel: '[contenteditable="true"]' };
  } catch { /* ignore */ }
  return null;
}

async function clickSend(pg) {
  for (const sel of SEND_SELECTORS) {
    const loc = pg.locator(sel).first();
    try {
      if (!(await loc.count()) || !(await loc.isVisible())) continue;
      const disabled = await loc.getAttribute('aria-disabled');
      if (disabled === 'true') continue;
      await loc.click({ timeout: 2000 });
      return true;
    } catch { /* try next */ }
  }
  return false;
}

async function snapshotAnswer(pg) {
  try {
    return await pg.evaluate((sel) => {
      const blocks = [...document.querySelectorAll(sel)];
      const last = blocks[blocks.length - 1];
      return {
        count: blocks.length,
        text: last ? (last.innerText || '') : '',
        stop: !!document.querySelector('.ds-stop-button, [data-testid="stop-button"], [class*="stop-button"], [aria-label="Stop" i], [aria-label="停止"]'),
      };
    }, ANSWER_SELECTOR);
  } catch { return null; }
}

const PAGE_TOO_LONG_RE = /content is too long|input_exceeds_limit|message you sent is too long|too long to paste/i;

function tooLongError(detail) {
  const suffix = detail ? ` (${detail})` : '';
  return appError('PROMPT_TOO_LONG',
    `DeepSeek rejected the message because the input is too long${suffix}. ` +
    'The IDE already limits how much project code it sends: try asking about a specific file (mention its path or name), ' +
    'close very large files in the editor, start a new chat if this chat already contains a long failed message, then send again.');
}

/** Snapshot visible "input too long" error nodes so old errors in the chat aren't mistaken for new ones. */
async function snapshotPageErrors(pg) {
  try {
    return await pg.evaluate(() => {
      const re = /content is too long|input_exceeds_limit|message you sent is too long|too long to paste/i;
      const els = [...document.querySelectorAll('*')]
        .filter((el) => el.children.length === 0 && re.test(el.textContent || ''));
      const last = els.length ? String(els[els.length - 1].textContent || '').trim() : '';
      return { count: els.length, text: last.slice(0, 300) };
    });
  } catch { return { count: 0, text: '' }; }
}

async function readClipboard(pg) {
  try {
    const t = await pg.evaluate(() => navigator.clipboard.readText());
    if (typeof t === 'string' && t.length) return t;
  } catch { /* try OS clipboard */ }
  if (process.platform === 'win32') {
    return await new Promise((resolve) => {
      execFile(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', '[Console]::OutputEncoding=[Text.Encoding]::UTF8; Get-Clipboard -Raw'],
        { timeout: 5000, maxBuffer: 16 * 1024 * 1024 },
        (err, stdout) => resolve(err ? '' : String(stdout || '')),
      );
    });
  }
  return '';
}

async function extractViaClipboard(pg) {
  try {
    const before = await readClipboard(pg).catch(() => '');
    const answer = pg.locator(ANSWER_SELECTOR).last();
    if (!(await answer.count())) return null;
    await answer.hover({ timeout: 2000 }).catch(() => {});
    const btnHandle = await pg.evaluateHandle((sel) => {
      const blocks = [...document.querySelectorAll(sel)];
      const last = blocks[blocks.length - 1];
      if (!last) return null;
      const label = (el) => [
        el.getAttribute('aria-label') || '',
        el.getAttribute('title') || '',
        el.getAttribute('data-testid') || '',
        (el.textContent || '').trim().slice(0, 24),
      ].join(' ');
      let node = last;
      for (let depth = 0; depth < 9 && node; depth++, node = node.parentElement) {
        if (depth > 0 && node.querySelectorAll(sel).length > 1) break;
        const cands = [...node.querySelectorAll('button,[role="button"],.ds-icon-button,[class*="icon-button"]')]
          .filter((el) => /copy|复制/i.test(label(el)) && !el.closest('.ds-think-content'));
        if (cands.length) return cands[0];
      }
      return null;
    }, ANSWER_SELECTOR);
    const el = btnHandle.asElement();
    if (!el) return null;
    await el.scrollIntoViewIfNeeded().catch(() => {});
    await el.hover({ timeout: 1500 }).catch(() => {});
    await el.click({ timeout: 2500 }).catch(() => {});
    await sleep(500);
    const text = await readClipboard(pg);
    if (text && text.trim() && text !== before) return text;
    return null;
  } catch { return null; }
}

async function extractViaDom(pg) {
  return await pg.evaluate((sel) => {
    const blocks = [...document.querySelectorAll(sel)];
    const last = blocks[blocks.length - 1];
    if (!last) return '';
    const BLOCK = new Set(['P', 'DIV', 'LI', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'UL', 'OL', 'BLOCKQUOTE', 'TABLE', 'TR', 'SECTION', 'ARTICLE', 'DETAILS']);
    const bannerSel = '[class*="code-block-banner"], [class*="code-block-header"], [class*="code-header"]';
    function codeInfo(container, codeEl) {
      const banner = container && container.querySelector ? container.querySelector(bannerSel) : null;
      let info = banner ? (banner.innerText || '').trim().split('\n')[0].trim() : '';
      if (!info) {
        const cls = `${codeEl.className || ''} ${(container && container.className) || ''}`;
        const mm = cls.match(/language-([^\s]+)/);
        if (mm) info = mm[1];
      }
      info = info.replace(/\s*(Copy|Run|复制|运行|Download|下载)\s*$/i, '').trim();
      return info;
    }
    function walk(node) {
      let out = '';
      for (const child of node.childNodes) {
        if (child.nodeType === 3) { out += child.textContent; continue; }
        if (child.nodeType !== 1) continue;
        const tag = child.tagName;
        if (tag === 'SCRIPT' || tag === 'STYLE' || tag === 'BUTTON' || tag === 'SVG' || tag === 'NOSCRIPT') continue;
        if (tag === 'PRE') {
          const code = child.querySelector('code') || child;
          const container = (child.closest('.md-code-block, [class*="code-block"]') || child);
          const info = codeInfo(container, code);
          out += '\n```' + info + '\n' + (code.innerText || '').replace(/\n+$/, '') + '\n```\n';
          continue;
        }
        if (child.matches && child.matches(bannerSel)) continue;
        if (tag === 'BR') { out += '\n'; continue; }
        out += walk(child);
        if (BLOCK.has(tag) && !out.endsWith('\n')) out += '\n';
      }
      return out;
    }
    return walk(last)
      .replace(/\u200b/g, '')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }, ANSWER_SELECTOR).catch(() => '');
}

/** Current text in the composer (textarea value or contenteditable text). */
async function composerText(loc) {
  return await loc.evaluate((el) => {
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') return el.value ?? '';
    return el.innerText ?? el.textContent ?? '';
  }).catch(() => null);
}

/** Wait until the composer stops being readonly/disabled (e.g. while the app hydrates). */
async function waitComposerEditable(loc, timeoutMs = 15000) {
  const start = Date.now();
  for (;;) {
    const st = await loc.evaluate((el) => ({
      readOnly: !!el.readOnly,
      disabled: !!el.disabled,
      visible: !!(el.offsetWidth || el.offsetHeight),
      connected: !!el.isConnected,
    })).catch(() => null);
    if (!st || !st.visible || st.connected === false) return st;
    if (!st.readOnly && !st.disabled) return st;
    if (Date.now() - start >= timeoutMs) return st;
    await sleep(200);
  }
}

/** Set the textarea value through the native setter so React sees the change. */
async function setViaNativeSetter(loc, prompt) {
  return await loc.evaluate((el, text) => {
    try { el.focus(); } catch { /* ignore */ }
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, 'value');
      if (!desc || typeof desc.set !== 'function') return false;
      desc.set.call(el, text);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return el.value === text;
    }
    // contenteditable fallback: select everything then insert as a single edit.
    try {
      const range = document.createRange();
      range.selectNodeContents(el);
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: text }));
      return (el.innerText || el.textContent || '').length > 0;
    } catch { return false; }
  }, prompt).catch(() => false);
}

/**
 * Put `prompt` into the composer.
 *
 * Playwright's locator.fill() goes through actionability checks ("waiting for
 * element to be visible, enabled and editable") and can time out for 30s+ on
 * DeepSeek's composer — especially with a huge project prompt or while the app
 * is hydrating / a previous reply is still streaming. Setting the value through
 * the native React-safe setter + input event is instant for any prompt size and
 * works even when the element is briefly covered, so try that first; fall back
 * to fill() with a short timeout, then to keyboard input.
 */
async function typeIntoComposer(pg, input, prompt) {
  const { loc } = input;
  await loc.waitFor({ state: 'visible', timeout: 15000 }).catch(() => {});
  const state = await waitComposerEditable(loc, 15000);
  if (state && (state.readOnly || state.disabled)) {
    throw appError('FILL_FAILED',
      `Could not type the message into the DeepSeek composer (readOnly=${state.readOnly}, disabled=${state.disabled}, visible=${state.visible}). ` +
      'A dialog may be open, or a previous reply may still be streaming — wait for it to finish or close the dialog, then retry.');
  }

  // Primary: instant React-safe value set (handles 300 KB prompts in milliseconds).
  if (await setViaNativeSetter(loc, prompt)) {
    if ((await composerText(loc)) === prompt) return;
  }

  // Fallback 1: Playwright fill with a short timeout (never 30s+).
  try {
    await loc.fill(prompt, { timeout: 8000 });
    if ((await composerText(loc)) === prompt) return;
  } catch { /* fall through */ }

  // Fallback 2: focus and insert via keyboard (no actionability gate).
  if (prompt.length <= 120000) {
    await loc.click({ force: true }).catch(() => {});
    await pg.keyboard.press('Control+A').catch(() => {});
    await pg.keyboard.insertText(prompt).catch(() => {});
    if ((await composerText(loc)) === prompt) return;
  }

  // Let the caller know why (readonly while streaming, disabled during hydration, or a modal covering the composer).
  const now = await waitComposerEditable(loc, 1000);
  throw appError('FILL_FAILED',
    'Could not type the message into the DeepSeek composer' +
    (now ? ` (readOnly=${now.readOnly}, disabled=${now.disabled}, visible=${now.visible})` : '') +
    '. A dialog may be open, or a previous reply may still be streaming — wait for it to finish or close the dialog, then retry.');
}

/**
 * Send one message in the DeepSeek Chat tab and wait for the full reply.
 * @param {{prompt: string, onProgress?: (p: {text: string}) => void, extraction?: 'auto'|'sse'|'clipboard'|'dom'}} opts
 */
export async function sendMessage({ prompt, onProgress, extraction = 'auto' }) {
  if (chatLock) throw appError('BUSY', 'DeepSeek is still replying to the previous message');
  chatLock = true;
  try {
    await ensureBrowser({ launch: true, navigate: true });
    if (!page) throw appError('NO_PAGE', 'Could not open the DeepSeek Chat tab in Chrome');
    await page.bringToFront().catch(() => {});

    const st = await detectState(page);
    if (!st.loggedIn) {
      throw appError('NOT_LOGGED_IN',
        'Chrome is open, but you are not signed in to DeepSeek Chat. Sign in in the Chrome window (the profile is remembered), then send again.');
    }

    const input = await findInput(page);
    if (!input) throw appError('NO_INPUT', 'Could not find the message box on the DeepSeek page. Make sure the tab shows a chat.');

    await input.loc.click({ timeout: 5000 }).catch(() => {});
    await typeIntoComposer(page, input, prompt);

    const before = await snapshotAnswer(page);
    const beforeCount = before ? before.count : 0;
    const errorsBefore = await snapshotPageErrors(page);
    const seqAtStart = net.seq;
    const start = Date.now();

    await page.keyboard.press('Enter');
    await sleep(600);

    // If Enter did not send (still holding the text), try the send button.
    let stillThere = false;
    try {
      const left = await composerText(input.loc);
      if (left !== null) stillThere = left.trim() === prompt.trim() && prompt.trim().length > 0;
    } catch { /* ignore */ }
    if (stillThere) await clickSend(page);

    let lastPreview = '';
    let lastChange = Date.now();
    let domSeen = false;
    let candidate = '';
    let noResponseDeadline = 0;
    let lastErrorCheck = 0;

    const checkNewPageError = async () => {
      const snap = await snapshotPageErrors(page);
      const isNew = snap.count > errorsBefore.count || (snap.text && snap.text !== errorsBefore.text);
      return isNew && PAGE_TOO_LONG_RE.test(snap.text) ? snap.text : '';
    };

    for (;;) {
      if (Date.now() - start > CHAT_TIMEOUT_MS) {
        throw appError('TIMEOUT', 'Timed out waiting for DeepSeek to finish replying. Check the Chrome window.');
      }
      const snap = await snapshotAnswer(page);
      const gotNet = net.seq > seqAtStart;

      if (snap) {
        if (snap.count > beforeCount) domSeen = true;
        const text = domSeen ? snap.text : '';
        if (text && text !== lastPreview) {
          lastPreview = text;
          lastChange = Date.now();
          onProgress?.({ text });
        }
        candidate = text;
        const netDone = gotNet && net.inflight === 0;
        const domStable = domSeen && candidate.trim().length > 0 && (Date.now() - lastChange) > 2500 && !snap.stop;

        if (netDone) {
          const streamErr = net.lastRaw ? parseDeepSeekError(net.lastRaw) : null;
          if (streamErr?.tooLong) throw tooLongError(streamErr.message);
          await sleep(250);
          break;
        }
        if (!gotNet && domStable && Date.now() - start > 4000) break;

        if (!gotNet && !domSeen) {
          // DeepSeek may reject the message with an error hint and no reply at
          // all; surface that instead of waiting for the no-response timeout.
          if (Date.now() - lastErrorCheck > 800) {
            lastErrorCheck = Date.now();
            const pageErr = await checkNewPageError();
            if (pageErr) throw tooLongError(pageErr);
          }
          if (!noResponseDeadline) noResponseDeadline = Date.now() + 30000;
          if (Date.now() > noResponseDeadline) {
            const pageErr = await checkNewPageError();
            if (pageErr) throw tooLongError(pageErr);
            throw appError('NO_RESPONSE', 'DeepSeek did not start replying. Look at the Chrome window — it may be asking for something.');
          }
        }
      }
      await sleep(300);
    }

    // Surface the server's error hint (also catches errors shown only in the DOM).
    const streamErr = net.lastRaw && net.lastRawAt >= start - 1500 ? parseDeepSeekError(net.lastRaw) : null;
    if (streamErr?.tooLong) throw tooLongError(streamErr.message);
    const pageErrAfter = await checkNewPageError();
    if (pageErrAfter) throw tooLongError(pageErrAfter);

    // One more read of the final DOM text.
    const finalSnap = await snapshotAnswer(page);
    if (finalSnap && finalSnap.count > beforeCount) domSeen = true;
    if (finalSnap && finalSnap.text) candidate = domSeen ? finalSnap.text : '';

    const explicit = extraction && extraction !== 'auto' ? extraction : null;
    const allow = (mode) => !explicit || explicit === mode;
    let reply = '';
    let source = '';
    if (allow('sse') && net.lastRaw && net.lastRawAt >= start - 1500) {
      const parsed = parseDeepSeekSse(net.lastRaw);
      if (parsed.text && parsed.text.trim()) { reply = parsed.text; source = 'sse'; }
    }
    // Clipboard / DOM fallbacks must only look at a NEW answer block, otherwise
    // an older assistant reply in the same chat could be mistaken for this one.
    if (!reply && domSeen && allow('clipboard')) {
      const t = await extractViaClipboard(page);
      if (t && t.trim()) { reply = t; source = 'clipboard'; }
    }
    if (!reply && domSeen && allow('dom')) {
      const t = await extractViaDom(page);
      if (t && t.trim()) { reply = t; source = 'dom'; }
    }
    if (!reply && domSeen && candidate.trim()) { reply = candidate; source = 'dom-text'; }
    if (!reply.trim()) {
      if (!domSeen) {
        throw appError('EMPTY_REPLY',
          'DeepSeek finished without returning a new reply. Look at the Chrome window — it may have shown an error, or this chat may be full. Start a new chat and try again.');
      }
      throw appError('EMPTY_REPLY', 'DeepSeek finished without returning any text.');
    }

    return { reply, source };
  } finally {
    chatLock = false;
  }
}
