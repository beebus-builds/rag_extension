/**
 * DeepSeek IDE — mobile UI (runs inside the Android WebView).
 *
 * Native side (JavaScript bridge `window.NativeIDE`) owns the app-private
 * workspace, settings (API key), backups and the streaming DeepSeek API call.
 * This file is bundled by scripts/build-mobile.js into
 * android/app/src/main/assets/mobile/bundle.js — no network access besides
 * the native bridge, so it works from file://.
 */

import { EditorView, basicSetup } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { oneDark } from '@codemirror/theme-one-dark';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { diffLines } from 'diff';
import {
  parseEdits, buildIdePrompt, normalizeRelPath, rankPathsForPrompt,
  PROMPT_FILE_MAX_CHARS, PROMPT_FILES_TOTAL_CHARS,
} from '../src/edits.js';
import {
  parseToolCalls, formatToolResults, summarizeToolArgs,
  AGENT_MAX_STEPS, AGENT_MAX_TOOLS_PER_STEP,
} from '../src/toolProtocol.js';
import { PROVIDERS } from '../src/providerPresets.js';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const STORE_KEY = 'deepseek-ide-mobile-v1';
const TABS = ['files', 'editor', 'chat', 'changes'];
const MAX_HISTORY_TURNS = 12;
const MAX_MESSAGES_SAVED = 60;
const DIFF_ROW_LIMIT = 300;

// Shared provider presets with the desktop app (Chrome automation isn't available on mobile).
const MOBILE_PROVIDERS = PROVIDERS.filter((p) => p.mode !== 'web');
const PROVIDER_MAP = new Map(MOBILE_PROVIDERS.map((p) => [p.id, p]));
const DEFAULT_PROVIDER_ID = 'deepseek-api';

function defaultSettings() {
  return {
    provider: DEFAULT_PROVIDER_ID,
    keys: {},
    models: {},
    customBaseUrl: '',
    thinking: false,
    version: '0.2.2',
  };
}

const S = {
  settings: defaultSettings(),
  tree: [],
  buffers: new Map(),      // path -> { path, saved: string|null, content, dirty, isNew, state }
  activePath: null,
  pending: [],             // { id, path, content, oldContent, exists }
  expandedDiffs: new Set(),
  messages: [],            // { role, text, prompt?, reasoning?, editsCount? }
  busy: false,
  streamText: '',
  streamReasoning: '',
  streamStatus: '',
  requestId: 0,
  lastStreamRender: 0,
  tab: 'files',
  nextEditId: 1,
  testRequestId: 0,
  testProviderId: '',
  promptResolve: null,
  confirmResolve: null,
  agentTools: [],          // tool-call cards for the current/last agent run
  agentRun: null,          // { history, step } while an agent loop is active
};

let editor = null;
let toastTimer = null;
let requestSeq = 0;

/* ------------------------------ native bridge ------------------------------ */

const N = window.NativeIDE || null;

function bridgeAvailable() {
  return !!(N && typeof N.getTree === 'function');
}

function callRaw(method, ...args) {
  if (!bridgeAvailable()) throw new Error('Native bridge unavailable — run this inside the Android app.');
  const raw = N[method](...args);
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

function call(method, ...args) {
  const out = callRaw(method, ...args);
  if (out && out.ok === false) throw new Error(out.error || 'Operation failed');
  return out;
}

function toast(text, isError = false) {
  const el = $('toast');
  el.textContent = text;
  el.className = 'toast' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 5200 : 3000);
}

/* ------------------------------ persistence ------------------------------ */

function saveState() {
  try {
    const payload = {
      messages: S.messages.slice(-MAX_MESSAGES_SAVED),
      pending: S.pending,
      nextEditId: S.nextEditId,
    };
    localStorage.setItem(STORE_KEY, JSON.stringify(payload));
  } catch { /* storage full or unavailable — chat still works in memory */ }
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return;
    const p = JSON.parse(raw);
    if (Array.isArray(p.messages)) {
      S.messages = p.messages.filter((m) => m && typeof m.role === 'string' && typeof m.text === 'string');
    }
    if (Array.isArray(p.pending)) {
      S.pending = p.pending
        .filter((e) => e && typeof e.path === 'string' && typeof e.content === 'string')
        .map((e, i) => ({
          id: Number.isFinite(e.id) ? e.id : i + 1,
          path: e.path,
          content: e.content,
          oldContent: typeof e.oldContent === 'string' ? e.oldContent : '',
          exists: !!e.exists,
        }));
    }
    const maxPendingId = S.pending.reduce((m, e) => Math.max(m, e.id), 0);
    S.nextEditId = Math.max(1, Number.isFinite(p.nextEditId) ? p.nextEditId : 1, maxPendingId + 1);
  } catch { /* ignore corrupt state */ }
}

/* ------------------------------ view / tabs ------------------------------ */

function setTab(name) {
  if (!TABS.includes(name)) name = 'files';
  S.tab = name;
  for (const t of TABS) $('view-' + t).classList.toggle('active', t === name);
  for (const btn of document.querySelectorAll('#tabbar .tab')) {
    btn.classList.toggle('active', btn.dataset.tab === name);
  }
  if (name === 'editor') {
    requestAnimationFrame(() => { try { editor.requestMeasure(); } catch { /* not ready */ } });
  } else if (name === 'chat') {
    scrollChatToBottom();
  }
}

function scrollChatToBottom() {
  const log = $('chat-log');
  log.scrollTop = log.scrollHeight;
}

/* ------------------------------ file icons ------------------------------ */

function fileIcon(name) {
  const ext = String(name).toLowerCase().split('.').pop();
  if (['js', 'mjs', 'cjs'].includes(ext)) return 'JS';
  if (['jsx', 'tsx'].includes(ext)) return 'JSX';
  if (ext === 'ts') return 'TS';
  if (['html', 'htm'].includes(ext)) return '<>';
  if (['css', 'scss', 'less'].includes(ext)) return '#';
  if (ext === 'json') return '{}';
  if (['md', 'mdx'].includes(ext)) return 'MD';
  if (ext === 'py') return 'PY';
  if (['yml', 'yaml'].includes(ext)) return 'YML';
  if (ext === 'sh' || ext === 'ps1' || ext === 'bat') return '$_';
  return '·';
}

function langExtFor(path) {
  const ext = String(path).toLowerCase().split('.').pop();
  if (['js', 'mjs', 'cjs'].includes(ext)) return javascript();
  if (ext === 'jsx') return javascript({ jsx: true });
  if (ext === 'ts') return javascript({ typescript: true });
  if (ext === 'tsx') return javascript({ typescript: true, jsx: true });
  if (['html', 'htm', 'vue', 'svelte'].includes(ext)) return html();
  if (['css', 'scss', 'less'].includes(ext)) return css();
  if (ext === 'json') return json();
  if (['md', 'mdx'].includes(ext)) return markdown();
  if (ext === 'py') return python();
  return [];
}

/* ------------------------------ editor ------------------------------ */

function initEditor() {
  editor = new EditorView({
    state: EditorState.create({
      doc: '',
      extensions: [basicSetup, oneDark, EditorView.editable.of(false)],
    }),
    parent: $('editor-host'),
  });
}

function makeBufferState(buf) {
  return EditorState.create({
    doc: buf.content,
    extensions: [
      basicSetup,
      oneDark,
      langExtFor(buf.path),
      EditorView.updateListener.of((u) => {
        if (!u.docChanged) return;
        buf.content = u.state.doc.toString();
        buf.state = u.state;
        buf.dirty = buf.content !== (buf.saved ?? '');
        if (buf.path === S.activePath) updateEditorBar();
      }),
    ],
  });
}

function activeBuffer() {
  return S.activePath ? S.buffers.get(S.activePath) || null : null;
}

function updateEditorBar() {
  const buf = activeBuffer();
  $('editor-path').textContent = buf ? buf.path : 'No file open';
  $('editor-empty').hidden = !!buf;
  if (buf) {
    $('btn-save').disabled = !(buf.dirty || buf.isNew);
    $('btn-close-editor').disabled = false;
    $('editor-dirty').hidden = !(buf.dirty || buf.isNew);
  } else {
    $('btn-save').disabled = true;
    $('btn-close-editor').disabled = true;
    $('editor-dirty').hidden = true;
  }
  highlightTree();
}

function highlightTree() {
  for (const row of document.querySelectorAll('#tree .file-row')) {
    row.classList.toggle('active', row.dataset.path === S.activePath);
  }
}

function clearEditor() {
  S.activePath = null;
  if (editor) {
    editor.setState(EditorState.create({
      doc: '',
      extensions: [basicSetup, oneDark, EditorView.editable.of(false)],
    }));
  }
  updateEditorBar();
}

async function openFile(path, { switchTab = true } = {}) {
  if (!path) return;
  if (!S.buffers.has(path)) {
    const r = callRaw('readFile', path);
    if (!r || r.ok === false) {
      toast((r && r.error) || 'Could not open file', true);
      return;
    }
    const content = r.content || '';
    const buf = { path, saved: content, content, dirty: false, isNew: false, state: null };
    buf.state = makeBufferState(buf);
    S.buffers.set(path, buf);
  }
  const cur = activeBuffer();
  if (cur) cur.state = editor.state;
  const buf = S.buffers.get(path);
  S.activePath = path;
  editor.setState(buf.state);
  updateEditorBar();
  if (switchTab) setTab('editor');
}

function activateBuffer(path) {
  const buf = S.buffers.get(path);
  if (!buf) return;
  const cur = activeBuffer();
  if (cur && cur.path !== path) cur.state = editor.state;
  S.activePath = path;
  editor.setState(buf.state);
  updateEditorBar();
}

function closeActiveBuffer(force = false) {
  const buf = activeBuffer();
  if (!buf) return true;
  if (!force && (buf.dirty || buf.isNew)) {
    askConfirm({
      title: 'Close without saving?',
      text: `<b>${esc(buf.path)}</b> has unsaved changes. They will be lost.`,
      okLabel: 'Discard',
    }).then((ok) => { if (ok) doCloseActive(); });
    return false;
  }
  doCloseActive();
  return true;
}

function doCloseActive() {
  const buf = activeBuffer();
  if (!buf) return;
  S.buffers.delete(buf.path);
  const nextPath = [...S.buffers.keys()][0] || null;
  if (nextPath) activateBuffer(nextPath);
  else clearEditor();
}

function saveActive() {
  const buf = activeBuffer();
  if (!buf || !(buf.dirty || buf.isNew)) return;
  try {
    call('writeFile', buf.path, buf.content);
    buf.saved = buf.content;
    buf.dirty = false;
    buf.isNew = false;
    updateEditorBar();
    toast(`Saved ${buf.path}`);
  } catch (e) {
    toast(e.message, true);
  }
}

/** Replace a buffer's content after an external write (apply / delete). */
function resetBuffer(path, content) {
  const buf = S.buffers.get(path);
  if (!buf) return;
  buf.saved = content;
  buf.content = content;
  buf.dirty = false;
  buf.isNew = false;
  buf.state = makeBufferState(buf);
  if (S.activePath === path) editor.setState(buf.state);
}

function dropBuffersFor(path) {
  const removed = [];
  for (const p of [...S.buffers.keys()]) {
    if (p === path || p.startsWith(path + '/')) { S.buffers.delete(p); removed.push(p); }
  }
  if (S.activePath && removed.includes(S.activePath)) {
    const nextPath = [...S.buffers.keys()][0] || null;
    if (nextPath) activateBuffer(nextPath);
    else clearEditor();
  }
}

/* ------------------------------ files view ------------------------------ */

function reloadTree() {
  try {
    const out = call('getTree');
    S.tree = Array.isArray(out.tree) ? out.tree : [];
  } catch (e) {
    S.tree = [];
    toast(e.message, true);
  }
  renderTree();
}

function flattenTree(nodes, depth, out) {
  for (const n of nodes || []) {
    out.push({ ...n, depth });
    if (n.type === 'dir' && Array.isArray(n.children)) flattenTree(n.children, depth + 1, out);
  }
  return out;
}

function countFiles(nodes) {
  let n = 0;
  for (const x of nodes || []) {
    if (x.type === 'file') n++;
    else if (Array.isArray(x.children)) n += countFiles(x.children);
  }
  return n;
}

function renderTree() {
  const host = $('tree');
  const rows = flattenTree(S.tree, 0, []);
  const total = countFiles(S.tree);
  $('files-sub').textContent = total === 1 ? '1 file · private app storage' : `${total} files · private app storage`;
  if (!rows.length) {
    host.innerHTML = '<div class="tree-empty">No files yet. Tap <b>New file</b> to create one.</div>';
    return;
  }
  let html = '';
  for (const n of rows) {
    const pad = 8 + n.depth * 18;
    if (n.type === 'dir') {
      html += `<div class="dir-row" style="padding-left:${pad}px"><span class="dir-ico">📁</span><span>${esc(n.name)}</span></div>`;
    } else {
      html += `<div class="file-row${n.path === S.activePath ? ' active' : ''}" data-path="${esc(n.path)}" style="padding-left:${pad - 4}px">
        <button class="file-main" data-action="open-file" data-path="${esc(n.path)}">
          <span class="file-ico">${esc(fileIcon(n.name))}</span>
          <span class="file-name">${esc(n.name)}</span>
          <span class="file-path">${esc(n.path)}</span>
        </button>
        <button class="file-del" data-action="delete-file" data-path="${esc(n.path)}" aria-label="Delete ${esc(n.path)}" title="Delete">🗑</button>
      </div>`;
    }
  }
  host.innerHTML = html;
}

async function newFile() {
  const raw = await askPrompt({
    title: 'New file',
    text: 'Enter a project-relative path, for example <b>src/app.js</b>. Folders are created automatically.',
    placeholder: 'src/app.js',
    okLabel: 'Create',
  });
  if (raw == null) return;
  const path = normalizeRelPath(raw);
  if (!path) { toast('Invalid file path. Use a relative path like src/app.js', true); return; }
  const r = callRaw('readFile', path);
  if (r && r.ok) {
    toast('That file already exists — opening it');
    openFile(path);
    return;
  }
  const buf = { path, saved: '', content: '', dirty: false, isNew: true, state: null };
  buf.state = makeBufferState(buf);
  S.buffers.set(path, buf);
  S.activePath = path;
  editor.setState(buf.state);
  updateEditorBar();
  setTab('editor');
  requestAnimationFrame(() => { try { editor.focus(); } catch { /* ignore */ } });
}

function deleteFile(path) {
  askConfirm({
    title: 'Delete file?',
    text: `<b>${esc(path)}</b> will be removed from the project. A backup is kept on this device.`,
    okLabel: 'Delete',
  }).then((ok) => {
    if (!ok) return;
    try {
      const out = call('deletePath', path);
      dropBuffersFor(path);
      S.pending = S.pending.filter((e) => e.path !== path && !e.path.startsWith(path + '/'));
      renderPending();
      saveState();
      reloadTree();
      toast(`Deleted ${path}` + (out.backupsDir ? ' · backup saved' : ''));
    } catch (e) {
      toast(e.message, true);
    }
  });
}

/* ------------------------------ chat rendering ------------------------------ */

function renderAssistantBody(raw) {
  const re = /^[ \t]*```([^\n`]*)\n([\s\S]*?)\n?[ \t]*```[ \t]*$/gm;
  const renderText = (t) => esc(t)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\n{2,}/g, '<br><br>')
    .replace(/\n/g, '<br>');
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(raw))) {
    out += renderText(raw.slice(last, m.index));
    const info = m[1].trim();
    const body = m[2];
    const firstInfo = info.split(/\s+/)[0].toLowerCase();
    if (firstInfo === 'tool' || firstInfo === 'tool_call' || firstInfo === 'toolcall') {
      out += '<div class="tool-fence-chip">⚙ tool call</div>';
      last = re.lastIndex;
      continue;
    }
    const isEdit = /\bpath\s*=/i.test(info) || /^(edit|edit_file|file|write|create|update|replace)\b/i.test(info);
    if (isEdit) {
      let p = (info.match(/\bpath\s*=\s*([^\s]+)/i) || [])[1] || info.replace(/^\w+\s*[:\-]?\s*/, '').split(/\s+/)[0] || 'file';
      p = p.replace(/[`'"]/g, '');
      const lines = body.split('\n').length;
      out += `<div class="edit-placeholder">📄 <b>${esc(p)}</b> · ${lines} line${lines === 1 ? '' : 's'} · proposed change (review in Changes)</div>`;
    } else {
      out += `<pre class="chat-pre"><code>${esc(body)}</code></pre>`;
    }
    last = re.lastIndex;
  }
  out += renderText(raw.slice(last));
  return out;
}

function chatEmptyHtml() {
  return `<div class="chat-empty">
    <b>Ask DeepSeek to build or change something in your project.</b><br><br>
    For example: <span class="ex">“Create src/hello.js that exports a greet(name) function and prints Hello.”</span><br><br>
    The reply streams in here. Any file changes DeepSeek proposes are parsed and listed under <b>Changes</b> for you to review, diff and apply. Nothing is written until you tap <b>Apply</b>.
  </div>`;
}

function renderChat() {
  const log = $('chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 160;
  let html = '';
  if (!S.messages.length && !S.busy) html = chatEmptyHtml();
  for (const msg of S.messages) {
    if (msg.role === 'user') {
      html += `<div class="msg user"><div class="msg-role">You</div><div class="msg-body">${esc(msg.text).replace(/\n/g, '<br>')}</div></div>`;
    } else if (msg.role === 'assistant') {
      const meta = [];
      if (msg.editsCount) meta.push(`${msg.editsCount} change${msg.editsCount === 1 ? '' : 's'} proposed`);
      if (msg.agent) meta.push('agent');
      const reasoning = msg.reasoning
        ? `<details class="reasoning"><summary>Reasoning (${msg.reasoning.length.toLocaleString()} chars)</summary><div class="msg-thinking">${esc(msg.reasoning)}</div></details>`
        : '';
      html += `<div class="msg assistant"><div class="msg-role">Assistant</div>${reasoning}<div class="msg-body">${renderAssistantBody(msg.text || '')}</div>`
        + (meta.length ? `<div class="msg-meta">${esc(meta.join(' · '))}</div>` : '') + '</div>';
    } else if (msg.role === 'error') {
      html += `<div class="msg error"><div class="msg-role">Error${msg.code ? ' · ' + esc(msg.code) : ''}</div><div class="msg-body">${esc(msg.text)}</div></div>`;
    } else if (msg.role === 'note') {
      html += `<div class="msg note"><div class="msg-body">${esc(msg.text)}</div></div>`;
    }
  }
  html += renderMobileToolCards();
  if (S.busy) {
    html += `<div class="msg assistant streaming"><div class="msg-role">Assistant <span class="pulse"></span></div>`
      + `<div class="msg-status">${esc(S.streamStatus || 'Working…')}</div>`
      + (S.streamReasoning ? `<details class="reasoning" open><summary>Reasoning…</summary><div class="msg-thinking">${esc(S.streamReasoning.slice(-2000))}</div></details>` : '')
      + (S.streamText ? `<div class="msg-body stream-preview">${esc(S.streamText.slice(-1800)).replace(/\n/g, '<br>')}</div>` : '')
      + '</div>';
  }
  log.innerHTML = html;
  if (nearBottom || S.busy) log.scrollTop = log.scrollHeight;
}

const MOBILE_TOOL_ICONS = {
  list_dir: '📁', read_file: '📄', search: '🔍', write_file: '✍️', run_command: '⌨️',
};

function renderMobileToolCards() {
  let html = '';
  for (const t of S.agentTools) {
    const icon = MOBILE_TOOL_ICONS[t.tool] || '⚙️';
    const args = summarizeToolArgs(t.tool, t.args);
    const state = t.status === 'running' ? 'running…' : t.status === 'error' ? 'failed' : 'done';
    const cls = `tool-card ${t.status}${t.tool === 'write_file' ? ' write' : ''}${t.folded ? ' collapsed' : ''}`;
    html += `<div class="${cls}">
      <div class="tool-card-head">
        <span>${icon}</span>
        <span class="tool-name">${esc(t.tool)}</span>
        <span class="tool-args">${esc(args)}</span>
        <span class="tool-state">${state}</span>
      </div>
      ${t.output ? `<pre>${esc(t.output)}</pre>` : ''}
    </div>`;
  }
  return html;
}

function updateComposer() {
  const btn = $('send-btn');
  btn.textContent = S.busy ? 'Stop' : 'Send';
  btn.disabled = false;
  const hint = $('composer-hint');
  hint.textContent = S.busy ? (S.streamStatus || 'Waiting for DeepSeek…') : 'Idle';
  hint.classList.toggle('busy', S.busy);
}

/* ------------------------------ chat events ------------------------------ */

function messageText(ev) {
  return ev && typeof ev.message === 'string' ? ev.message : 'Something went wrong';
}

window.__nativeChatEvent = function handleNativeChatEvent(ev) {
  if (!ev || ev.requestId !== S.requestId) return;
  if (S.agentRun) { handleAgentChatEvent(ev); return; }
  if (ev.type === 'thinking') {
    S.streamStatus = 'Thinking…';
    updateComposer();
  } else if (ev.type === 'reasoning') {
    S.streamReasoning = ev.text || '';
    if (S.streamStatus !== 'Thinking…') { S.streamStatus = 'Thinking…'; updateComposer(); }
    const now = Date.now();
    if (now - S.lastStreamRender > 350) {
      S.lastStreamRender = now;
      renderChat();
    }
  } else if (ev.type === 'delta') {
    S.streamText = ev.text || '';
    if (S.streamText) S.streamTextHadOutput = true;
    if (S.streamStatus !== 'Writing reply…') { S.streamStatus = 'Writing reply…'; updateComposer(); }
    const now = Date.now();
    if (now - S.lastStreamRender > 350) {
      S.lastStreamRender = now;
      renderChat();
    }
  } else if (ev.type === 'done') {
    finishAssistant(ev.reply || '', ev.finishReason || null, ev.reasoning || '');
  } else if (ev.type === 'error') {
    S.busy = false;
    S.streamText = '';
    S.streamReasoning = '';
    S.streamStatus = '';
    if (ev.code === 'CANCELLED') {
      S.messages.push({ role: 'note', text: S.streamTextHadOutput ? 'Stopped. Partial reply discarded.' : 'Stopped.' });
    } else {
      S.messages.push({ role: 'error', code: ev.code || 'ERROR', text: messageText(ev) });
    }
    renderChat();
    updateComposer();
    saveState();
    if (ev.code === 'NO_API_KEY') openSettings();
  }
};

function finishAssistant(reply, finishReason, reasoning, opts = {}) {
  const raw = String(reply || '');
  const reason = String(reasoning || '').trim();
  S.busy = false;
  S.streamText = '';
  S.streamReasoning = '';
  S.streamStatus = '';
  S.streamTextHadOutput = false;

  const edits = parseEdits(raw);
  const applied = [];
  for (const ed of edits) {
    if (!ed || !ed.path) continue;
    let exists = false;
    let oldContent = '';
    const r = callRaw('readFile', ed.path);
    if (r && r.ok) { exists = true; oldContent = r.content || ''; }
    const existing = S.pending.find((p) => p.path === ed.path);
    if (existing) {
      existing.content = ed.content;
      existing.oldContent = oldContent;
      existing.exists = exists;
    } else {
      S.pending.push({ id: S.nextEditId++, path: ed.path, content: ed.content, oldContent, exists });
    }
    applied.push(ed.path);
  }
  if (raw) {
    S.messages.push({ role: 'assistant', text: raw, reasoning: reason, editsCount: edits.length, agent: !!opts.agent });
  }
  if (edits.length) {
    S.messages.push({ role: 'note', text: `${edits.length} file change${edits.length === 1 ? '' : 's'} proposed: ${applied.join(', ')}. Open Changes to review and apply.` });
    toast(`${edits.length} change${edits.length === 1 ? '' : 's'} proposed — review in Changes`);
  } else if (raw && !opts.agent) {
    if (finishReason && finishReason !== 'stop') {
      S.messages.push({ role: 'note', text: `Reply ended early (${finishReason}). If it was cut off, tap Send again or ask DeepSeek to continue.` });
    } else {
      S.messages.push({ role: 'note', text: 'No file changes were found in this reply. If you asked for an edit, DeepSeek may not have used the edit block format.' });
    }
  } else if (!raw) {
    S.messages.push({ role: 'error', code: 'EMPTY_REPLY', text: 'DeepSeek returned an empty reply. Try again.' });
  }
  renderChat();
  updateComposer();
  renderPending();
  saveState();
}

/* ------------------------------ sending ------------------------------ */

function buildHistory() {
  const turns = [];
  for (const m of S.messages) {
    if (m.role === 'user') {
      turns.push({ role: 'user', content: m.prompt || m.text || '' });
    } else if (m.role === 'assistant' && m.text) {
      turns.push({ role: 'assistant', content: m.text });
    }
  }
  // Keep the most recent turns, starting with a user turn, merging consecutive
  // user messages (can happen when a reply failed) so roles alternate.
  let recent = turns.slice(-MAX_HISTORY_TURNS);
  while (recent.length && recent[0].role !== 'user') recent.shift();
  const merged = [];
  for (const t of recent) {
    const last = merged[merged.length - 1];
    if (last && last.role === t.role) last.content += '\n\n' + t.content;
    else merged.push({ ...t });
  }
  while (merged.length && merged[merged.length - 1].role !== 'assistant') merged.pop();
  return merged;
}

/** Read project text files ranked by relevance, within the same prompt budget as desktop. */
function collectProjectFiles(query, activePath, includeActive) {
  const paths = [];
  (function walk(nodes) {
    for (const n of nodes || []) {
      if (n.type === 'file') paths.push(n.path);
      else if (Array.isArray(n.children)) walk(n.children);
    }
  })(S.tree);
  const excluded = includeActive && activePath ? activePath : null;
  const ranked = rankPathsForPrompt(paths, { query, activePath: excluded });
  const files = [];
  const omitted = [];
  let used = 0;
  const maxFiles = 40;
  for (const p of ranked) {
    if (files.length >= maxFiles || used >= PROMPT_FILES_TOTAL_CHARS) { omitted.push(p); continue; }
    let r;
    try { r = callRaw('readFile', p); } catch { r = null; }
    if (!r || r.ok === false || typeof r.content !== 'string') continue;
    if (r.content.includes('\0')) continue; // skip binary files
    const cap = Math.min(PROMPT_FILE_MAX_CHARS, PROMPT_FILES_TOTAL_CHARS - used);
    let content = r.content;
    let truncated = false;
    if (content.length > cap) { content = content.slice(0, cap); truncated = true; }
    used += content.length;
    files.push({ path: p, content, truncated });
  }
  return { files, omitted };
}

function sendChat() {
  if (S.busy) return;
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  const provider = activeProvider();
  const requiresKey = provider.requiresKey !== false && !provider.keyless;
  if (requiresKey && !providerKey(provider)) {
    toast(`Add your ${provider.name} API key in Settings first`, true);
    openSettings();
    return;
  }
  const baseUrl = providerBase(provider);
  if (!baseUrl) {
    toast(`Enter the ${provider.name} base URL in Settings first`, true);
    openSettings();
    return;
  }
  if (!providerModel(provider)) {
    toast(`Choose a model for ${provider.name} in Settings first`, true);
    openSettings();
    return;
  }

  if ($('agent-toggle').checked) {
    startAgentRun(text, provider);
    return;
  }

  const buf = activeBuffer();
  const includeActive = $('include-active').checked;
  const active = includeActive && buf ? { path: buf.path, content: buf.content } : null;
  const fileCtx = collectProjectFiles(text, buf?.path || null, includeActive);
  const prompt = buildIdePrompt({
    userMessage: text,
    projectName: 'My Mobile Project',
    active,
    tree: S.tree,
    files: fileCtx.files,
    omittedFiles: fileCtx.omitted,
    includeContext: true,
  });

  const history = buildHistory();
  history.push({ role: 'user', content: prompt });
  const config = chatConfigFor(provider);

  S.messages.push({ role: 'user', text, prompt });
  S.requestId = ++requestSeq;
  S.busy = true;
  S.streamText = '';
  S.streamReasoning = '';
  S.streamStatus = fileCtx.files.length
    ? `Sending ${fileCtx.files.length} project file${fileCtx.files.length === 1 ? '' : 's'} to ${provider.name}…`
    : `Sending to ${provider.name}…`;
  S.streamTextHadOutput = false;
  S.lastStreamRender = 0;
  input.value = '';
  autoResizeInput();
  renderChat();
  updateComposer();
  saveState();
  scrollChatToBottom();

  try {
    if (!bridgeAvailable()) throw new Error('Native bridge unavailable');
    N.sendChat(S.requestId, JSON.stringify(history), JSON.stringify(config));
  } catch (e) {
    S.busy = false;
    S.streamStatus = '';
    S.messages.push({ role: 'error', code: 'BRIDGE', text: e.message || String(e) });
    renderChat();
    updateComposer();
    saveState();
  }
}

function stopChat() {
  if (!S.busy) return;
  try { if (bridgeAvailable()) N.cancelChat(); } catch { /* ignore */ }
}

/* ------------------------------ agent mode (tool loop) ------------------------------ */

let mobileToolSeq = 0;

/** Execute one agent tool call through the native bridge (synchronous). */
function runMobileTool(call) {
  switch (call.tool) {
    case 'list_dir': return mobileListDir(call.args);
    case 'read_file': return mobileReadFile(call.args);
    case 'search': return mobileSearch(call.args);
    case 'write_file': return mobileWriteFile(call.args);
    case 'run_command':
      return { ok: false, summary: 'unavailable', output: 'run_command is not available on Android — the app cannot run shell commands. Use read_file, search, list_dir and write_file instead.' };
    default:
      return { ok: false, summary: 'error', output: `Unknown tool: ${call.tool}. Available on mobile: list_dir, read_file, search, write_file.` };
  }
}

function mobileListDir(args) {
  const rel = normalizeRelPath(args?.path || '.') || '';
  let nodes = S.tree;
  if (rel) {
    let found = null;
    (function walk(list) {
      for (const n of list || []) {
        if (found) return;
        if (n.type === 'dir' && n.path === rel) { found = n; return; }
        if (Array.isArray(n.children)) walk(n.children);
      }
    })(S.tree);
    if (!found) return { ok: false, summary: 'error', output: `No such directory: ${rel}` };
    nodes = found.children || [];
  }
  const lines = nodes.slice(0, 300).map((n) => `${n.type === 'dir' ? '[dir] ' : '[file] '}${n.path}`);
  return { ok: true, summary: `${lines.length} entries`, output: lines.join('\n') || '(empty directory)' };
}

function mobileReadFile(args) {
  const rel = normalizeRelPath(args?.path);
  if (!rel) return { ok: false, summary: 'error', output: `Invalid or missing path: ${args?.path}` };
  let r;
  try { r = callRaw('readFile', rel); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || r.ok === false) return { ok: false, summary: 'error', output: `Cannot read ${rel}: ${(r && r.error) || 'unknown error'}` };
  const content = String(r.content ?? '');
  if (content.includes('\0')) return { ok: false, summary: 'error', output: `${rel} is a binary file` };
  const lines = content.split('\n');
  const start = Math.max(1, Number(args?.startLine) || 1);
  const end = Math.min(lines.length, Number(args?.endLine) || lines.length);
  const numbered = lines.slice(start - 1, end).map((l, i) => `${String(start + i).padStart(5, ' ')}| ${l}`).join('\n');
  const out = `${rel} · lines ${start}-${end} of ${lines.length}\n${numbered}`;
  const capped = out.length > 12000 ? out.slice(0, 12000) + '\n... (truncated)' : out;
  return { ok: true, summary: `read ${rel} (${end - start + 1} lines)`, output: capped };
}

function mobileSearch(args) {
  const q = String(args?.query ?? '');
  if (!q.trim()) return { ok: false, summary: 'error', output: 'Missing search query' };
  const scope = normalizeRelPath(args?.path) || null;
  let re;
  try {
    const source = args?.regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(source, args?.caseSensitive ? 'g' : 'gi');
  } catch (e) { return { ok: false, summary: 'error', output: `Invalid regular expression: ${e.message}` }; }
  const paths = [];
  (function walk(nodes) {
    for (const n of nodes || []) {
      if (n.type === 'file') paths.push(n.path);
      else if (Array.isArray(n.children)) walk(n.children);
    }
  })(S.tree);
  const lines = [];
  let matches = 0;
  let filesRead = 0;
  for (const p of paths) {
    if (matches >= 60) break;
    if (scope && !p.startsWith(scope.replace(/\/$/, '') + '/')) continue;
    if (filesRead >= 200) { lines.push('... (search stopped: too many files)'); break; }
    let r;
    try { r = callRaw('readFile', p); } catch { r = null; }
    filesRead++;
    if (!r || r.ok === false || typeof r.content !== 'string') continue;
    if (r.content.includes('\0')) continue;
    const textLines = r.content.split('\n');
    for (let i = 0; i < textLines.length && matches < 60; i++) {
      re.lastIndex = 0;
      const m = re.exec(textLines[i]);
      if (m && m[0]) {
        matches++;
        lines.push(`${p}:${i + 1}: ${textLines[i].trim().slice(0, 140)}`);
      }
    }
  }
  return {
    ok: true,
    summary: matches ? `${matches} match(es)` : `no matches for "${q.slice(0, 40)}"`,
    output: lines.join('\n') || 'No matches found.',
  };
}

function mobileWriteFile(args) {
  const rel = normalizeRelPath(args?.path);
  if (!rel) return { ok: false, summary: 'error', output: `Invalid or missing path: ${args?.path}` };
  if (typeof args?.content !== 'string') return { ok: false, summary: 'error', output: `Missing content for ${rel}` };
  let r;
  try { r = callRaw('applyEdits', JSON.stringify([{ path: rel, content: args.content }])); } catch (e) { r = { ok: false, error: e.message }; }
  if (!r || r.ok === false) return { ok: false, summary: 'error', output: `Write failed for ${rel}: ${(r && r.error) || 'unknown error'}` };
  const created = r.applied && r.applied[0] ? r.applied[0].created : false;
  return {
    ok: true,
    summary: `${created ? 'created' : 'updated'} ${rel}`,
    output: `${created ? 'File created' : 'File overwritten'}: ${rel}\n${args.content.split('\n').length} lines written.${r.backupsDir ? ' Previous version backed up.' : ''}`,
  };
}

/** Refresh tree + editor buffer after the agent wrote a file. */
function afterMobileWrite(rel) {
  if (!rel) return;
  try { reloadTree(); } catch { /* ignore */ }
  const buf = S.buffers.get(rel);
  if (buf && !buf.dirty) {
    let r;
    try { r = callRaw('readFile', rel); } catch { r = null; }
    if (r && r.ok && typeof r.content === 'string') {
      buf.saved = r.content;
      buf.content = r.content;
      if (S.activePath === rel) {
        buf.state = makeBufferState(buf);
        editor.setState(buf.state);
      }
    }
  }
}

function startAgentRun(text, provider) {
  const buf = activeBuffer();
  const includeActive = $('include-active').checked;
  const active = includeActive && buf ? { path: buf.path, content: buf.content } : null;
  const fileCtx = collectProjectFiles(text, buf?.path || null, includeActive);
  const firstPrompt = buildIdePrompt({
    userMessage: text,
    projectName: 'My Mobile Project',
    active,
    tree: S.tree,
    files: fileCtx.files,
    omittedFiles: fileCtx.omitted,
    includeContext: true,
    agent: true,
  });
  S.agentRun = { history: [{ role: 'user', content: firstPrompt }], step: 0, provider };
  S.agentTools = [];
  S.busy = true;
  S.streamText = '';
  S.streamReasoning = '';
  S.streamStatus = 'Agent: preparing the project context…';
  S.streamTextHadOutput = false;
  S.lastStreamRender = 0;
  S.messages.push({ role: 'user', text });
  const input = $('chat-input');
  input.value = '';
  autoResizeInput();
  renderChat();
  updateComposer();
  saveState();
  scrollChatToBottom();
  agentNextStep();
}

function agentNextStep() {
  const run = S.agentRun;
  if (!run) return;
  if (run.step >= AGENT_MAX_STEPS) {
    endAgentRun({ note: `Agent stopped after ${AGENT_MAX_STEPS} steps without a final answer. Tap Send again to continue.` });
    return;
  }
  run.step++;
  S.requestId = ++requestSeq;
  S.busy = true;
  S.streamText = '';
  S.streamStatus = `Agent: step ${run.step} of ${AGENT_MAX_STEPS}…`;
  renderChat();
  updateComposer();
  try {
    if (!bridgeAvailable()) throw new Error('Native bridge unavailable');
    N.sendChat(S.requestId, JSON.stringify(run.history), JSON.stringify(chatConfigFor(run.provider)));
  } catch (e) {
    endAgentRun({ error: { code: 'BRIDGE', text: e.message || String(e) } });
  }
}

function endAgentRun({ note = '', error = null } = {}) {
  S.agentRun = null;
  S.busy = false;
  S.streamText = '';
  S.streamReasoning = '';
  S.streamStatus = '';
  if (note) S.messages.push({ role: 'note', text: note });
  if (error) S.messages.push({ role: 'error', code: error.code, text: error.text });
  renderChat();
  updateComposer();
  saveState();
}

function handleAgentChatEvent(ev) {
  const run = S.agentRun;
  if (!run) return;
  if (ev.type === 'thinking') {
    S.streamStatus = 'Thinking…';
    updateComposer();
  } else if (ev.type === 'reasoning') {
    S.streamReasoning = ev.text || '';
    const now = Date.now();
    if (now - S.lastStreamRender > 350) { S.lastStreamRender = now; renderChat(); }
  } else if (ev.type === 'delta') {
    S.streamText = ev.text || '';
    if (S.streamText) S.streamTextHadOutput = true;
    if (S.streamStatus !== 'Writing reply…') { S.streamStatus = 'Writing reply…'; updateComposer(); }
    const now = Date.now();
    if (now - S.lastStreamRender > 350) { S.lastStreamRender = now; renderChat(); }
  } else if (ev.type === 'done') {
    agentGotReply(ev.reply || '');
  } else if (ev.type === 'error') {
    if (ev.code === 'CANCELLED') endAgentRun({ note: 'Agent stopped.' });
    else endAgentRun({ error: { code: ev.code || 'ERROR', text: messageText(ev) } });
  }
}

function agentGotReply(reply) {
  const run = S.agentRun;
  if (!run) return;
  const raw = String(reply || '');
  const reasoning = S.streamReasoning || '';
  run.history.push({ role: 'assistant', content: raw });
  S.streamText = '';
  S.streamReasoning = '';
  const calls = parseToolCalls(raw);
  if (!calls.length) {
    // Final answer — display it like a normal reply (edit blocks still go to Changes).
    S.agentRun = null;
    finishAssistant(raw, 'stop', reasoning, { agent: true });
    return;
  }
  S.busy = true;
  const results = [];
  for (const call of calls.slice(0, AGENT_MAX_TOOLS_PER_STEP)) {
    const card = { id: `mt${++mobileToolSeq}`, tool: call.tool, args: call.args, status: 'running', output: '', folded: false };
    S.agentTools.push(card);
    renderChat();
    let result;
    try { result = runMobileTool(call); } catch (e) { result = { ok: false, summary: 'error', output: e.message || String(e) }; }
    card.status = result.ok ? 'done' : 'error';
    card.output = String(result.output || result.summary || '');
    card.folded = true;
    results.push({ tool: call.tool, args: call.args, result });
    if (call.tool === 'write_file' && result.ok) afterMobileWrite(normalizeRelPath(call.args?.path));
    renderChat();
  }
  run.history.push({ role: 'user', content: formatToolResults(results) });
  S.streamStatus = 'Agent: continuing…';
  agentNextStep();
}

function newChat() {
  if (S.busy) { toast('Wait for DeepSeek to finish, or tap Stop first.', true); return; }
  if (!S.messages.length) { setTab('chat'); return; }
  askConfirm({
    title: 'Start a new chat?',
    text: 'The conversation history in <b>Chat</b> will be cleared. Proposed changes in <b>Changes</b> and your files are kept.',
    okLabel: 'New chat',
  }).then((ok) => {
    if (!ok) return;
    S.messages = [];
    S.agentTools = [];
    S.agentRun = null;
    saveState();
    renderChat();
    setTab('chat');
    toast('New chat started');
  });
}

/* ------------------------------ changes / diff ------------------------------ */

function diffRows(ed) {
  const parts = diffLines(ed.oldContent || '', ed.content || '');
  const rows = [];
  let added = 0;
  let removed = 0;
  const pushLines = (text, cls, prefix) => {
    const lines = String(text).split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      rows.push({ cls, prefix, line });
    }
  };
  for (const p of parts) {
    const count = typeof p.count === 'number' ? p.count : p.value.split('\n').length - 1;
    if (p.added) { added += count; pushLines(p.value, 'add', '+'); }
    else if (p.removed) { removed += count; pushLines(p.value, 'del', '-'); }
    else pushLines(p.value, 'ctx', ' ');
  }
  return { rows, added, removed };
}

function renderDiff(ed) {
  const { rows, added, removed } = diffRows(ed);
  const expanded = S.expandedDiffs.has(ed.id);
  const show = expanded ? rows : rows.slice(0, DIFF_ROW_LIMIT);
  const body = show.map((r) => `<div class="dline ${r.cls}"><span class="sign">${r.prefix}</span><span class="dtext">${r.line ? esc(r.line) : '&nbsp;'}</span></div>`).join('');
  const summary = ed.exists
    ? `+${added} −${removed} line${added + removed === 1 ? '' : 's'}`
    : `new file · ${added} line${added === 1 ? '' : 's'}`;
  let more = '';
  if (rows.length > DIFF_ROW_LIMIT) {
    more = expanded
      ? `<button class="diff-more" data-action="collapse-diff" data-id="${ed.id}">Show less</button>`
      : `<button class="diff-more" data-action="expand-diff" data-id="${ed.id}">Show full diff (${rows.length} lines)</button>`;
  }
  return `<div class="diff-summary"><span>${summary}</span><span>${expanded ? 'full diff' : ''}</span></div><div class="diff${expanded ? ' expanded' : ''}">${body}${more}</div>`;
}

function renderPending() {
  const host = $('pending');
  const badge = $('changes-badge');
  const n = S.pending.length;
  if (n) { badge.hidden = false; badge.textContent = String(n); }
  else badge.hidden = true;
  $('changes-head-actions').hidden = !n;

  if (!n) {
    host.innerHTML = `<div class="pending-empty"><div class="big">⇄</div>
      No proposed changes yet.<br>
      Ask DeepSeek in <b>Chat</b> to create or edit files. Its file blocks appear here with a diff, and nothing is written until you tap <b>Apply</b>.
    </div>`;
    return;
  }
  let html = '';
  for (const ed of S.pending) {
    const badgeHtml = ed.exists ? '<span class="badge mod">modified</span>' : '<span class="badge new">new file</span>';
    html += `<div class="edit-card" data-id="${ed.id}">
      <div class="edit-head">
        <span class="edit-path">${esc(ed.path)}</span>${badgeHtml}
        <span class="edit-actions">
          <button class="btn tiny primary" data-action="apply-one" data-id="${ed.id}">Apply</button>
          <button class="btn tiny ghost" data-action="discard-one" data-id="${ed.id}">Discard</button>
        </span>
      </div>
      ${renderDiff(ed)}
    </div>`;
  }
  host.innerHTML = html;
}

function applyIds(ids) {
  const items = ids.map((id) => S.pending.find((e) => e.id === id)).filter(Boolean);
  if (!items.length) return;

  const dirtyTargets = items.filter((it) => {
    const b = S.buffers.get(it.path);
    return b && (b.dirty || b.isNew);
  });
  const doApply = () => {
    try {
      const out = call('applyEdits', JSON.stringify(items.map(({ path, content }) => ({ path, content }))));
      const done = new Set(items.map((it) => it.path));
      S.pending = S.pending.filter((e) => !done.has(e.path));
      for (const it of items) resetBuffer(it.path, it.content);
      for (const it of items) S.expandedDiffs.delete(it.id);
      renderPending();
      reloadTree();
      updateEditorBar();
      const applied = Array.isArray(out.applied) ? out.applied : [];
      const k = applied.length;
      toast(`Applied ${k} file${k === 1 ? '' : 's'}` + (out.backupsDir ? ' · backup saved on device' : ''));
      S.messages.push({
        role: 'note',
        text: `Applied: ${applied.map((a) => a.path + (a.created ? ' (new)' : '')).join(', ')}` + (out.backupsDir ? ` · previous versions backed up to ${out.backupsDir}` : ''),
      });
      renderChat();
      saveState();
    } catch (e) {
      toast(e.message, true);
    }
  };

  if (dirtyTargets.length) {
    askConfirm({
      title: 'Overwrite unsaved edits?',
      text: `You have unsaved changes in <b>${esc(dirtyTargets.map((d) => d.path).join(', '))}</b>. Applying will replace them with DeepSeek's version.`,
      okLabel: 'Overwrite',
    }).then((ok) => { if (ok) doApply(); });
  } else {
    doApply();
  }
}

function discardIds(ids) {
  const set = new Set(ids);
  for (const id of ids) S.expandedDiffs.delete(id);
  S.pending = S.pending.filter((e) => !set.has(e.id));
  renderPending();
  saveState();
}

/* ------------------------------ settings ------------------------------ */

function normalizeSettings(raw) {
  const out = defaultSettings();
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.provider === 'string' && PROVIDER_MAP.has(raw.provider)) out.provider = raw.provider;
  if (raw.keys && typeof raw.keys === 'object') {
    for (const [id, v] of Object.entries(raw.keys)) {
      if (PROVIDER_MAP.has(id) && typeof v === 'string' && v.trim()) out.keys[id] = v.trim();
    }
  }
  if (raw.models && typeof raw.models === 'object') {
    for (const [id, v] of Object.entries(raw.models)) {
      if (PROVIDER_MAP.has(id) && typeof v === 'string' && v.trim()) out.models[id] = v.trim();
    }
  }
  if (typeof raw.customBaseUrl === 'string') out.customBaseUrl = raw.customBaseUrl.trim().replace(/\/+$/, '');
  out.thinking = !!raw.thinking;
  if (typeof raw.version === 'string') out.version = raw.version;
  return out;
}

function activeProvider() {
  return PROVIDER_MAP.get(S.settings.provider) || MOBILE_PROVIDERS[0];
}
function providerModel(p) {
  return S.settings.models[p.id] || p.defaultModel || (p.models && p.models[0]) || '';
}
function providerKey(p) {
  return S.settings.keys[p.id] || '';
}
function providerBase(p) {
  return p.customBase ? (S.settings.customBaseUrl || '') : (p.baseUrl || '');
}
function providerRequiresKey(p) {
  return p.requiresKey !== false && !p.keyless;
}
function chatConfigFor(p) {
  return {
    providerId: p.id,
    name: p.name,
    mode: p.mode,
    baseUrl: providerBase(p),
    apiKey: providerKey(p),
    model: providerModel(p),
    thinking: !!S.settings.thinking,
    requiresKey: providerRequiresKey(p),
  };
}

function updateModelChip() {
  const p = activeProvider();
  const model = providerModel(p);
  $('model-chip').textContent = model || p.name;
}

function basePreview(base, mode) {
  const b = String(base || '').trim().replace(/\/+$/, '');
  if (!b) return mode === 'anthropic' ? '…/messages' : '…/chat/completions';
  if (b.endsWith('/chat/completions') || b.endsWith('/messages') || b.endsWith('/models')) return b;
  return b + (mode === 'anthropic' ? '/messages' : '/chat/completions');
}

/* ----- settings modal draft (per-provider keys/models, custom base) ----- */

let settingsDraft = null;
let refreshedModels = new Map(); // providerId -> string[]

function buildProviderSelect() {
  const sel = $('set-provider');
  const groups = [...new Set(MOBILE_PROVIDERS.map((p) => p.group || 'API providers'))];
  let html = '';
  for (const g of groups) {
    html += `<optgroup label="${esc(g)}">`;
    for (const p of MOBILE_PROVIDERS.filter((x) => (x.group || 'API providers') === g)) {
      html += `<option value="${esc(p.id)}">${esc(p.name)}</option>`;
    }
    html += '</optgroup>';
  }
  sel.innerHTML = html;
}

function draftProvider() {
  return (settingsDraft && PROVIDER_MAP.get(settingsDraft.provider)) || MOBILE_PROVIDERS[0];
}

function syncDraftFromForm() {
  if (!settingsDraft) return;
  const p = draftProvider();
  const key = $('set-key').value.trim();
  const model = $('set-model').value.trim();
  if (key) settingsDraft.keys[p.id] = key; else delete settingsDraft.keys[p.id];
  if (model) settingsDraft.models[p.id] = model; else delete settingsDraft.models[p.id];
  if (p.customBase) settingsDraft.customBaseUrl = $('set-base').value.trim().replace(/\/+$/, '');
  settingsDraft.thinking = $('set-thinking').checked;
}

function renderModelDatalist(p) {
  const extra = refreshedModels.get(p.id) || [];
  const merged = [...new Set([
    ...(p.models || []),
    ...extra,
    ...(settingsDraft && settingsDraft.models[p.id] ? [settingsDraft.models[p.id]] : []),
  ])];
  $('model-list').innerHTML = merged.map((m) => `<option value="${esc(m)}"></option>`).join('');
}

function loadProviderForm() {
  const p = draftProvider();
  $('set-provider').value = p.id;
  $('set-key').value = settingsDraft.keys[p.id] || '';
  $('set-key').type = 'password';
  $('btn-toggle-key').textContent = 'Show';
  $('set-model').value = settingsDraft.models[p.id] || p.defaultModel || (p.models && p.models[0]) || '';
  $('set-model').placeholder = p.defaultModel || (p.models && p.models[0]) || 'model id';
  const base = p.customBase ? (settingsDraft.customBaseUrl || p.baseUrl || '') : (p.baseUrl || '');
  $('set-base').value = base;
  $('set-base').readOnly = !p.customBase;
  $('set-base').classList.toggle('readonly', !p.customBase);
  $('set-base').placeholder = p.customBase ? 'http://192.168.1.10:11434/v1' : (p.baseUrl || '');
  $('set-base-preview').textContent = basePreview(base, p.mode);
  const requiresKey = providerRequiresKey(p);
  $('set-key').placeholder = requiresKey ? 'Paste your API key' : 'Optional for local servers';
  $('set-key-help').textContent = requiresKey
    ? `Stored only on this device and sent only to ${p.name}.`
    : 'Optional — leave blank for local servers such as Ollama or LM Studio.';
  const link = $('set-key-link');
  if (p.keyUrl) { link.href = p.keyUrl; link.hidden = false; } else { link.hidden = true; link.removeAttribute('href'); }
  $('set-provider-note').textContent = p.note || p.tagline || '';
  const showThinking = p.id === 'deepseek-api' || p.mode === 'anthropic' || p.id === 'custom';
  $('set-thinking-row').hidden = !showThinking;
  $('set-thinking').checked = !!settingsDraft.thinking;
  $('set-thinking-help').textContent = p.mode === 'anthropic'
    ? 'Ask Claude to stream extended thinking before the answer (supported models only).'
    : p.id === 'deepseek-api'
      ? 'Let DeepSeek reason before answering. Slower, better for tricky code.'
      : 'Sent as DeepSeek-style thinking; other servers simply ignore it.';
  renderModelDatalist(p);
}

function openSettings() {
  settingsDraft = {
    provider: S.settings.provider,
    keys: { ...S.settings.keys },
    models: { ...S.settings.models },
    customBaseUrl: S.settings.customBaseUrl,
    thinking: !!S.settings.thinking,
  };
  refreshedModels = new Map();
  S.testProviderId = '';
  $('app-version').textContent = 'v' + (S.settings.version || '0.2.2');
  $('test-result').textContent = '';
  $('test-result').className = 'test-result';
  $('btn-test-key').disabled = false;
  loadProviderForm();
  $('settings-modal').hidden = false;
}

function closeSettings() {
  $('settings-modal').hidden = true;
  settingsDraft = null;
}

function onProviderChange() {
  if (!settingsDraft) return;
  syncDraftFromForm();
  settingsDraft.provider = $('set-provider').value;
  $('test-result').textContent = '';
  $('test-result').className = 'test-result';
  $('btn-test-key').disabled = false;
  loadProviderForm();
}

function saveSettingsFromForm() {
  if (!settingsDraft) return;
  syncDraftFromForm();
  try {
    call('saveSettings', JSON.stringify({
      provider: settingsDraft.provider,
      keys: settingsDraft.keys,
      models: settingsDraft.models,
      customBaseUrl: settingsDraft.customBaseUrl,
      thinking: settingsDraft.thinking,
    }));
    const fresh = callRaw('getSettings');
    S.settings = normalizeSettings(fresh && fresh.ok !== false ? fresh : settingsDraft);
    updateModelChip();
    closeSettings();
    const p = activeProvider();
    const ready = (!providerRequiresKey(p) || !!providerKey(p)) && !!providerBase(p) && !!providerModel(p);
    toast(ready ? `Saved · ${p.name}` : `Saved — finish ${p.name} settings to chat`);
  } catch (e) {
    toast(e.message, true);
  }
}

function testConnectionFromForm() {
  if (!settingsDraft) return;
  syncDraftFromForm();
  const p = draftProvider();
  const res = $('test-result');
  const key = $('set-key').value.trim();
  const requiresKey = providerRequiresKey(p);
  if (requiresKey && !key) {
    res.className = 'test-result err';
    res.textContent = `Enter your ${p.name} API key first.`;
    return;
  }
  const base = p.customBase ? $('set-base').value.trim() : (p.baseUrl || '');
  if (!base) {
    res.className = 'test-result err';
    res.textContent = 'Enter the server base URL first.';
    return;
  }
  const id = ++S.testRequestId;
  S.testProviderId = p.id;
  res.className = 'test-result';
  res.textContent = 'Testing…';
  $('btn-test-key').disabled = true;
  try {
    callRaw('testConnection', id, JSON.stringify({
      providerId: p.id,
      name: p.name,
      mode: p.mode,
      baseUrl: base,
      apiKey: key,
      model: $('set-model').value.trim() || providerModel(p),
      requiresKey,
    }));
  } catch (e) {
    res.className = 'test-result err';
    res.textContent = e.message || String(e);
    $('btn-test-key').disabled = false;
  }
}

window.__nativeTestResult = function handleTestResult(r) {
  if (!r || r.requestId !== S.testRequestId) return;
  $('btn-test-key').disabled = false;
  if (!settingsDraft || S.testProviderId !== draftProvider().id) return;
  const p = draftProvider();
  const res = $('test-result');
  if (r.ok) {
    const models = Array.isArray(r.models) ? r.models : [];
    if (models.length) {
      refreshedModels.set(p.id, models);
      renderModelDatalist(p);
      const model = $('set-model').value.trim();
      const found = model && models.includes(model);
      const modelNote = model ? (found ? ` · ${model} found` : ` · ${model} not in the list (you can still try it)`) : '';
      res.textContent = `✓ Connected · ${models.length} model${models.length === 1 ? '' : 's'} available${modelNote}`;
    } else {
      res.textContent = `✓ Connected to ${p.name}.`;
    }
    res.className = 'test-result ok';
  } else {
    res.textContent = r.error || 'Connection failed.';
    res.className = 'test-result err';
  }
};

/* ------------------------------ prompt / confirm ------------------------------ */

function askPrompt({ title, text, placeholder = '', okLabel = 'OK', initial = '' }) {
  return new Promise((resolve) => {
    S.promptResolve = resolve;
    $('prompt-title').textContent = title;
    $('prompt-text').innerHTML = text || '';
    $('prompt-input').placeholder = placeholder;
    $('prompt-input').value = initial;
    $('prompt-error').hidden = true;
    $('prompt-ok').textContent = okLabel;
    $('prompt-modal').hidden = false;
    setTimeout(() => { try { $('prompt-input').focus(); } catch { /* ignore */ } }, 60);
  });
}

function closePrompt(value) {
  $('prompt-modal').hidden = true;
  const r = S.promptResolve;
  S.promptResolve = null;
  if (r) r(value);
}

function askConfirm({ title, text, okLabel = 'Confirm' }) {
  return new Promise((resolve) => {
    S.confirmResolve = resolve;
    $('confirm-title').textContent = title;
    $('confirm-text').innerHTML = text || '';
    $('confirm-ok').textContent = okLabel;
    $('confirm-modal').hidden = false;
  });
}

function closeConfirm(value) {
  $('confirm-modal').hidden = true;
  const r = S.confirmResolve;
  S.confirmResolve = null;
  if (r) r(value);
}

/** Hardware back button: close open dialogs first, otherwise exit. */
window.__mobileBack = function mobileBack() {
  if (!$('settings-modal').hidden) { closeSettings(); return true; }
  if (!$('prompt-modal').hidden) { closePrompt(null); return true; }
  if (!$('confirm-modal').hidden) { closeConfirm(false); return true; }
  return false;
};

/* ------------------------------ input helpers ------------------------------ */

function autoResizeInput() {
  const el = $('chat-input');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 140) + 'px';
}

/* ------------------------------ events / init ------------------------------ */

function bindEvents() {
  // Tab bar
  for (const btn of document.querySelectorAll('#tabbar .tab')) {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  }

  // Top bar
  $('btn-new-chat').addEventListener('click', newChat);
  $('btn-settings').addEventListener('click', openSettings);

  // Files
  $('btn-new-file').addEventListener('click', newFile);
  $('tree').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const path = btn.dataset.path;
    if (action === 'open-file') openFile(path);
    else if (action === 'delete-file') deleteFile(path);
  });

  // Editor
  $('btn-save').addEventListener('click', saveActive);
  $('btn-close-editor').addEventListener('click', () => closeActiveBuffer());
  $('btn-empty-files').addEventListener('click', () => setTab('files'));

  // Chat
  $('send-btn').addEventListener('click', () => { if (S.busy) stopChat(); else sendChat(); });
  const agentBox = $('agent-toggle');
  const syncAgent = () => agentBox.closest('.check')?.classList.toggle('on', agentBox.checked);
  agentBox.checked = localStorage.getItem('agentMode') === '1';
  syncAgent();
  agentBox.addEventListener('change', () => {
    localStorage.setItem('agentMode', agentBox.checked ? '1' : '0');
    syncAgent();
  });
  const input = $('chat-input');
  input.addEventListener('input', autoResizeInput);
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!S.busy) sendChat();
    }
  });

  // Changes
  $('btn-apply-all').addEventListener('click', () => applyIds(S.pending.map((e) => e.id)));
  $('btn-discard-all').addEventListener('click', () => {
    askConfirm({
      title: 'Discard all proposed changes?',
      text: 'The proposed changes will be removed from this list. Your project files are not touched.',
      okLabel: 'Discard all',
    }).then((ok) => { if (ok) discardIds(S.pending.map((e) => e.id)); });
  });
  $('pending').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = Number(btn.dataset.id);
    if (action === 'apply-one') applyIds([id]);
    else if (action === 'discard-one') discardIds([id]);
    else if (action === 'expand-diff') { S.expandedDiffs.add(id); renderPending(); }
    else if (action === 'collapse-diff') { S.expandedDiffs.delete(id); renderPending(); }
  });

  // Settings modal
  for (const el of document.querySelectorAll('[data-close="settings"]')) el.addEventListener('click', closeSettings);
  $('btn-toggle-key').addEventListener('click', () => {
    const k = $('set-key');
    const show = k.type === 'password';
    k.type = show ? 'text' : 'password';
    $('btn-toggle-key').textContent = show ? 'Hide' : 'Show';
  });
  $('set-provider').addEventListener('change', onProviderChange);
  $('set-base').addEventListener('input', () => {
    const p = settingsDraft ? draftProvider() : activeProvider();
    $('set-base-preview').textContent = basePreview($('set-base').value, p.mode);
  });
  $('btn-test-key').addEventListener('click', testConnectionFromForm);
  $('btn-save-settings').addEventListener('click', saveSettingsFromForm);
  for (const id of ['set-key', 'set-model', 'set-base']) {
    $(id).addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); saveSettingsFromForm(); } });
  }

  // Prompt modal
  for (const el of document.querySelectorAll('[data-close="prompt"]')) el.addEventListener('click', () => closePrompt(null));
  $('prompt-cancel').addEventListener('click', () => closePrompt(null));
  $('prompt-ok').addEventListener('click', () => closePrompt($('prompt-input').value));
  $('prompt-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); closePrompt($('prompt-input').value); }
  });

  // Confirm modal
  for (const el of document.querySelectorAll('[data-close="confirm"]')) el.addEventListener('click', () => closeConfirm(false));
  $('confirm-cancel').addEventListener('click', () => closeConfirm(false));
  $('confirm-ok').addEventListener('click', () => closeConfirm(true));
}

function init() {
  initEditor();
  buildProviderSelect();
  bindEvents();

  try {
    const s = callRaw('getSettings');
    if (s && s.ok !== false) S.settings = normalizeSettings(s);
  } catch (e) {
    toast(e.message, true);
  }
  updateModelChip();

  loadState();
  reloadTree();
  renderPending();
  renderChat();
  updateComposer();
  updateEditorBar();
  setTab('files');
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
else init();
