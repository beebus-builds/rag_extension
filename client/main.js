import { EditorView, basicSetup } from 'codemirror';
import { EditorState, Compartment } from '@codemirror/state';
import { keymap } from '@codemirror/view';
import { oneDark } from '@codemirror/theme-one-dark';
import { javascript } from '@codemirror/lang-javascript';
import { html } from '@codemirror/lang-html';
import { css } from '@codemirror/lang-css';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { python } from '@codemirror/lang-python';
import { diffLines } from 'diff';
import { summarizeToolArgs } from '../src/toolProtocol.js';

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
  folded: new Set(),
  messages: [],
  busy: false,
  streamText: '',
  streamReasoning: '',
  streamStatus: '',
  abortCtrl: null,
  browser: { connected: false, loggedIn: false },
  ai: null,
  providersById: new Map(),
  modelCache: new Map(),
  tested: new Map(),
  openProvider: null,
  sidebarPanel: 'explorer',
  sidebarHidden: false,
  chatHidden: false,
  theme: localStorage.getItem('theme') === 'light' ? 'light' : 'dark',
  search: { q: '', caseSensitive: false, regex: false, results: null, busy: false, error: '', timer: null },
  palette: { open: false, mode: 'all', query: '', items: [], index: 0 },
  nextEditId: 1,
  lastStreamRender: 0,
  streamTimer: null,
  agentTools: [],          // tool-call cards for the current/last agent run
  agentMode: localStorage.getItem('agentMode') === '1',
};

let editor = null;
let toastTimer = null;
const themeCompartment = new Compartment();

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
  if (['sh', 'ps1', 'bat'].includes(ext)) return '$_';
  return '·';
}

const FOLDER_SVG = '<svg class="folder-ic" viewBox="0 0 16 16"><path d="M1.5 3.5h4.2l1.4 1.6h7.4v7.4h-13z"/></svg>';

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

function applyTheme() {
  document.body.classList.toggle('light', S.theme === 'light');
  if (editor) {
    editor.dispatch({ effects: themeCompartment.reconfigure(S.theme === 'dark' ? oneDark : []) });
  }
  renderSettings();
}

function updateCursorPos() {
  const el = $('sb-pos');
  if (!el || !editor || !S.activePath) { if (el) el.textContent = ''; return; }
  const head = editor.state.selection.main.head;
  const line = editor.state.doc.lineAt(head);
  el.textContent = `Ln ${line.number}, Col ${head - line.from + 1}`;
}

/* ------------------------------ editor ------------------------------ */

function readOnlyExtensions() {
  return [basicSetup, themeCompartment.of(S.theme === 'dark' ? oneDark : []), EditorView.editable.of(false)];
}

function initEditor() {
  editor = new EditorView({
    state: EditorState.create({ doc: '', extensions: readOnlyExtensions() }),
    parent: $('editor-host'),
  });
}

function makeTabState(tab) {
  return EditorState.create({
    doc: tab.content,
    extensions: [
      basicSetup,
      themeCompartment.of(S.theme === 'dark' ? oneDark : []),
      langExtFor(tab.path),
      keymap.of([
        { key: 'Mod-s', preventDefault: true, run: () => { saveActive(); return true; } },
        { key: 'Mod-w', preventDefault: true, run: () => { closeTab(tab.path); return true; } },
      ]),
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
        if (u.selectionSet || u.docChanged) updateCursorPos();
      }),
    ],
  });
}

function clearActiveEditor() {
  S.activePath = null;
  if (editor) editor.setState(EditorState.create({ doc: '', extensions: readOnlyExtensions() }));
  $('editor-host').hidden = true;
  $('editor-empty').hidden = false;
  renderTabs();
  updateEditorBar();
}

function updateEditorBar() {
  const tab = S.activePath ? S.tabs.get(S.activePath) : null;
  $('editor-path').textContent = tab ? tab.path : '';
  $('dirty-indicator').textContent = tab && tab.dirty ? '● unsaved' : '';
  $('sb-save').textContent = tab ? (tab.dirty ? '● Unsaved' : '✓ Saved') : '';
  $('sb-save').className = 'sb-item' + (tab ? (tab.dirty ? ' dirty' : ' saved') : '');
  const ext = tab ? String(tab.path).split('.').pop().toLowerCase() : '';
  $('sb-lang').textContent = tab ? ({ js: 'JavaScript', mjs: 'JavaScript', cjs: 'JavaScript', ts: 'TypeScript', tsx: 'TypeScript', jsx: 'JavaScript', html: 'HTML', css: 'CSS', json: 'JSON', md: 'Markdown', py: 'Python' }[ext] || ext.toUpperCase()) : '';
  // breadcrumbs
  const bc = $('breadcrumbs');
  if (!tab) { bc.innerHTML = ''; return; }
  const parts = tab.path.split('/');
  bc.innerHTML = parts.map((p, i) => {
    const cls = i === parts.length - 1 ? 'crumb' : 'crumb';
    const sep = i < parts.length - 1 ? '<span class="crumb-sep">›</span>' : '';
    return `<span class="${cls}">${esc(p)}</span>${sep}`;
  }).join('');
}

async function openFile(path, { line = null } = {}) {
  if (!S.tabs.has(path)) {
    try {
      const file = await api(`/api/file?path=${encodeURIComponent(path)}`);
      // Re-check after await: the user may have opened a different project meanwhile.
      if (!S.tabs.has(path)) {
        const tab = {
          path,
          name: path.split('/').pop(),
          content: file.content,
          saved: file.content,
          dirty: false,
        };
        tab.state = makeTabState(tab);
        S.tabs.set(path, tab);
      }
    } catch (e) {
      toast(e.message, true);
      return;
    }
  }
  activateTab(path);
  if (line && editor) {
    const doc = editor.state.doc;
    const ln = Math.min(Math.max(1, Number(line) || 1), doc.lines);
    const pos = doc.line(ln).from;
    editor.dispatch({ selection: { anchor: pos }, scrollIntoView: true });
    editor.focus();
  }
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
  if (editor.state !== tab.state) editor.setState(tab.state);
  renderTabs();
  updateEditorBar();
  updateCursorPos();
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
    el.className = 'tab' + (tab.path === S.activePath ? ' active' : '') + (tab.dirty ? ' dirty' : '');
    el.dataset.path = tab.path;
    el.title = tab.path;
    el.innerHTML = `<span class="tab-ic">${esc(fileIcon(tab.name))}</span>`
      + `<span class="tab-name">${esc(tab.name)}</span>`
      + (tab.dirty ? '<span class="tab-dot" title="Unsaved changes"></span>' : '')
      + '<button class="tab-close" title="Close (Ctrl+W)">×</button>';
    el.addEventListener('click', (e) => {
      if (e.target.closest('.tab-close')) { e.stopPropagation(); closeTab(tab.path); }
      else activateTab(tab.path);
    });
    el.addEventListener('auxclick', (e) => { if (e.button === 1) { e.preventDefault(); closeTab(tab.path); } });
    host.appendChild(el);
  }
  const active = host.querySelector('.tab.active');
  if (active) active.scrollIntoView({ block: 'nearest', inline: 'nearest' });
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
  const empty = $('explorer-empty');
  empty.hidden = !!S.projectRoot;
  if (!S.projectRoot) { empty.textContent = 'No project open.'; return; }
  if (!S.tree.length) { empty.hidden = false; empty.textContent = 'This folder is empty.'; return; }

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
        row.innerHTML = `<span class="twisty">${open ? '▾' : '▸'}</span><span class="ficon">${FOLDER_SVG}</span><span class="name">${esc(node.name)}</span>`;
        row.addEventListener('click', () => {
          if (S.expanded.has(node.path)) S.expanded.delete(node.path);
          else S.expanded.add(node.path);
          renderTree();
        });
        frag.appendChild(row);
        if (open && node.children) build(node.children, depth + 1);
      } else {
        row.className = 'tree-row file' + (node.path === S.activePath ? ' active' : '');
        row.innerHTML = `<span class="twisty"></span><span class="ficon" data-ext="${esc(node.name.toLowerCase().split('.').pop() || '')}">${esc(fileIcon(node.name))}</span><span class="name">${esc(node.name)}</span>`;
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
    updateProjectLabels();
  } catch (e) {
    toast(e.message, true);
  }
}

function flattenTree(nodes, out = []) {
  for (const n of nodes || []) {
    if (n.type === 'file') out.push(n.path);
    else if (n.children) flattenTree(n.children, out);
  }
  return out;
}

/* ------------------------------ project / welcome ------------------------------ */

function updateProjectLabels() {
  const name = S.projectRoot ? (S.projectRoot.split(/[\\/]/).filter(Boolean).pop() || S.projectRoot) : 'No project open';
  $('sb-project-name').textContent = name;
  $('sb-project').title = S.projectRoot || 'Open a project folder';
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
    S.projectRoot = out.projectRoot;
    S.tree = out.tree || [];
    S.expanded = new Set(['']);
    S.tabs.clear();
    S.pending = [];
    S.messages = [];
    S.pending = [];
    clearActiveEditor();
    renderTree();
    renderPending();
    renderChat();
    updateProjectLabels();
    loadProjectSaved();
    $('welcome').hidden = true;
    $('welcome-error').textContent = '';
    localStorage.setItem('lastProjectInput', out.projectRoot);
  } catch (e) {
    $('welcome-error').textContent = e.message;
  } finally {
    $('welcome-open').disabled = false;
  }
}

function loadProjectSaved() {
  try {
    const raw = S.projectRoot ? localStorage.getItem('tabs:' + S.projectRoot) : null;
    const saved = raw ? JSON.parse(raw) : [];
    for (const p of Array.isArray(saved) ? saved : []) openFile(p);
  } catch { /* ignore */ }
}

function saveProjectTabs() {
  try {
    if (S.projectRoot) localStorage.setItem('tabs:' + S.projectRoot, JSON.stringify([...S.tabs.keys()].slice(0, 20)));
  } catch { /* ignore */ }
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
    openBtn.textContent = 'Open Chrome';
    openBtn.dataset.mode = 'open';
  }
}

async function openOrRecheck() {
  const btn = $('open-browser-btn');
  btn.disabled = true;
  try {
    if (btn.dataset.mode === 'recheck') applyBrowser(await api('/api/browser/status'));
    else applyBrowser(await api('/api/browser/open', { method: 'POST' }));
  } catch (e) {
    toast(e.message, true);
  } finally {
    btn.disabled = false;
  }
}

async function refreshBrowserStatus() {
  if (S.busy) return;
  try { applyBrowser(await api('/api/browser/status')); } catch { /* ignore */ }
}

async function startNewChat() {
  try {
    await api('/api/chat/reset', { method: 'POST' });
    if (S.ai?.mode === 'web' && S.browser.connected) {
      applyBrowser(await api('/api/browser/new-chat', { method: 'POST' }));
    }
    S.messages = [{ role: 'note', text: 'Started a new conversation.' }];
    S.agentTools = [];
    renderChat();
  } catch (e) { toast(e.message, true); }
}

/* ------------------------------ agent command approval ------------------------------ */

let toolConfirmResolve = null;

function askCommandConfirm(id, command) {
  // If a confirm is already open, deny the stale one first.
  if (toolConfirmResolve) {
    const stale = toolConfirmResolve;
    toolConfirmResolve = null;
    stale.resolve(false);
  }
  return new Promise((resolve) => {
    toolConfirmResolve = { id, resolve };
    $('tool-confirm-cmd').textContent = command || '(empty command)';
    $('tool-confirm').hidden = false;
    setTimeout(() => $('tool-confirm-approve').focus(), 30);
  });
}

function answerCommandConfirm(approved) {
  const pending = toolConfirmResolve;
  toolConfirmResolve = null;
  $('tool-confirm').hidden = true;
  if (!pending) return;
  pending.resolve(approved);
  fetch('/api/tool-response', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id: pending.id, approved: !!approved }),
  }).catch(() => { /* server already unwound */ });
}

/* ------------------------------ sidebar panels ------------------------------ */

function setSidebarPanel(panel) {
  S.sidebarPanel = panel;
  S.sidebarHidden = false;
  $('app').classList.remove('sidebar-hidden');
  document.querySelectorAll('.sidebar-panel').forEach((el) => { el.hidden = el.id !== `panel-${panel}`; });
  document.querySelectorAll('#activitybar .ab-item[data-panel]').forEach((b) => {
    b.classList.toggle('active', b.dataset.panel === panel);
  });
  $('sidebar-title').textContent = panel === 'explorer' ? 'EXPLORER' : panel === 'search' ? 'SEARCH' : 'SETTINGS';
  const actions = $('sidebar-actions');
  if (panel === 'explorer') {
    actions.innerHTML = '<button class="icon-btn" id="sb-refresh-tree" title="Refresh explorer"><svg viewBox="0 0 16 16"><path d="M13 8a5 5 0 1 1-1.5-3.6"/><path d="M13 2v3h-3"/></svg></button>'
      + '<button class="icon-btn" id="sb-open-folder" title="Open another project folder"><svg viewBox="0 0 16 16"><path d="M1.5 3.5h4.2l1.4 1.6h7.4v7.4h-13z"/><path d="M8 7.5v3.5M6.2 9.3L8 11l1.8-1.7"/></svg></button>';
    $('sb-refresh-tree').addEventListener('click', async () => { await reloadTree(); toast('Explorer refreshed'); });
    $('sb-open-folder').addEventListener('click', chooseProject);
  } else if (panel === 'search') {
    actions.innerHTML = '<button class="icon-btn" id="sb-clear-search" title="Clear search"><svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg></button>';
    $('sb-clear-search').addEventListener('click', () => {
      $('search-input').value = '';
      S.search.q = '';
      S.search.results = null;
      renderSearch();
      $('search-input').focus();
    });
    setTimeout(() => $('search-input').focus(), 30);
  } else {
    actions.innerHTML = '';
    renderSettings();
  }
}

function toggleSidebar() {
  if (S.sidebarPanel && $('panel-' + S.sidebarPanel).hidden) return;
  S.sidebarHidden = !S.sidebarHidden;
  $('app').classList.toggle('sidebar-hidden', S.sidebarHidden);
}

/* ------------------------------ search ------------------------------ */

function renderSearch() {
  const host = $('search-results');
  const st = S.search;
  $('search-case').classList.toggle('on', st.caseSensitive);
  $('search-regex').classList.toggle('on', st.regex);
  if (!st.q.trim()) {
    host.innerHTML = '<div class="search-meta">Search text files in the open project. Toggle Aa for case and .* for regular expressions.</div>';
    return;
  }
  if (st.busy && !st.results) {
    host.innerHTML = '<div class="search-meta">Searching…</div>';
    return;
  }
  if (st.error) {
    host.innerHTML = `<div class="search-meta" style="color:var(--red)">${esc(st.error)}</div>`;
    return;
  }
  if (!st.results) return;
  if (!st.results.results.length) {
    host.innerHTML = '<div class="search-meta">No results found.</div>';
    return;
  }
  let html = `<div class="search-meta">${st.results.total} result${st.results.total === 1 ? '' : 's'} in ${st.results.results.length} file${st.results.results.length === 1 ? '' : 's'}${st.results.truncated ? ' (truncated)' : ''}</div>`;
  for (const file of st.results.results) {
    html += `<div class="sr-file"><div class="sr-file-head" data-path="${esc(file.path)}"><span class="ficon">${esc(fileIcon(file.path))}</span><span>${esc(file.path)}</span><span class="count">${file.matches.length}</span></div>`;
    for (const m of file.matches) {
      const before = m.text.slice(0, m.col);
      const hit = m.text.slice(m.col, m.col + m.length);
      const after = m.text.slice(m.col + m.length);
      html += `<div class="sr-hit" data-path="${esc(file.path)}" data-line="${m.line}"><span class="ln">${m.line}</span><span class="txt">${esc(before)}<mark>${esc(hit)}</mark>${esc(after)}</span></div>`;
    }
    html += '</div>';
  }
  host.innerHTML = html;
}

async function runSearch() {
  const st = S.search;
  const q = $('search-input').value;
  st.q = q;
  if (!q.trim()) { st.results = null; st.error = ''; st.busy = false; renderSearch(); return; }
  if (!S.projectRoot) { st.results = null; st.error = 'Open a project folder first.'; renderSearch(); return; }
  st.busy = true;
  st.error = '';
  renderSearch();
  const params = new URLSearchParams({ q });
  if (st.caseSensitive) params.set('case', '1');
  if (st.regex) params.set('regex', '1');
  try {
    const out = await api('/api/search?' + params.toString());
    if (S.search.q !== q) return;
    S.search.results = out;
  } catch (e) {
    if (S.search.q !== q) return;
    S.search.results = null;
    S.search.error = e.message;
  } finally {
    if (S.search.q === q) { S.search.busy = false; renderSearch(); }
  }
}

function scheduleSearch() {
  clearTimeout(S.search.timer);
  S.search.timer = setTimeout(runSearch, 260);
}

/* ------------------------------ AI providers / settings ------------------------------ */

function applyAiState(state) {
  if (!state) return;
  S.ai = state;
  S.providersById = new Map((state.providers || []).map((p) => [p.id, p]));
  updateModelLabels();
  renderSettings();
  if (!$('model-menu').hidden) renderModelMenu();
}

function updateModelLabels() {
  const st = S.ai;
  if (!st) return;
  const label = st.mode === 'web'
    ? 'DeepSeek Web'
    : `${st.providerName}${st.model ? ' · ' + st.model : ' · no model'}`;
  $('model-label').textContent = label;
  $('sb-provider-label').textContent = label;
  const cls = st.mode === 'web' ? 'web' : st.ready ? 'ok' : 'warn';
  $('model-dot').className = 'model-dot ' + cls;
  $('sb-model-dot').className = 'model-dot ' + cls;
  $('model-btn').title = st.mode === 'web'
    ? 'DeepSeek Web (Chrome) — click to choose a provider or model'
    : `${st.providerName} · ${st.model || 'no model'} — click to choose a provider or model`;
}

function themeSectionHtml() {
  return `<div class="set-section">
    <div class="set-h">Appearance</div>
    <div class="theme-row">
      <button class="theme-btn ${S.theme === 'dark' ? 'on' : ''}" data-set-action="theme" data-theme="dark">Dark</button>
      <button class="theme-btn ${S.theme === 'light' ? 'on' : ''}" data-set-action="theme" data-theme="light">Light</button>
    </div>
  </div>`;
}

function providerCardHtml(p) {
  const isActive = S.ai?.provider === p.id;
  const open = S.openProvider === p.id;
  const badge = isActive ? '<span class="prov-badge">Active</span>'
    : p.keyless ? '<span class="prov-badge keyless">No key</span>'
      : p.hasKey ? '<span class="prov-badge">Key saved</span>' : '';
  const models = S.modelCache.get(p.id) || p.models || [];
  const tested = S.tested.get(p.id);
  let body = '';
  if (open) {
    const modelVal = p.model || p.defaultModel || models[0] || '';
    const opts = [...new Set([...models, ...(modelVal ? [modelVal] : [])])];
    if (p.mode === 'web') {
      body = `<div class="prov-body">
        <div class="prov-note">${esc(p.note || '')}</div>
        <div class="prov-row"><button class="btn small primary" data-set-action="use" data-pid="${p.id}">Use DeepSeek Web</button>
        <button class="btn small" data-set-action="open-chrome">Open Chrome</button></div>
      </div>`;
    } else {
      const keyRow = p.requiresKey
        ? `<div class="prov-row">
            <input type="password" id="set-key-${p.id}" placeholder="${p.hasKey ? 'API key saved — type to replace' : 'Paste your API key'}" autocomplete="off" spellcheck="false" />
            <button class="btn small ghost" data-set-action="show-key" data-pid="${p.id}" title="Show or hide the key">Show</button>
            <button class="btn small primary" data-set-action="save-key" data-pid="${p.id}">Save key</button>
            ${p.hasKey ? `<button class="btn small ghost" data-set-action="clear-key" data-pid="${p.id}">Clear</button>` : ''}
          </div>`
        : '';
      const baseRow = p.customBase
        ? `<div class="prov-row"><input type="text" id="set-base-${p.id}" value="${esc(p.baseUrl || '')}" placeholder="http://localhost:11434/v1" spellcheck="false" autocomplete="off" /></div>`
        : '';
      body = `<div class="prov-body">
        ${baseRow}${keyRow}
        <div class="prov-row">
          <input type="text" id="set-model-${p.id}" value="${esc(modelVal)}" list="set-models-${p.id}" placeholder="Model id, e.g. gpt-4.1-mini" spellcheck="false" autocomplete="off" />
          <datalist id="set-models-${p.id}">${opts.map((m) => `<option value="${esc(m)}"></option>`).join('')}</datalist>
        </div>
        <div class="prov-row">
          <button class="btn small primary" data-set-action="use" data-pid="${p.id}">Use provider</button>
          <button class="btn small" data-set-action="test" data-pid="${p.id}" ${p.mode === 'web' ? 'disabled' : ''}>Test connection</button>
          <button class="btn small" data-set-action="refresh-models" data-pid="${p.id}">Refresh models</button>
        </div>
        ${p.keyUrl ? `<div class="prov-links"><a href="${esc(p.keyUrl)}" target="_blank" rel="noopener noreferrer">Get an API key ↗</a></div>` : ''}
        ${p.note ? `<div class="prov-note">${esc(p.note)}</div>` : ''}
        ${tested ? `<div class="prov-status ${tested.ok ? 'ok' : 'bad'}" id="set-status-${p.id}">${tested.ok ? '✓' : '✕'} ${esc(tested.text)}</div>` : `<div class="prov-status" id="set-status-${p.id}"></div>`}
        ${p.mode !== 'web' ? `<div class="prov-note">Base URL: ${esc(p.baseUrl || '(not set)')} · endpoint ${p.mode === 'anthropic' ? 'Messages API' : 'OpenAI-compatible'}</div>` : ''}
      </div>`;
    }
  }
  return `<div class="prov-card ${isActive ? 'active' : ''}" data-pid="${p.id}">
    <div class="prov-head" data-set-action="toggle" data-pid="${p.id}">
      <span class="model-dot ${p.mode === 'web' ? 'web' : (p.hasKey || p.keyless) ? 'ok' : 'warn'}"></span>
      <b>${esc(p.name)}</b>
      <span class="tagline">${esc(p.tagline)}</span>
      ${badge}
    </div>
    ${body}
  </div>`;
}

function renderSettings() {
  const host = $('settings-host');
  if (!host || !S.ai) return;
  const providers = S.ai.providers || [];
  const groups = [];
  for (const p of providers) {
    let g = groups.find((x) => x.name === p.group);
    if (!g) { g = { name: p.group, items: [] }; groups.push(g); }
    g.items.push(p);
  }
  let html = themeSectionHtml();
  html += `<div class="set-section">
    <div class="set-h">AI provider</div>
    <p class="set-note">Pick the model that answers in the chat panel. API keys are stored only on this computer in <code>data/settings.json</code> and are never sent anywhere except the provider's own endpoint. DeepSeek Web drives your signed-in Chrome window and needs no key.</p>`;
  for (const g of groups) {
    html += `<div class="prov-group-h">${esc(g.name)}</div>`;
    for (const p of g.items) html += providerCardHtml(p);
  }
  html += '</div>';
  host.innerHTML = html;
}

async function onSettingsClick(e) {
  const el = e.target.closest('[data-set-action]');
  if (!el) return;
  const action = el.dataset.setAction;
  const pid = el.dataset.pid;
  if (action === 'theme') {
    S.theme = el.dataset.theme === 'light' ? 'light' : 'dark';
    localStorage.setItem('theme', S.theme);
    applyTheme();
    return;
  }
  if (action === 'open-chrome') { openOrRecheck(); return; }
  if (action === 'toggle') {
    S.openProvider = S.openProvider === pid ? null : pid;
    if (S.openProvider) {
      const p = S.providersById.get(S.openProvider);
      if (p && p.mode !== 'web') loadModelsIfNeeded(p.id);
    }
    renderSettings();
    return;
  }
  if (action === 'show-key') {
    const input = $(`set-key-${pid}`);
    if (!input) return;
    input.type = input.type === 'password' ? 'text' : 'password';
    el.textContent = input.type === 'password' ? 'Show' : 'Hide';
    return;
  }
  if (action === 'save-custom') {
    try {
      const baseUrl = $(`set-base-${pid}`)?.value || '';
      const model = $(`set-model-${pid}`)?.value || '';
      applyAiState(await api('/api/settings', { method: 'POST', body: { action: 'set-custom', baseUrl, model } }));
      S.tested.set(pid, { ok: true, text: 'Custom server settings saved.' });
      renderSettings();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (action === 'save-key') {
    const input = $(`set-key-${pid}`);
    const key = input?.value.trim() || '';
    if (!key) { toast('Paste an API key first.', true); return; }
    try {
      const model = $(`set-model-${pid}`)?.value.trim() || '';
      if (pid === 'custom') {
        const baseUrl = $(`set-base-${pid}`)?.value || '';
        applyAiState(await api('/api/settings', { method: 'POST', body: { action: 'set-custom', baseUrl, model } }));
      }
      applyAiState(await api('/api/settings', { method: 'POST', body: { action: 'set-key', provider: pid, key } }));
      S.tested.set(pid, { ok: true, text: 'API key saved locally.' });
      toast('API key saved locally');
      renderSettings();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (action === 'clear-key') {
    try {
      applyAiState(await api('/api/settings', { method: 'POST', body: { action: 'clear-key', provider: pid } }));
      S.tested.delete(pid);
      toast('API key removed');
      renderSettings();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (action === 'use') {
    try {
      const body = { action: 'select', provider: pid };
      const model = $(`set-model-${pid}`)?.value.trim();
      if (model) body.model = model;
      if (pid === 'custom') {
        const baseUrl = $(`set-base-${pid}`)?.value.trim() || '';
        if (!baseUrl) { toast('Enter the custom server base URL first.', true); return; }
        applyAiState(await api('/api/settings', { method: 'POST', body: { action: 'set-custom', baseUrl, model: model || undefined } }));
      }
      applyAiState(await api('/api/settings', { method: 'POST', body }));
      toast(`${S.ai.providerName} is now active`);
      renderSettings();
    } catch (err) { toast(err.message, true); }
    return;
  }
  if (action === 'test') {
    el.disabled = true;
    const old = el.textContent;
    el.textContent = 'Testing…';
    try {
      const body = { provider: pid };
      const model = $(`set-model-${pid}`)?.value.trim();
      const key = $(`set-key-${pid}`)?.value.trim();
      const baseUrl = $(`set-base-${pid}`)?.value.trim();
      if (model) body.model = model;
      if (key) body.apiKey = key;
      if (baseUrl) body.baseUrl = baseUrl;
      const out = await api('/api/test-connection', { method: 'POST', body });
      S.tested.set(pid, { ok: !!out.ok, text: out.detail || (out.ok ? 'Connection OK' : 'Connection failed') });
      if (out.ok && model) S.modelCache.set(pid, S.modelCache.get(pid) || S.providersById.get(pid)?.models || []);
    } catch (err) {
      S.tested.set(pid, { ok: false, text: err.message });
    }
    renderSettings();
    return;
  }
  if (action === 'refresh-models') {
    el.disabled = true;
    el.textContent = 'Loading…';
    try {
      const out = await api(`/api/providers/models?provider=${encodeURIComponent(pid)}`);
      S.modelCache.set(pid, out.models || []);
      S.tested.set(pid, { ok: true, text: `Loaded ${out.models.length} models from the provider.` });
      toast(`${out.models.length} models loaded`);
    } catch (err) {
      S.tested.set(pid, { ok: false, text: err.message });
    }
    renderSettings();
  }
}

async function loadModelsIfNeeded(pid) {
  const p = S.providersById.get(pid);
  if (!p || p.mode === 'web' || S.modelCache.has(pid)) return;
  if (p.requiresKey && !p.hasKey) return;
  if (p.customBase && !p.baseUrl) return;
  try {
    const out = await api(`/api/providers/models?provider=${encodeURIComponent(pid)}`);
    S.modelCache.set(pid, out.models || []);
    if (S.openProvider === pid) renderSettings();
    if (!$('model-menu').hidden) renderModelMenu();
  } catch { /* live model list is optional; static list remains */ }
}

function renderModelMenu() {
  const host = $('model-menu');
  if (!S.ai) { host.innerHTML = ''; return; }
  const providers = S.ai.providers || [];
  let html = '';
  for (const group of ['Browser automation', 'API providers', 'Custom']) {
    const items = providers.filter((p) => p.group === group);
    if (!items.length) continue;
    html += `<div class="mm-section">${esc(group)}</div>`;
    for (const p of items) {
      const selected = p.id === S.ai.provider;
      const stateClass = p.mode === 'web' ? 'key-ok' : (p.hasKey || p.keyless) ? 'key-ok' : 'key-missing';
      const stateText = selected ? (S.ai.ready ? 'Active' : 'Needs setup') : p.keyless ? 'No key' : p.hasKey ? 'Key saved' : 'Add key';
      html += `<div class="mm-row ${selected ? 'selected' : ''}" data-mm-provider="${p.id}" title="${esc(p.tagline)}">
        <span class="model-dot ${p.mode === 'web' ? 'web' : (p.hasKey || p.keyless) ? 'ok' : 'warn'}"></span>
        <span class="mm-name">${esc(p.name)}</span>
        <span class="mm-sub">${esc(p.tagline)}</span>
        <span class="mm-state ${stateClass}">${stateText}</span>
      </div>`;
      if (selected && p.mode !== 'web') {
        const models = S.modelCache.get(p.id) || p.models || [];
        if (models.length) {
          html += '<div class="mm-models">';
          for (const m of models.slice(0, 14)) {
            html += `<div class="mm-model ${p.model === m ? 'selected' : ''}" data-mm-model="${esc(m)}"><span class="radio"></span><span>${esc(m)}</span></div>`;
          }
          if (models.length > 14) html += `<div class="mm-note">${models.length - 14} more models — see Settings or type a model id there.</div>`;
          html += '</div>';
        }
        html += `<div class="mm-custom"><input type="text" id="mm-model-input" value="${esc(p.model || '')}" placeholder="Type any model id…" spellcheck="false" autocomplete="off" /><button class="btn small" id="mm-model-apply">Use</button></div>`;
      }
    }
  }
  html += `<div class="mm-foot"><div class="mm-row" data-mm-action="settings"><span class="mm-name">⚙ Manage providers &amp; API keys…</span><span class="mm-state">Ctrl+,</span></div></div>`;
  host.innerHTML = html;
}

async function selectProvider(pid, model) {
  try {
    const body = { action: 'select', provider: pid };
    if (model !== undefined) body.model = model;
    applyAiState(await api('/api/settings', { method: 'POST', body }));
    $('model-menu').hidden = true;
    const st = S.ai;
    if (st.mode === 'web') toast('Using DeepSeek Web (Chrome)');
    else if (!st.ready) toast(st.requiresKey && !st.hasKey ? `Add your ${st.providerName} API key in Settings to chat.` : `Finish setting up ${st.providerName} in Settings.`, true);
    else toast(`Using ${st.providerName} · ${st.model}`);
  } catch (e) { toast(e.message, true); }
}

async function onModelMenuClick(e) {
  const action = e.target.closest('[data-mm-action]');
  if (action) {
    if (action.dataset.mmAction === 'settings') {
      $('model-menu').hidden = true;
      setSidebarPanel('settings');
    }
    return;
  }
  const modelEl = e.target.closest('[data-mm-model]');
  if (modelEl) {
    e.stopPropagation();
    selectProvider(S.ai.provider, modelEl.dataset.mmModel);
    return;
  }
  if (e.target.closest('#mm-model-apply')) {
    const v = $('mm-model-input')?.value.trim();
    if (v) selectProvider(S.ai.provider, v);
    return;
  }
  const row = e.target.closest('[data-mm-provider]');
  if (!row) return;
  const pid = row.dataset.mmProvider;
  if (pid === S.ai.provider) {
    const p = S.providersById.get(pid);
    if (p && p.mode === 'web') { $('model-menu').hidden = true; return; }
    if (!row.parentElement.querySelector('.mm-models') && p?.requiresKey && !p.hasKey) {
      $('model-menu').hidden = true;
      setSidebarPanel('settings');
      S.openProvider = pid;
      renderSettings();
      return;
    }
    return;
  }
  await selectProvider(pid);
  if (!$('model-menu').hidden) return;
  const p = S.providersById.get(pid);
  if (p && p.mode !== 'web' && ((p.requiresKey && !p.hasKey) || (p.customBase && !p.baseUrl))) {
    setSidebarPanel('settings');
    S.openProvider = pid;
    renderSettings();
  }
}

/* ------------------------------ chat rendering ------------------------------ */

function inlineMd(s) {
  return esc(s)
    .replace(/`([^`\n]+)`/g, '<code>$1</code>')
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[\s(])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
}

function renderTextBlocks(raw) {
  const lines = String(raw ?? '').split('\n');
  let html = '';
  let para = [];
  let list = null; // 'ul' | 'ol'
  const flushPara = () => {
    if (!para.length) return;
    html += `<p>${para.map(inlineMd).join('<br>')}</p>`;
    para = [];
  };
  const closeList = () => { if (list) { html += `</${list}>`; list = null; } };
  const openList = (kind) => {
    if (list === kind) return;
    closeList();
    html += `<${kind}>`;
    list = kind;
  };
  for (const line of lines) {
    const h = /^(#{1,4})\s+(.*)$/.exec(line);
    if (h) {
      flushPara(); closeList();
      const level = h[1].length;
      html += `<h${level}>${inlineMd(h[2])}</h${level}>`;
      continue;
    }
    if (/^\s*(-{3,}|\*{3,}|_{3,})\s*$/.test(line)) {
      flushPara(); closeList();
      html += '<hr>';
      continue;
    }
    const ul = /^\s*[-*+]\s+(.*)$/.exec(line);
    if (ul) {
      flushPara(); openList('ul');
      html += `<li>${inlineMd(ul[1])}</li>`;
      continue;
    }
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (ol) {
      flushPara(); openList('ol');
      html += `<li>${inlineMd(ol[1])}</li>`;
      continue;
    }
    const bq = /^\s*>\s?(.*)$/.exec(line);
    if (bq) {
      flushPara(); closeList();
      html += `<blockquote>${inlineMd(bq[1])}</blockquote>`;
      continue;
    }
    if (!line.trim()) {
      flushPara(); closeList();
      continue;
    }
    closeList();
    para.push(line);
  }
  flushPara(); closeList();
  return html;
}

function renderFence(info, body, open = false) {
  const firstInfo = (info || '').trim().split(/\s+/)[0].toLowerCase();
  if (firstInfo === 'tool' || firstInfo === 'tool_call' || firstInfo === 'toolcall') {
    // The tool call itself is shown as a tool card; don't dump raw JSON here.
    return '<div class="tool-fence-chip">⚙ tool call</div>';
  }
  const isEdit = /\bpath\s*=/i.test(info) || /^(edit|edit_file|file|write|create|update|replace)\b/i.test(info);
  if (isEdit) {
    let p = (info.match(/\bpath\s*=\s*([^\s]+)/i) || [])[1] || info.replace(/^\w+\s*[:\-]?\s*/, '').split(/\s+/)[0] || 'file';
    p = p.replace(/[`'"]/g, '');
    const lines = String(body).replace(/\n$/, '').split('\n').length;
    return `<div class="edit-placeholder">📄 <b>${esc(p)}</b> · ${lines} line${lines === 1 ? '' : 's'} · proposed change (review below)</div>`;
  }
  const lang = (info.split(/\s+/)[0] || 'code').toLowerCase();
  const idx = S.copyStore.length;
  S.copyStore.push(body);
  return `<div class="md-code"><div class="md-code-head"><span>${esc(lang)}</span><button class="copy" data-copy-fence="${idx}">Copy</button></div><pre><code>${esc(body.replace(/\n$/, ''))}</code></pre>${open ? '<div class="edit-placeholder">Streaming code…</div>' : ''}</div>`;
}

S.copyStore = [];

function renderMarkdown(raw) {
  const text = String(raw ?? '');
  const re = /^[ \t]*```([^\n`]*)\n([\s\S]*?)\n?[ \t]*```[ \t]*$/gm;
  let out = '';
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    out += renderTextBlocks(text.slice(last, m.index));
    out += renderFence(m[1].trim(), m[2]);
    last = re.lastIndex;
  }
  let rest = text.slice(last);
  // Unterminated fence: the model is still streaming a code block.
  const open = /^[ \t]*```([^\n`]*)\n([\s\S]*)$/m.exec(rest);
  if (open) {
    out += renderTextBlocks(rest.slice(0, open.index));
    out += renderFence(open[1].trim(), open[2], true);
  } else {
    out += renderTextBlocks(rest);
  }
  return out;
}

function roleLabel() {
  if (!S.ai) return 'Assistant';
  return S.ai.mode === 'web' ? 'DeepSeek Web' : S.ai.providerName;
}

const TOOL_ICONS = {
  list_dir: '📁', read_file: '📄', search: '🔍', write_file: '✍️', run_command: '⌨️',
};

function renderToolCards() {
  let html = '';
  for (const t of S.agentTools) {
    const icon = TOOL_ICONS[t.tool] || '⚙️';
    const args = summarizeToolArgs(t.tool, t.args);
    const state = t.status === 'running' ? 'running…' : t.status === 'error' ? 'failed' : 'done';
    const cls = `tool-card ${t.status}${t.tool === 'write_file' ? ' write' : ''}${t.folded ? ' collapsed' : ''}`;
    html += `<div class="${cls}" data-tool-id="${esc(t.id)}">
      <div class="tool-card-head" data-action="fold-tool" data-id="${esc(t.id)}" title="Click to ${t.folded ? 'expand' : 'fold'} the result">
        <span class="tool-ic">${icon}</span>
        <span class="tool-name">${esc(t.tool)}</span>
        <span class="tool-args">${esc(args)}</span>
        <span class="tool-state">${state}</span>
      </div>
      ${t.output ? `<pre>${esc(t.output)}</pre>` : ''}
    </div>`;
  }
  return html;
}

function renderChat() {
  const log = $('chat-log');
  const nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 140;
  S.copyStore = [];
  let html = '';
  if (!S.messages.length && !S.busy) {
    html = `<div class="chat-empty">
      <b>Ask the AI to build or change something</b><br>
      Every edit is shown as a diff under <b>Proposed changes</b> and written only after you click <b>Apply</b>.<br><br>
      Turn on <b>⚡ Agent mode</b> below the input and the AI can read files, search the project, write changes itself and run commands (you approve every command) — like OpenCode.<br><br>
      Press <kbd>Ctrl</kbd>+<kbd>K</kbd> for the command palette, <kbd>Ctrl</kbd>+<kbd>P</kbd> to quick-open a file, <kbd>Ctrl</kbd>+<kbd>Shift</kbd>+<kbd>F</kbd> to search the project.<br><br>
      Use the model button above to switch between DeepSeek Web (Chrome, no key) and API providers such as OpenAI, Claude, Gemini, Qwen, NVIDIA NIM, Groq, OpenRouter and custom servers.
    </div>`;
  }
  for (const msg of S.messages) {
    if (msg.role === 'user') {
      html += `<div class="msg msg-user"><div class="msg-role">You</div><div class="msg-body">${esc(msg.text).replace(/\n/g, '<br>')}</div></div>`;
    } else if (msg.role === 'assistant') {
      const meta = [];
      if (msg.editsCount) meta.push(`${msg.editsCount} change${msg.editsCount === 1 ? '' : 's'} proposed`);
      if (msg.agent) meta.push(`agent · ${msg.steps || 1} step${msg.steps === 1 ? '' : 's'}`);
      if (msg.model) meta.push(msg.model);
      if (msg.provider && msg.provider !== msg.model && !msg.model) meta.push(msg.provider);
      const copyIdx = S.copyStore.length;
      S.copyStore.push(msg.text || '');
      html += `<div class="msg msg-assistant"><button class="msg-copy" data-copy-msg="${copyIdx}" title="Copy reply">Copy</button>`
        + `<div class="msg-role">${esc(msg.label || roleLabel())}${msg.model ? ` <span class="chip">${esc(msg.model)}</span>` : ''}</div>`;
      if (msg.reasoning) {
        html += `<details class="reasoning"><summary>Reasoning (${msg.reasoning.length.toLocaleString()} chars)</summary><div class="msg-thinking">${esc(msg.reasoning)}</div></details>`;
      }
      html += `<div class="msg-body md">${renderMarkdown(msg.text || '')}</div>`;
      if (meta.length) html += `<div class="msg-meta">${meta.map((t) => `<span class="chip">${esc(t)}</span>`).join('')}</div>`;
      html += '</div>';
    } else if (msg.role === 'error') {
      html += `<div class="msg msg-error"><div class="msg-role">Error${msg.code ? ' · ' + esc(msg.code) : ''}</div><div class="msg-body">${esc(msg.text)}</div></div>`;
    } else if (msg.role === 'note') {
      html += `<div class="msg msg-note"><div class="msg-body">${esc(msg.text)}</div></div>`;
    }
  }
  html += renderToolCards();
  if (S.busy) {
    html += `<div class="msg msg-assistant streaming"><div class="msg-role">${esc(roleLabel())} <span class="pulse"></span></div>`
      + `<div class="msg-status">${esc(S.streamStatus || 'Working…')}</div>`;
    if (S.streamReasoning) {
      html += `<details class="reasoning" open><summary>Reasoning…</summary><div class="msg-thinking">${esc(S.streamReasoning.slice(-3000))}</div></details>`;
    }
    if (S.streamText) {
      html += `<div class="msg-body md">${renderMarkdown(S.streamText)}</div>`;
    }
    html += '</div>';
  }
  log.innerHTML = html;
  if (nearBottom || S.busy) log.scrollTop = log.scrollHeight;
}

function renderDiff(oldText, newText, existed) {
  const parts = diffLines(oldText, newText || '');
  const rows = [];
  let added = 0;
  let removed = 0;
  let oldNo = 1;
  let newNo = 1;
  const pushLines = (text, cls, prefix) => {
    const lines = String(text).split('\n');
    if (lines.length && lines[lines.length - 1] === '') lines.pop();
    for (const line of lines) {
      const o = cls === 'add' ? '' : oldNo++;
      const n = cls === 'del' ? '' : newNo++;
      rows.push(`<div class="dline ${cls}"><span class="dnum">${o}</span><span class="dnum2">${n}</span><span class="sign">${prefix}</span><span class="dtext">${line ? esc(line) : '&nbsp;'}</span></div>`);
    }
  };
  for (const p of parts) {
    const count = typeof p.count === 'number' ? p.count : p.value.split('\n').length - 1;
    if (p.added) { added += count; pushLines(p.value, 'add', '+'); }
    else if (p.removed) { removed += count; pushLines(p.value, 'del', '-'); }
    else pushLines(p.value, 'ctx', ' ');
  }
  const MAX = 260;
  let body = rows.slice(0, MAX).join('');
  if (rows.length > MAX) {
    body += `<div class="dline ctx"><span class="dnum"></span><span class="dnum2"></span><span class="sign"></span><span class="dtext">… ${rows.length - MAX} more lines</span></div>`;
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
    const folded = S.folded.has(ed.id);
    html += `<div class="edit-card${folded ? ' folded' : ''}" data-id="${ed.id}">
      <div class="edit-head">
        <button class="fold" data-action="fold-one" data-id="${ed.id}" title="Fold / unfold diff">${folded ? '▸' : '▾'}</button>
        <span class="edit-path" data-action="open-edit" data-path="${esc(ed.path)}" title="Open ${esc(ed.path)}">${esc(ed.path)}</span>${badge}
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
  $('send-btn').hidden = S.busy;
  $('stop-btn').hidden = !S.busy;
  const hint = $('composer-hint');
  hint.textContent = S.busy ? (S.streamStatus || 'Waiting for the model…') : 'Idle';
  hint.classList.toggle('busy', S.busy);
}

function upsertToolCard(ev) {
  let card = S.agentTools.find((t) => t.id === ev.id);
  if (!card) {
    card = { id: ev.id, tool: ev.tool, args: ev.args, status: 'running', output: '', folded: false };
    S.agentTools.push(card);
  }
  if (ev.status) card.status = ev.status;
  if (typeof ev.output === 'string' && ev.output) card.output = ev.output;
  if (ev.summary && !card.output) card.output = ev.summary;
  if (ev.status === 'done' || ev.status === 'error') card.folded = true;
  renderChat();
}

async function onFileChanged(rel) {
  await reloadTree();
  const tab = S.tabs.get(rel);
  if (tab && !tab.dirty) {
    try {
      const file = await api('/api/file?path=' + encodeURIComponent(rel));
      tab.saved = file.content;
      tab.content = file.content;
      tab.state = makeTabState(tab);
      if (S.activePath === rel) editor.setState(tab.state);
      renderTabs();
      updateEditorBar();
    } catch { /* file may have been deleted */ }
  }
}

function handleChatEvent(ev) {
  if (ev.type === 'status') {
    S.streamStatus = ev.text || 'Working…';
    $('composer-hint').textContent = S.streamStatus;
    renderChat();
  } else if (ev.type === 'tool') {
    upsertToolCard(ev);
    if (ev.status === 'done' && ev.tool === 'write_file' && ev.args?.path) {
      onFileChanged(ev.args.path).catch(() => {});
    }
  } else if (ev.type === 'tool_confirm') {
    askCommandConfirm(ev.id, ev.command).catch(() => {});
  } else if (ev.type === 'file_changed') {
    if (ev.path) onFileChanged(ev.path).catch(() => {});
  } else if (ev.type === 'note') {
    S.messages.push({ role: 'note', text: ev.text || '' });
    renderChat();
  } else if (ev.type === 'delta') {
    S.streamText = ev.text || '';
    const now = Date.now();
    if (now - S.lastStreamRender > 180) {
      S.lastStreamRender = now;
      renderChat();
    }
  } else if (ev.type === 'reasoning') {
    S.streamReasoning = ev.text || '';
    const now = Date.now();
    if (now - S.lastStreamRender > 250) {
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
    const source = ev.source || 'dom';
    S.messages.push({
      role: 'assistant',
      text: ev.reply || '',
      reasoning: ev.reasoning || '',
      editsCount: ev.edits ? ev.edits.length : 0,
      agent: !!ev.agent,
      steps: ev.steps || 0,
      model: ev.model || '',
      provider: ev.provider || '',
      label: ev.provider === 'deepseek-web' || source === 'sse' || source === 'dom' || source === 'clipboard'
        ? 'DeepSeek Web'
        : (S.providersById.get(ev.provider)?.name || roleLabel()),
    });
    if (Array.isArray(ev.rejected) && ev.rejected.length) {
      S.messages.push({ role: 'error', code: 'SKIPPED FILES', text: ev.rejected.map((r) => `${r.path}: ${r.reason}`).join('; ') });
    }
    if ((!ev.edits || !ev.edits.length) && source !== 'api' && !ev.agent) {
      S.messages.push({ role: 'note', text: 'No file changes were found in this reply. If you asked for an edit, check the reply — the model may not have used the edit block format.' });
    }
  } else if (ev.type === 'error') {
    S.messages.push({ role: 'error', code: ev.code || 'ERROR', text: ev.message || 'Something went wrong' });
    if (ev.code === 'NOT_LOGGED_IN' || ev.code === 'NO_RESPONSE' || ev.code === 'NO_INPUT') refreshBrowserStatus();
  }
}

function stopChat() {
  if (!S.busy) return;
  S.streamStatus = 'Stopping…';
  $('composer-hint').textContent = S.streamStatus;
  try { S.abortCtrl?.abort(); } catch { /* ignore */ }
  // Also tell the server to abort (works for API streams even if fetch abort races).
  fetch('/api/chat/stop', { method: 'POST' }).catch(() => {});
}

async function sendChat() {
  if (S.busy) return;
  const input = $('chat-input');
  const text = input.value.trim();
  if (!text) return;
  if (!S.projectRoot) { showWelcome(); return; }

  if (S.ai && S.ai.mode !== 'web' && !S.ai.ready) {
    setSidebarPanel('settings');
    S.openProvider = S.ai.provider;
    renderSettings();
    toast(S.ai.requiresKey && !S.ai.hasKey
      ? `Add your ${S.ai.providerName} API key in Settings first.`
      : `Finish setting up ${S.ai.providerName} in Settings first.`, true);
    return;
  }

  const agentMode = !!$('agent-toggle')?.checked;
  S.busy = true;
  S.streamText = '';
  S.streamReasoning = '';
  S.agentTools = [];
  S.streamStatus = agentMode
    ? 'Agent: preparing the project context…'
    : (S.ai?.mode === 'web' ? 'Sending to DeepSeek Web…' : `Asking ${S.ai?.providerName || 'the model'}…`);
  S.messages.push({ role: 'user', text });
  input.value = '';
  autoGrowInput();
  S.abortCtrl = new AbortController();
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
        agent: agentMode,
      }),
      signal: S.abortCtrl.signal,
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
    if (e?.name === 'AbortError' || S.abortCtrl?.signal.aborted) {
      if (S.streamText.trim()) {
        S.messages.push({ role: 'note', text: 'Response stopped. The partial reply is above.' });
      } else {
        S.messages.push({ role: 'note', text: 'Response stopped.' });
      }
    } else {
      S.messages.push({ role: 'error', text: e.message || String(e) });
    }
  } finally {
    S.busy = false;
    S.streamText = '';
    S.streamReasoning = '';
    S.streamStatus = '';
    S.abortCtrl = null;
    if (toolConfirmResolve) answerCommandConfirm(false);
    renderChat();
    setBusyUI();
    refreshBrowserStatus();
  }
}

/* ------------------------------ command palette / quick open ------------------------------ */

function paletteCommands() {
  const items = [
    { id: 'open-folder', label: 'Open project folder…', hint: 'Ctrl+O', run: () => chooseProject() },
    { id: 'save', label: 'Save active file', hint: 'Ctrl+S', run: () => saveActive() },
    { id: 'explorer', label: 'Show Explorer', hint: 'Ctrl+Shift+E', run: () => setSidebarPanel('explorer') },
    { id: 'search', label: 'Search across files', hint: 'Ctrl+Shift+F', run: () => setSidebarPanel('search') },
    { id: 'settings', label: 'Open Settings — providers & API keys', hint: 'Ctrl+,', run: () => setSidebarPanel('settings') },
    { id: 'chat', label: 'Toggle AI chat panel', hint: 'Ctrl+L', run: () => toggleChat() },
    { id: 'new-chat', label: 'Start a new chat', hint: '', run: () => startNewChat() },
    {
      id: 'agent-mode',
      label: `${S.agentMode ? 'Turn off' : 'Turn on'} agent mode (AI can use tools)`,
      hint: '',
      run: () => {
        const box = $('agent-toggle');
        box.checked = !box.checked;
        box.dispatchEvent(new Event('change'));
        toast(box.checked ? 'Agent mode on — the AI can read files, write changes and run commands (you approve commands).' : 'Agent mode off.');
      },
    },
    { id: 'theme', label: `Switch to ${S.theme === 'dark' ? 'light' : 'dark'} theme`, hint: '', run: () => { S.theme = S.theme === 'dark' ? 'light' : 'dark'; localStorage.setItem('theme', S.theme); applyTheme(); } },
    { id: 'refresh', label: 'Refresh explorer', hint: '', run: () => reloadTree() },
  ];
  if (S.ai?.mode === 'web') {
    items.push({ id: 'chrome', label: 'Open DeepSeek in Chrome', hint: '', run: () => openOrRecheck() });
  }
  for (const p of S.ai?.providers || []) {
    if (p.mode === 'web') continue;
    items.push({ id: 'provider-' + p.id, label: `Use ${p.name}${p.model ? ' · ' + p.model : ''}`, hint: 'Provider', run: () => selectProvider(p.id) });
  }
  for (const ed of S.pending) {
    items.push({ id: 'edit-' + ed.id, label: `Open proposed change: ${ed.path}`, hint: 'Diff', run: () => openFile(ed.path) });
  }
  return items;
}

function fuzzyMatch(query, text) {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  if (!q) return { score: 0 };
  const idx = t.indexOf(q);
  if (idx >= 0) return { score: 100 - idx };
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let i = 0; i < t.length && qi < q.length; i++) {
    if (t[i] === q[qi]) { qi++; streak++; score += 2 + streak; if (i === 0 || /[\/\-_. ]/.test(t[i - 1])) score += 3; }
    else streak = 0;
  }
  return qi === q.length ? { score } : null;
}

function renderPalette() {
  const p = S.palette;
  const input = $('palette-input');
  const list = $('palette-list');
  const q = p.query.trim();
  let items = [];
  const wantFiles = p.mode === 'files';
  const wantCommands = p.mode === 'commands';
  if (!wantCommands && S.projectRoot) {
    for (const path of flattenTree(S.tree)) {
      const m = fuzzyMatch(q, path);
      if (m) items.push({ kind: 'file', label: path, hint: 'File', ic: fileIcon(path), score: m.score + 20, run: () => openFile(path) });
    }
  }
  if (!wantFiles) {
    for (const c of paletteCommands()) {
      const m = fuzzyMatch(q, c.label);
      if (m) items.push({ kind: 'cmd', label: c.label, hint: c.hint || 'Command', ic: '›', score: m.score, run: c.run });
    }
  }
  items.sort((a, b) => b.score - a.score);
  items = items.slice(0, 80);
  p.items = items;
  if (p.index >= items.length) p.index = Math.max(0, items.length - 1);
  if (!items.length) {
    list.innerHTML = `<div class="pl-empty">${q ? 'No matching files or commands.' : 'Type to search files and commands.'}</div>`;
    return;
  }
  let html = '';
  let lastKind = '';
  items.forEach((it, i) => {
    if (it.kind !== lastKind) {
      lastKind = it.kind;
      html += `<div class="pl-group">${it.kind === 'file' ? 'Files' : 'Commands'}</div>`;
    }
    let label = esc(it.label);
    if (q) {
      const at = it.label.toLowerCase().indexOf(q.toLowerCase());
      if (at >= 0) label = esc(it.label.slice(0, at)) + '<mark>' + esc(it.label.slice(at, at + q.length)) + '</mark>' + esc(it.label.slice(at + q.length));
    }
    html += `<div class="pl-row ${i === p.index ? 'active' : ''}" data-pl-idx="${i}"><span class="pl-ic">${esc(it.ic || '›')}</span><span class="pl-label">${label}</span><span class="pl-hint">${esc(it.hint)}</span></div>`;
  });
  list.innerHTML = html;
  list.querySelector('.pl-row.active')?.scrollIntoView({ block: 'nearest' });
}

function openPalette(mode = 'all') {
  S.palette = { open: true, mode, query: '', items: [], index: 0 };
  $('palette').hidden = false;
  const input = $('palette-input');
  input.placeholder = mode === 'files' ? 'Search files by name…' : mode === 'commands' ? 'Type a command…' : 'Type a command or file name…';
  input.value = '';
  renderPalette();
  setTimeout(() => input.focus(), 20);
}

function closePalette() {
  S.palette.open = false;
  $('palette').hidden = true;
}

function runPaletteItem(idx) {
  const it = S.palette.items[idx];
  if (!it) return;
  closePalette();
  it.run();
}

function toggleChat() {
  S.chatHidden = !S.chatHidden;
  $('app').classList.toggle('chat-hidden', S.chatHidden);
  if (!S.chatHidden) setTimeout(() => $('chat-input').focus(), 30);
}

async function chooseProject(forceWelcome = false) {
  if (S.busy) { toast('Wait for the reply to finish (or press Stop) first.', true); return; }
  if (S.tabs.size && [...S.tabs.values()].some((t) => t.dirty) && !confirm('Some files have unsaved changes. Switch project anyway?')) return;
  if (!forceWelcome && window.deepseekDesktop?.pickFolder) {
    try {
      const picked = await window.deepseekDesktop.pickFolder();
      if (picked) await openProject(picked);
    } catch (e) { toast(e.message || String(e), true); }
    return;
  }
  showWelcome();
}

function autoGrowInput() {
  const el = $('chat-input');
  el.style.height = 'auto';
  el.style.height = Math.min(200, Math.max(64, el.scrollHeight)) + 'px';
}

/* ------------------------------ events / init ------------------------------ */

function bindEvents() {
  // welcome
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

  // activity bar
  document.querySelectorAll('#activitybar .ab-item[data-panel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (S.sidebarHidden) setSidebarPanel(btn.dataset.panel);
      else if (S.sidebarPanel === btn.dataset.panel) toggleSidebar();
      else setSidebarPanel(btn.dataset.panel);
    });
  });
  $('ab-chat').addEventListener('click', toggleChat);
  $('ab-theme').addEventListener('click', () => {
    S.theme = S.theme === 'dark' ? 'light' : 'dark';
    localStorage.setItem('theme', S.theme);
    applyTheme();
  });
  $('collapse-chat-btn').addEventListener('click', toggleChat);
  $('sb-project').addEventListener('click', () => chooseProject());
  $('sb-provider').addEventListener('click', () => {
    setSidebarPanel('settings');
    if (S.ai) { S.openProvider = S.ai.provider; renderSettings(); }
  });

  // search
  $('search-input').addEventListener('input', scheduleSearch);
  $('search-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { clearTimeout(S.search.timer); runSearch(); }
    if (e.key === 'Escape') { $('search-input').value = ''; S.search.q = ''; S.search.results = null; renderSearch(); }
  });
  $('search-case').addEventListener('click', () => { S.search.caseSensitive = !S.search.caseSensitive; runSearch(); });
  $('search-regex').addEventListener('click', () => { S.search.regex = !S.search.regex; runSearch(); });
  $('search-results').addEventListener('click', (e) => {
    const hit = e.target.closest('.sr-hit');
    const head = e.target.closest('.sr-file-head');
    if (hit) openFile(hit.dataset.path, { line: Number(hit.dataset.line) });
    else if (head) openFile(head.dataset.path);
  });

  // settings
  $('settings-host').addEventListener('click', onSettingsClick);
  $('settings-host').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.matches('input')) {
      e.preventDefault();
      const pid = e.target.id.replace(/^set-(key|model|base)-/, '');
      const action = e.target.id.startsWith('set-key-') ? 'save-key' : 'use';
      const btn = document.querySelector(`.prov-card[data-pid="${pid}"] [data-set-action="${action}"]`);
      if (btn) btn.click();
    }
  });

  // model menu
  $('model-btn').addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = $('model-menu');
    const willOpen = menu.hidden;
    menu.hidden = !willOpen;
    if (willOpen) {
      renderModelMenu();
      const p = S.providersById.get(S.ai?.provider);
      if (p) loadModelsIfNeeded(p.id);
    }
  });
  $('model-menu').addEventListener('click', onModelMenuClick);
  $('model-menu').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && e.target.id === 'mm-model-input') {
      e.preventDefault();
      const v = e.target.value.trim();
      if (v) selectProvider(S.ai.provider, v);
    }
  });
  document.addEventListener('click', (e) => {
    if (!$('model-menu').hidden && !e.target.closest('#model-menu') && !e.target.closest('#model-btn')) {
      $('model-menu').hidden = true;
    }
  });

  // browser + chat
  $('open-browser-btn').addEventListener('click', openOrRecheck);
  $('new-chat-btn').addEventListener('click', startNewChat);
  $('send-btn').addEventListener('click', sendChat);
  $('stop-btn').addEventListener('click', stopChat);

  // agent mode + command approval
  $('agent-toggle').checked = S.agentMode;
  $('agent-toggle').addEventListener('change', () => {
    S.agentMode = $('agent-toggle').checked;
    localStorage.setItem('agentMode', S.agentMode ? '1' : '0');
  });
  $('tool-confirm-approve').addEventListener('click', () => answerCommandConfirm(true));
  $('tool-confirm-deny').addEventListener('click', () => answerCommandConfirm(false));
  $('chat-input').addEventListener('input', autoGrowInput);
  $('chat-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      sendChat();
    }
  });
  $('chat-log').addEventListener('click', async (e) => {
    const foldHead = e.target.closest('[data-action="fold-tool"]');
    if (foldHead) {
      const card = S.agentTools.find((t) => t.id === foldHead.dataset.id);
      if (card) { card.folded = !card.folded; renderChat(); }
      return;
    }
    const fenceBtn = e.target.closest('[data-copy-fence]');
    if (fenceBtn) {
      const text = S.copyStore[Number(fenceBtn.dataset.copyFence)] || '';
      try { await navigator.clipboard.writeText(text); fenceBtn.textContent = 'Copied'; setTimeout(() => { fenceBtn.textContent = 'Copy'; }, 1200); } catch { toast('Copy failed', true); }
      return;
    }
    const msgBtn = e.target.closest('[data-copy-msg]');
    if (msgBtn) {
      const text = S.copyStore[Number(msgBtn.dataset.copyMsg)] || '';
      try { await navigator.clipboard.writeText(text); msgBtn.textContent = 'Copied'; setTimeout(() => { msgBtn.textContent = 'Copy'; }, 1200); } catch { toast('Copy failed', true); }
    }
  });

  // pending
  $('pending').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-action]');
    if (!btn) return;
    const action = btn.dataset.action;
    const id = Number(btn.dataset.id);
    if (action === 'apply-all') applySelected(S.pending.map((ed) => ed.id));
    else if (action === 'discard-all') { S.pending = []; S.folded.clear(); renderPending(); }
    else if (action === 'apply-one') applySelected([id]);
    else if (action === 'discard-one') {
      S.pending = S.pending.filter((ed) => ed.id !== id);
      S.folded.delete(id);
      renderPending();
    } else if (action === 'fold-one') {
      if (S.folded.has(id)) S.folded.delete(id);
      else S.folded.add(id);
      renderPending();
    } else if (action === 'open-edit') {
      openFile(btn.dataset.path);
      const card = S.pending.find((ed) => ed.path === btn.dataset.path);
      if (card) {
        const tab = S.tabs.get(card.path);
        if (tab && card.content) {
          // Open the proposed content in a scratch preview? Keep the real file; show toast instead.
          toast(`Proposed change for ${card.path} is shown in the diff under Proposed changes.`);
        }
      }
    }
  });

  // command palette
  $('palette-input').addEventListener('input', (e) => { S.palette.query = e.target.value; S.palette.index = 0; renderPalette(); });
  $('palette-input').addEventListener('keydown', (e) => {
    const p = S.palette;
    if (e.key === 'Escape') { e.preventDefault(); closePalette(); }
    else if (e.key === 'ArrowDown') { e.preventDefault(); if (p.items.length) { p.index = (p.index + 1) % p.items.length; renderPalette(); } }
    else if (e.key === 'ArrowUp') { e.preventDefault(); if (p.items.length) { p.index = (p.index - 1 + p.items.length) % p.items.length; renderPalette(); } }
    else if (e.key === 'Enter') { e.preventDefault(); runPaletteItem(p.index); }
  });
  $('palette').addEventListener('mousedown', (e) => { if (e.target === $('palette')) closePalette(); });
  $('palette-list').addEventListener('mousedown', (e) => {
    const row = e.target.closest('[data-pl-idx]');
    if (row) { e.preventDefault(); runPaletteItem(Number(row.dataset.plIdx)); }
  });
  $('palette-list').addEventListener('mousemove', (e) => {
    const row = e.target.closest('[data-pl-idx]');
    if (row && Number(row.dataset.plIdx) !== S.palette.index) {
      S.palette.index = Number(row.dataset.plIdx);
      renderPalette();
    }
  });

  // tabs: middle click handled in renderTabs
  window.addEventListener('keydown', (e) => {
    const mod = e.ctrlKey || e.metaKey;
    const key = e.key.toLowerCase();
    if (!$('tool-confirm').hidden) {
      if (e.key === 'Enter') { e.preventDefault(); answerCommandConfirm(true); return; }
      if (e.key === 'Escape') { e.preventDefault(); answerCommandConfirm(false); return; }
    }
    if (mod && key === 's') { e.preventDefault(); saveActive(); return; }
    if (mod && e.shiftKey && key === 'p') { e.preventDefault(); openPalette('commands'); return; }
    if (mod && key === 'p') { e.preventDefault(); openPalette('files'); return; }
    if (mod && key === 'k') { e.preventDefault(); openPalette('all'); return; }
    if (mod && key === ',') { e.preventDefault(); setSidebarPanel('settings'); return; }
    if (mod && key === 'b') { e.preventDefault(); toggleSidebar(); return; }
    if (mod && key === 'l') { e.preventDefault(); toggleChat(); return; }
    if (mod && e.shiftKey && key === 'e') { e.preventDefault(); setSidebarPanel('explorer'); return; }
    if (mod && e.shiftKey && key === 'f') { e.preventDefault(); setSidebarPanel('search'); return; }
    if (e.key === 'F1') { e.preventDefault(); openPalette('commands'); return; }
    if (mod && key === 'w' && S.activePath && !S.palette.open) { e.preventDefault(); closeTab(S.activePath); return; }
    if (e.key === 'Escape') {
      if (S.palette.open) { closePalette(); return; }
      if (!$('model-menu').hidden) { $('model-menu').hidden = true; return; }
      if (e.target.closest('.cm-editor') && S.activePath) {
        closeSearchPanelIfAny();
      }
    }
  });

  window.addEventListener('beforeunload', (e) => {
    saveProjectTabs();
    if ([...S.tabs.values()].some((t) => t.dirty)) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
}

function closeSearchPanelIfAny() { /* placeholder: CodeMirror search panel closes with Esc by default */ }

async function init() {
  applyTheme();
  initEditor();
  bindEvents();
  setSidebarPanel('explorer');
  updateProjectLabels();
  try {
    const st = await api('/api/state');
    S.projectRoot = st.projectRoot || null;
    applyBrowser(st.browser);
    applyAiState(st.ai);
    updateProjectLabels();
    if (S.projectRoot) {
      await reloadTree();
      renderChat();
      loadProjectSaved();
      if (!$('welcome').hidden) $('welcome').hidden = true;
    } else {
      renderChat();
      showWelcome();
    }
  } catch (e) {
    toast(e.message, true);
    showWelcome(e.message);
  }
  setInterval(refreshBrowserStatus, 8000);
  setInterval(async () => {
    if (S.busy) return;
    try {
      const st = await api('/api/state');
      if (st.ai) applyAiState(st.ai);
      applyBrowser(st.browser);
    } catch { /* ignore */ }
  }, 15000);
}

init();

