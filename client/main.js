import { EditorView, basicSetup } from 'codemirror';
import { EditorState } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { diffLines } from 'diff';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '')
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

const S = {
  projectRoot: null,
  tree: [],
  expanded: new Set(['']),
  tabs: new Map(),
  activePath: null,
  pending: [],
  messages: [],
  busy: false,
  streamText: '',
  streamStatus: '',
  browser: { connected: false, loggedIn: false },
  nextEditId: 1,
  lastStreamRender: 0,
};

let editor = null;
let toastTimer = null;

/* ------------------------------ helpers ------------------------------ */

async function api(url, { method = 'GET', body } = {}) {
  const res = await fetch(url, {
    method,
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* non-JSON */ }
  if (!res.ok) throw new Error((data && (data.error || data.message)) || `Request failed (${res.status})`);
  return data;
}

function toast(text, isError = false) {
  const el = $('toast');
  el.textContent = text;
  el.className = 'toast' + (isError ? ' error' : '');
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, isError ? 5200 : 3200);
}

function fileIcon(name) {
  const ext = name.toLowerCase().split('.').pop();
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

function makeTabState(tab) {
  return EditorState.create({
    doc: tab.content,
    extensions: [
      basicSetup,
      oneDark,
      langExtFor(tab.path),
      keymap.of([{
        key: 'Mod-s',
        preventDefault: true,
        run: () => { saveActive(); return true; },
      }]),
      EditorView.updateListener.of((u) => {
        if (u.docChanged) {
          tab.content = u.state.doc.toString();
          tab.state = u.state;
          const dirty = tab.content !== tab.saved;
          if (dirty !== tab.dirty) {
            tab.dirty = dirty;
            renderTabs();
            updateEditorBar();
          }
        }
      }),
    ],
  });
}

function clearActiveEditor() {
  S.activePath = null;
  if (editor) {
    editor.setState(EditorState.create({
      doc: '',
      extensions: [basicSetup, oneDark, EditorView.editable.of(false)],
    }));
  }
  $('editor-host').hidden = true;
  $('editor-empty').hidden = false;
  renderTabs();
  updateEditorBar();
}

function updateEditorBar() {
  const tab = S.activePath ? S.tabs.get(S.activePath) : null;
  $('editor-path').textContent = tab ? tab.path : 'No file open';
  $('dirty-indicator').textContent = tab && tab.dirty ? '● unsaved' : '';
}

async function openFile(path) {
  if (!S.tabs.has(path)) {
    try {
      const file = await api(`/api/file?path=${encodeURIComponent(path)}`);
      const tab = {
        path,
        name: path.split('/').pop(),
        content: file.content,
        saved: file.content,
        dirty: false,
      };
      tab.state = makeTabState(tab);
      S.tabs.set(path, tab);
    } catch (e) {
      toast(e.message, true);
      return;
    }
  }
  activateTab(path);
}

function activateTab(path) {
  const tab = S.tabs.get(path);
  if (!tab) return;
  if (S.activePath && S.activePath !== path && S.tabs.has(S.activePath)) {
    S.tabs.get(S.activePath).state = editor.state;
  }
  S.activePath = path;
  $('editor-host').hidden = false;
  $('editor-empty').hidden = true;
  editor.setState(tab.state);
  renderTabs();
  updateEditorBar();
  highlightTree();
}

function closeTab(path) {
  const tab = S.tabs.get(path);
  if (!tab) return;
  if (tab.dirty && !confirm(`"${tab.path}" has unsaved changes. Close it anyway?`)) return;
  S.tabs.delete(path);
  if (S.activePath === path) {
    const remaining = [...S.tabs.keys()];
    if (remaining.length) activateTab(remaining[remaining.length - 1]);
    else clearActiveEditor();
  } else {
    renderTabs();
  }
  highlightTree();
}

function renderTabs() {
  const host = $('tabs');
  host.innerHTML = '';
  for (const tab of S.tabs.values()) {
    const el = document.createElement('div');
    el.className = 'tab' + (tab.path === S.activePath ? ' active' : '');
    el.dataset.path = tab.path;
    el.title = tab.path;
    el.innerHTML = `<span class="tab-name">${esc(tab.name)}</span>`
      + (tab.dirty ? '<span class="tab-dot" title="Unsaved changes"></span>' : '')
      + '<button class="tab-close" title="Close">×</button>';
    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) { e.stopPropagation(); closeTab(tab.path); }
      else activateTab(tab.path);
    });
    host.appendChild(el);
  }
}

async function saveActive() {
  const tab = S.activePath ? S.tabs.get(S.activePath) : null;
  if (!tab || !tab.dirty) return;
  try {
    await api('/api/file', { method: 'PUT', body: { path: tab.path, content: tab.content } });
    tab.saved = tab.content;
    tab.dirty = false;
    renderTabs();
    updateEditorBar();
    toast(`Saved ${tab.path}`);
  } catch (e) {
    toast(e.message, true);
  }
}

/* ------------------------------ explorer ------------------------------ */

function highlightTree() {
  for (const row of document.querySelectorAll('.tree-row.file')) {
    row.classList.toggle('active', row.dataset.path === S.activePath);
  }
}

function renderTree() {
  const host = $('tree');
  const scroll = host.scrollTop;
  host.innerHTML = '';
  $('explorer-empty').hidden = !!S.projectRoot;
  if (!S.projectRoot) { $('explorer-empty').textContent = 'No project open.'; return; }
  if (!S.tree.length) { $('explorer-empty').hidden = false; $('explorer-empty').textContent = 'This folder is empty.'; return; }

  const frag = document.createDocumentFragment();
  const build = (nodes, depth) => {
    for (const node of nodes) {
      const row = document.createElement('div');
      row.style.paddingLeft = `${8 + depth * 14}px`;
      row.dataset.path = node.path;
      row.title = node.path;
      if (node.type === 'dir') {
        const open = S.expanded.has(node.path);
        row.className = 'tree-row dir';
        row.innerHTML = `<span class="twisty">${open ? '▾' : '▸'}</span><span class="ficon">▸</span><span class="name">${esc(node.name)}</span>`;
        row.addEventListener('click', () => {
          if (S.expanded.has(node.path)) S.expanded.delete(node.path);
          else S.expanded.add(node.path);
          renderTree();
        });
        frag.appendChild(row);
        if (open && node.children) build(node.children, depth + 1);
      } else {
        row.className = 'tree-row file' + (node.path === S.activePath ? ' active' : '');
        row.innerHTML = `<span class="twisty"></span><span class="ficon">${esc(fileIcon(node.name))}</span><span class="name">${esc(node.name)}</span>`;
        row.addEventListener('click', () => openFile(node.path));
        frag.appendChild(row);
      }
    }
  };
  build(S.tree, 0);
  host.appendChild(frag);
  host.scrollTop = scroll;
}

async function reloadTree() {
  try {
    const out = await api('/api/tree');
    S.projectRoot = out.projectRoot;
    S.tree = out.tree || [];
    renderTree();
  } catch (e) {
    toast(e.message, true);
  }
}

/* ------------------------------ project / welcome ------------------------------ */

function updateTopbar() {
  const label = $('project-label');
  if (S.projectRoot) {
    const name = S.projectRoot.split(/[\\/]/).filter(Boolean).pop() || S.projectRoot;
    label.textContent = `${name} — ${S.projectRoot}`;
    label.parentElement.title = S.projectRoot;
    $('change-project-btn').hidden = false;
    $('change-project-btn').textContent = window.deepseekDesktop?.pickFolder ? 'Browse…' : 'Change';
  } else {
    label.textContent = 'No project open';
    label.parentElement.title = '';
    $('change-project-btn').hidden = true;
  }
}

function showWelcome(error = '') {
  $('welcome-error').textContent = error;
  $('welcome-path').value = S.projectRoot || localStorage.getItem('lastProjectInput') || '';
  $('welcome').hidden = false;
  setTimeout(() => $('welcome-path').focus(), 30);
}

async function openProject(path) {
  const inputPath = String(path || '').trim();
  if (!inputPath) { $('welcome-error').textContent = 'Enter a folder path.'; return; }
  $('welcome-open').disabled = true;
  try {
    const out = await api('/api/project', { method: 'POST', body: { path: inputPath } });
    if (S.tabs.size && [...S.tabs.values()].some((t) => t.dirty)) {
      // Opening another project replaces the workspace; unsaved tabs were already confirmed below.
    }
    if (S.busy) return;
    S.projectRoot = out.projectRoot;
    S.tree = out.tree || [];
    S.expanded = new Set(['']);
    S.tabs.clear();
    S.pending = [];
    S.messages = [];
    clearActiveEditor();
    renderTree();
    renderPending();
    renderChat();
    updateTopbar();
    $('welcome').hidden = true;
    $('welcome-error').textContent = '';
    localStorage.setItem('lastProjectInput', out.projectRoot);
  } catch (e) {
    $('welcome-error').textContent = e.message;
  } finally {
    $('welcome-open').disabled = false;
  }
}

/* ------------------------------ browser status ------------------------------ */

function applyBrowser(b) {
  S.browser = b || { connected: false, loggedIn: false };
  const dot = $('status-dot');
  const txt = $('browser-status');
  const openBtn = $('open-browser-btn');
  dot.className = 'dot';
  if (S.browser.connected && S.browser.loggedIn) {
    dot.classList.add('ok');
    txt.textContent = 'DeepSeek connected';
    openBtn.textContent = 'Show Chrome';
    openBtn.dataset.mode = 'open';
  } else if (S.browser.connected) {
    dot.classList.add('warn');
    txt.textContent = 'Sign in to DeepSeek in Chrome';
    openBtn.textContent = 'Recheck sign-in';
    openBtn.dataset.mode = 'recheck';
  } else {
    dot.classList.add('off');
    txt.textContent = 'Chrome not connected';
    openBtn.textContent = 'Open DeepSeek in Chrome';
    openBtn.dataset.mode = 'open';
  }
  $('new-chat-btn').hidden = !S.browser.connected;
}

async function openOrRecheck() {
  const btn = $('open-browser-btn');
  btn.disabled = true;
  const oldText = btn.textContent;
  btn.textContent = 'Opening…';
  try {
    if (btn.dataset.mode === 'recheck') applyBrowser(await api('/api/browser/status'));
    else applyBrowser(await api('/api/browser/open', { method: 'POST' }));
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
    if (btn.textContent === 'Opening…') btn.textContent = oldText;
  }
}

async function refreshBrowserStatus() {
  if (S.busy) return;
  try { applyBrowser(await api('/api/browser/status')); } catch { /* ignore */ }
}

async function startNewChat() {
  try {
    applyBrowser(await api('/api/browser/new-chat', { method: 'POST' }));
    S.messages.push({ role: 'note', text: 'Started a new DeepSeek chat. Previous instructions are no longer in its context.' });
    renderChat();
  } catch (e) { toast(e.message, true); }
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
    const isEdit = /\bpath\s*=/i.test(info) || /^(edit|edit_file|file|write|create|update|replace)\b/i.test(info);
    if (isEdit) {
      let p = (info.match(/\bpath\s*=\s*([^\s]+)/i) || [])[1] || info.replace(/^\w+\s*[:\-]?\s*/, '').split(/\s+/)[0] || 'file';
      p = p.replace(/[`'"]/g, '');
      const lines = body.split('\n').length;
      out += `<div class="edit-placeholder">📄 <b>${esc(p)}</b> · ${lines} line${lines === 1 ? '' : 's'} · proposed change (review below)</div>`;
    } else {
      out += `<pre class="chat-pre"><code>${esc(body)}</code></pre>`;
    }
    last = re.lastIndex;
  }
  out += renderText(raw.slice(last));
  return out;
}

function renderChat() {
  const log = $('chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 140;
  let html = '';
  if (!S.messages.length && !S.busy) {
    html = `<div class="chat-empty">Ask DeepSeek to build or change something in your project.<br><br>`
      + `For example: <i>“Create src/hello.js that prints Hello and exports a greet(name) function.”</i><br><br>`
      + `DeepSeek answers in the Chrome window. The IDE reads the reply and shows any file changes under <b>Proposed changes</b> for you to review and apply.</div>`;
  }
  for (const msg of S.messages) {
    if (msg.role === 'user') {
      html += `<div class="msg user"><div class="msg-role">You</div><div class="msg-body">${esc(msg.text).replace(/\n/g, '<br>')}</div></div>`;
    } else if (msg.role === 'assistant') {
      const meta = [];
      if (msg.editsCount) meta.push(`${msg.editsCount} change${msg.editsCount === 1 ? '' : 's'} proposed`);
      html += `<div class="msg assistant"><div class="msg-role">DeepSeek</div><div class="msg-body">${renderAssistantBody(msg.text)}</div>`
        + (meta.length ? `<div class="msg-meta">${esc(meta.join(' · '))}</div>` : '') + '</div>';
    } else if (msg.role === 'error') {
      html += `<div class="msg error"><div class="msg-role">Error${msg.code ? ' · ' + esc(msg.code) : ''}</div><div class="msg-body">${esc(msg.text)}</div></div>`;
    } else if (msg.role === 'note') {
      html += `<div class="msg note"><div class="msg-body">${esc(msg.text)}</div></div>`;
    }
  }
  if (S.busy) {
    html += `<div class="msg assistant streaming"><div class="msg-role">DeepSeek <span class="pulse"></span></div>`
      + `<div class="msg-status">${esc(S.streamStatus || 'Working…')}</div>`
      + (S.streamText ? `<div class="msg-body stream-preview">${esc(S.streamText.slice(-4000)).replace(/\n/g, '<br>')}</div>` : '')
      + '</div>';
  }
  log.innerHTML = html;
  if (nearBottom || S.busy) log.scrollTop = log.scrollHeight;
}

function renderDiff(oldText, newText, existed) {
  const parts = diffLines(oldText, newText || '');
  const rows = [];
  let added = 0;
  let removed = 0;
  const pushLines = (text, cls, prefix) => {
    const lines = String(text).split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      rows.push(`<div class="dline ${cls}"><span class="sign">${prefix}</span><span class="dtext">${line ? esc(line) : '&nbsp;'}</span></div>`);
    }
  };
  for (const p of parts) {
    const count = typeof p.count === 'number' ? p.count : p.value.split('\n').length - 1;
    if (p.added) { added += count; pushLines(p.value, 'add', '+'); }
    else if (p.removed) { removed += count; pushLines(p.value, 'del', '-'); }
    else pushLines(p.value, 'ctx', ' ');
  }
  const MAX = 220;
  let body = rows.slice(0, MAX).join('');
  if (rows.length > MAX) {
    body += `<div class="dline ctx"><span class="sign"></span><span class="dtext">… ${rows.length - MAX} more lines</span></div>`;
  }
  const summary = existed
    ? `+${added} −${removed} line${added + removed === 1 ? '' : 's'}`
    : `new file · ${added} line${added === 1 ? '' : 's'}`;
  return `<div class="diff-summary">${summary}</div>${body}`;
}

function renderPending() {
  const host = $('pending');
  if (!S.pending.length) {
    host.hidden = true;
    host.innerHTML = '';
    return;
  }
  host.hidden = false;
  let html = `<div class="pending-head"><span>PROPOSED CHANGES <span class="count">${S.pending.length}</span></span>`
    + `<div class="pending-actions"><button class="btn small primary" data-action="apply-all">Apply all</button>`
    + `<button class="btn small ghost" data-action="discard-all">Discard all</button></div></div><div class="pending-list">`;
  for (const ed of S.pending) {
    const badge = ed.exists ? '<span class="badge mod">modified</span>' : '<span class="badge new">new file</span>';
    html += `<div class="edit-card" data-id="${ed.id}">
      <div class="edit-head">
        <span class="edit-path" title="${esc(ed.path)}">${esc(ed.path)}</span>${badge}
        <span class="flex1"></span>
        <button class="btn tiny primary" data-action="apply-one" data-id="${ed.id}">Apply</button>
        <button class="btn tiny ghost" data-action="discard-one" data-id="${ed.id}">Discard</button>
      </div>
      <div class="diff">${renderDiff(ed.oldContent || '', ed.content, ed.exists)}</div>
    </div>`;
  }
  html += '</div>';
  host.innerHTML = html;
}

async function applySelected(ids) {
  const items = ids.map((id) => S.pending.find((ed) => ed.id === id)).filter(Boolean);
  if (!items.length) return;
  try {
    const out = await api('/api/apply', { method: 'POST', body: { edits: items.map(({ path, content }) => ({ path, content })) } });
    const done = new Set(items.map((it) => it.path));
    S.pending = S.pending.filter((ed) => !done.has(ed.path));
    for (const item of items) {
      const tab = S.tabs.get(item.path);
      if (tab) {
        tab.saved = item.content;
        tab.content = item.content;
        tab.dirty = false;
        tab.state = makeTabState(tab);
        if (S.activePath === item.path) editor.setState(tab.state);
      }
    }
    renderTabs();
    updateEditorBar();
    renderPending();
    await reloadTree();
    const n = out.applied.length;
    toast(`Applied ${n} file${n === 1 ? '' : 's'}` + (out.backupsDir ? ' · backup saved in data/backups' : ''));
    S.messages.push({ role: 'note', text: `Applied: ${out.applied.map((a) => a.path + (a.created ? ' (new)' : '')).join(', ')}` });
    renderChat();
  } catch (e) {
    toast(e.message, true);
  }
}

/* ------------------------------ chat sending ------------------------------ */

function setBusyUI() {
  $('send-btn').disabled = S.busy;
  $('send-btn').textContent = S.busy ? 'DeepSeek is replying…' : 'Send to DeepSeek';
  const hint = $('composer-hint');
  hint.textContent = S.busy ? (S.streamStatus || 'Waiting for DeepSeek…') : 'Idle';
  hint.classList.toggle('busy', S.busy);
}

function handleChatEvent(ev) {
  if (ev.type === 'status') {
    S.streamStatus = ev.text || 'Working…';
    $('composer-hint').textContent = S.streamStatus;
  } else if (ev.type === 'delta') {
    S.streamText = ev.text || '';
    const now = Date.now();
    if (now - S.lastStreamRender > 450) {
      S.lastStreamRender = now;
      renderChat();
    }
  } else if (ev.type === 'done') {
    if (Array.isArray(ev.edits) && ev.edits.length) {
      for (const ed of ev.edits) {
        const existing = S.pending.find((p) => p.path === ed.path);
        if (existing) Object.assign(existing, ed);
        else S.pending.push({ id: S.nextEditId++, ...ed });
      }
      renderPending();
    }
    S.messages.push({ role: 'assistant', text: ev.reply || '', editsCount: ev.edits ? ev.edits.length : 0 });
    if (Array.isArray(ev.rejected) && ev.rejected.length) {
      S.messages.push({ role: 'error', code: 'SKIPPED FILES', text: ev.rejected.map((r) => `${r.path}: ${r.reason}`).join('; ') });
    }
    if (!ev.edits || !ev.edits.length) {
      S.messages.push({ role: 'note', text: 'No file changes were found in this reply. If you asked for an edit, check the reply — DeepSeek may not have used the edit block format.' });
    }
  } else if (ev.type === 'error') {
    S.messages.push({ role: 'error', code: ev.code || 'ERROR', text: ev.message || 'Something went wrong' });
    if (ev.code === 'NOT_LOGGED_IN' || ev.code === 'NO_RESPONSE' || ev.code === 'NO_INPUT') refreshBrowserStatus();
  }
}

async function sendChat() {
  if (S.busy) return;
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  if (!S.projectRoot) { showWelcome(); return; }

  S.busy = true;
  S.streamText = '';
  S.streamStatus = 'Sending to DeepSeek…';
  S.messages.push({ role: 'user', text });
  input.value = '';
  renderChat();
  setBusyUI();

  try {
    const resp = await fetch('/api/chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message: text,
        activeFile: S.activePath || null,
        includeActiveFile: $('include-active').checked,
      }),
    });
    if (!resp.ok || !resp.body) {
      const j = await resp.json().catch(() => ({}));
      throw new Error(j.error || `Request failed (${resp.status})`);
    }
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const chunk = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const line = chunk.split('\n').find((l) => l.startsWith('data:'));
        if (!line) continue;
        let ev;
        try { ev = JSON.parse(line.slice(5).trim()); } catch { continue; }
        handleChatEvent(ev);
      }
    }
  } catch (e) {
    S.messages.push({ role: 'error', text: e.message || String(e) });
  } finally {
    S.busy = false;
    S.streamText = '';
    S.streamStatus = '';
    renderChat();
    setBusyUI();
    refreshBrowserStatus();
  }
}

/* ------------------------------ events / init ------------------------------ */

function bindEvents() {
  $('welcome-open').addEventListener('click', () => openProject($('welcome-path').value));
  $('welcome-path').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); openProject($('welcome-path').value); }
  });
  if (window.deepseekDesktop?.pickFolder) {
    $('welcome-browse').hidden = false;
    $('welcome-browse').addEventListener('click', async () => {
      try {
        const picked = await window.deepseekDesktop.pickFolder();
        if (!picked) return;
        $('welcome-path').value = picked;
        await openProject(picked);
      } catch (e) {
        $('welcome-error').textContent = e.message || String(e);
      }
    });
  }
  $('change-project-btn').addEventListener('click', async () => {
    if (S.busy) { toast('Wait for DeepSeek to finish replying first.', true); return; }
    if (window.deepseekDesktop?.pickFolder) {
      if (S.tabs.size && [...S.tabs.values()].some((t) => t.dirty) && !confirm('Some files have unsaved changes. Switch project anyway?')) return;
      try {
        const picked = await window.deepseekDesktop.pickFolder();
        if (picked) await openProject(picked);
      } catch (e) { toast(e.message || String(e), true); }
      return;
    }
    if (S.tabs.size && [...S.tabs.values()].some((t) => t.dirty) && !confirm('Some files have unsaved changes. Switch project anyway?')) return;
    showWelcome();
  });
  $('open-browser-btn').addEventListener('click', openOrRecheck);
  $('new-chat-btn').addEventListener('click', startNewChat);
  $('pending').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    if (action === 'apply-all') applySelected(S.pending.map((ed) => ed.id));
    else if (action === 'discard-all') { S.pending = []; renderPending(); }
    else if (action === 'apply-one') applySelected([Number(btn.dataset.id)]);
    else if (action === 'discard-one') {
      S.pending = S.pending.filter((ed) => ed.id !== Number(btn.dataset.id));
      renderPending();
    }
  });
  $('send-btn').addEventListener('click', sendChat);
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendChat();
    }
  });
  window.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') {
      e.preventDefault();
      saveActive();
    }
  });
  window.addEventListener('beforeunload', (e) => {
    if ([...S.tabs.values()].some((t) => t.dirty)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

async function init() {
  initEditor();
  bindEvents();
  try {
    const st = await api('/api/state');
    S.projectRoot = st.projectRoot || null;
    applyBrowser(st.browser);
    updateTopbar();
    if (S.projectRoot) await reloadTree();
    else showWelcome();
  } catch (e) {
    toast(e.message, true);
    showWelcome(e.message);
  }
  setInterval(refreshBrowserStatus, 8000);
}

init();
