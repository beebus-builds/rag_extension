import { chromium } from 'playwright-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pagePath = path.join(root, 'android', 'app', 'src', 'main', 'assets', 'mobile', 'index.html');
const chrome = 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe';

const browser = await chromium.launch({ executablePath: chrome, headless: true });
const context = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
await context.addInitScript(() => {
  const settings = {
    ok: true,
    provider: 'deepseek-api',
    keys: { 'deepseek-api': 'sk-test-hidden' },
    models: { 'deepseek-api': 'deepseek-chat' },
    customBaseUrl: '',
    thinking: false,
    version: '0.2.2',
  };
  let tree = { ok: true, tree: [{ type: 'file', name: 'app.js', path: 'src/app.js' }] };
  const N = {
    getSettings: () => JSON.stringify(settings),
    saveSettings: (json) => { Object.assign(settings, JSON.parse(json)); return JSON.stringify({ ok: true }); },
    getTree: () => JSON.stringify(tree),
    readFile: (p) => JSON.stringify({ ok: true, content: '// ' + p + '\n' }),
    writeFile: () => JSON.stringify({ ok: true }),
    applyEdits: () => JSON.stringify({ ok: true, applied: [] }),
    deletePath: () => JSON.stringify({ ok: true }),
    testConnection: (id, cfgJson) => {
      const cfg = JSON.parse(cfgJson);
      setTimeout(() => {
        window.__nativeTestResult({ requestId: id, ok: true, models: cfg.mode === 'anthropic' ? ['claude-sonnet-4-5', 'claude-haiku-4-5'] : ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4o'] });
      }, 20);
    },
    sendChat: () => {},
    cancelChat: () => {},
  };
  window.NativeIDE = N;
});
const page = await context.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
await page.goto('file:///' + pagePath.replace(/\\/g, '/'));
await page.waitForTimeout(300);

const chipBefore = await page.textContent('#model-chip');
await page.click('#btn-settings');
await page.waitForTimeout(150);
const providerOptions = await page.$$eval('#set-provider option', (els) => els.map((e) => e.value));
const baseReadonly = await page.$eval('#set-base', (e) => e.readOnly);
const thinkingHidden = await page.$eval('#set-thinking-row', (e) => e.hidden);
await page.screenshot({ path: path.join(root, 'data', 'mobile-settings-deepseek.png') });

// Switch to Anthropic, verify fields swap and test connection fills the datalist.
await page.selectOption('#set-provider', 'anthropic');
await page.waitForTimeout(100);
const keyAfterSwitch = await page.inputValue('#set-key');
const baseAfterSwitch = await page.inputValue('#set-base');
const previewAfterSwitch = await page.textContent('#set-base-preview');
await page.fill('#set-key', 'sk-ant-test');
await page.click('#btn-test-key');
await page.waitForTimeout(150);
const resultText = await page.textContent('#test-result');
const modelOptions = await page.$$eval('#model-list option', (els) => els.map((e) => e.value));
await page.screenshot({ path: path.join(root, 'data', 'mobile-settings-anthropic.png') });

// Save settings and verify the modal closes + chip updates.
await page.fill('#set-model', 'claude-sonnet-4-5');
await page.click('#btn-save-settings');
await page.waitForTimeout(150);
const modalHidden = await page.$eval('#settings-modal', (e) => e.hidden);
const chipAfter = await page.textContent('#model-chip');

// Custom provider: editable base URL & no-key allowed.
await page.click('#btn-settings');
await page.waitForTimeout(100);
await page.selectOption('#set-provider', 'custom');
const customBaseReadonly = await page.$eval('#set-base', (e) => e.readOnly);
const customKeyRequired = await page.inputValue('#set-key');
await page.fill('#set-base', 'http://127.0.0.1:11434/v1');
const customPreview = await page.textContent('#set-base-preview');
await page.screenshot({ path: path.join(root, 'data', 'mobile-settings-custom.png') });

// Chat composer should not crash without a key for custom (optional key).
await page.click('#settings-modal .sheet-head [data-close="settings"]');
await page.waitForTimeout(100);
const customModalHidden = await page.$eval('#settings-modal', (e) => e.hidden);

console.log(JSON.stringify({
  chipBefore,
  providerCount: providerOptions.length,
  hasAnthropic: providerOptions.includes('anthropic'),
  hasOpenai: providerOptions.includes('openai'),
  hasDeepSeekWeb: providerOptions.includes('deepseek-web'),
  baseReadonly,
  thinkingHiddenOnDeepSeek: thinkingHidden,
  keyAfterSwitch,
  baseAfterSwitch,
  previewAfterSwitch,
  resultText,
  modelOptions,
  modalHidden,
  chipAfter,
  customBaseReadonly,
  customKeyRequired,
  customPreview,
  customModalHidden,
  errors,
}, null, 2));
await browser.close();
