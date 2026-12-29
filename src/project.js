import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { DATA_DIR } from './config.js';
import {
  normalizeRelPath, rankPathsForPrompt,
  PROMPT_FILE_MAX_CHARS, PROMPT_FILES_TOTAL_CHARS,
} from './edits.js';

const IGNORED_DIRS = new Set([
  'node_modules', '.git', '.hg', '.svn', '.next', '.nuxt', '.svelte-kit', '.turbo',
  '.cache', '.parcel-cache', '__pycache__', '.venv', 'venv', 'env', 'coverage',
  '.idea', '.pytest_cache', '.mypy_cache', '.gradle', '.terraform', 'bower_components',
]);

const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_ENTRIES = 4000;
const MAX_DEPTH = 10;

const STATE_FILE = path.join(DATA_DIR, 'state.json');

let projectRoot = null;
let cachedTree = null;

function readStateFile() {
  try { return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function writeStateFile(patch) {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify({ ...readStateFile(), ...patch }, null, 2));
  } catch { /* non-critical */ }
}

export function initProjectFromState() {
  const st = readStateFile();
  if (st.lastProject && fs.existsSync(st.lastProject) && fs.statSync(st.lastProject).isDirectory()) {
    projectRoot = path.resolve(st.lastProject);
  }
}

export function getRoot() { return projectRoot; }

export function setRoot(dir) {
  let p = String(dir || '').trim().replace(/^"|"$/g, '').replace(/^'|'$/g, '');
  if (!p) throw new Error('Project path is empty');
  if (p === '~' || p.startsWith('~/') || p.startsWith('~\\')) {
    p = path.join(process.env.USERPROFILE || process.env.HOME || '', p.slice(1));
  }
  p = path.resolve(p);
  let stat;
  try { stat = fs.statSync(p); } catch { throw new Error(`Folder not found: ${p}`); }
  if (!stat.isDirectory()) throw new Error(`Not a folder: ${p}`);
  projectRoot = fs.realpathSync(p);
  cachedTree = null;
  writeStateFile({ lastProject: projectRoot });
  return projectRoot;
}

function isIgnoredName(name) {
  return IGNORED_DIRS.has(name);
}

/** Safe absolute path for a project-relative path. Blocks traversal and symlink escapes. */
export function resolveSafe(rel) {
  if (!projectRoot) throw new Error('No project is open');
  const norm = normalizeRelPath(rel);
  if (!norm) throw new Error(`Invalid path: ${rel}`);
  const abs = path.resolve(projectRoot, norm);
  const rootWithSep = projectRoot.endsWith(path.sep) ? projectRoot : projectRoot + path.sep;
  if (!abs.startsWith(rootWithSep)) throw new Error(`Path escapes project: ${rel}`);
  // If the file exists, make sure its real path is still inside the project (symlink safety).
  try {
    const real = fs.realpathSync(abs);
    if (real !== projectRoot && !real.startsWith(rootWithSep)) throw new Error(`Path escapes project through a link: ${rel}`);
  } catch (e) {
    if (e && e.code !== 'ENOENT') throw e;
  }
  return { abs, rel: norm };
}

export function buildTree() {
  if (!projectRoot) return [];
  let count = 0;
  function walk(dirAbs, dirRel, depth) {
    if (depth > MAX_DEPTH || count >= MAX_ENTRIES) return [];
    let entries;
    try { entries = fs.readdirSync(dirAbs, { withFileTypes: true }); } catch { return []; }
    const dirs = [];
    const files = [];
    for (const ent of entries) {
      const name = ent.name;
      if (isIgnoredName(name)) continue;
      const rel = dirRel ? `${dirRel}/${name}` : name;
      let isDir = ent.isDirectory();
      let isFile = ent.isFile();
      if (ent.isSymbolicLink()) {
        try {
          const st = fs.statSync(path.join(dirAbs, name));
          isDir = false; // never follow directory symlinks (cycles)
          isFile = st.isFile();
        } catch { continue; }
      }
      if (isDir) dirs.push({ name, path: rel, type: 'dir' });
      else if (isFile) files.push({ name, path: rel, type: 'file' });
    }
    const cmp = (a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    dirs.sort(cmp);
    files.sort(cmp);
    const out = [];
    for (const d of dirs) {
      if (count >= MAX_ENTRIES) break;
      count++;
      out.push({ ...d, children: walk(path.join(dirAbs, d.name), d.path, depth + 1) });
    }
    for (const f of files) {
      if (count >= MAX_ENTRIES) break;
      count++;
      out.push(f);
    }
    return out;
  }
  return walk(projectRoot, '', 0);
}

export function getTree(force = false) {
  if (!cachedTree || force) cachedTree = buildTree();
  return cachedTree;
}

function flattenFiles(tree) {
  const out = [];
  (function walk(nodes) {
    for (const n of nodes || []) {
      if (n.type === 'file') out.push(n.path);
      else if (n.children) walk(n.children);
    }
  })(tree);
  return out;
}

/**
 * Read the text contents of the project's files so the cloud model can actually
 * see the code (not just the file names). Files are ranked by relevance to the
 * user's request (explicitly mentioned paths first), then read until the prompt
 * budget is full. Binary files and files bigger than the editor limit are
 * skipped; large text files are truncated and the total size is capped so the
 * message stays inside DeepSeek's input limit.
 * @returns {Promise<{files: {path: string, content: string, truncated: boolean}[], skipped: {path: string, reason: string}[], omitted: string[], truncated: string[], totalChars: number, totalFiles: number}>}
 */
export async function collectPromptFiles({
  exclude = [],
  perFileChars = PROMPT_FILE_MAX_CHARS,
  totalChars = PROMPT_FILES_TOTAL_CHARS,
  maxFiles = 40,
  query = '',
  activePath = null,
} = {}) {
  if (!projectRoot) return { files: [], skipped: [], omitted: [], truncated: [], totalChars: 0, totalFiles: 0 };
  const skipSet = new Set((exclude || []).filter(Boolean));
  const allPaths = flattenFiles(getTree()).filter((p) => !skipSet.has(p));
  const paths = rankPathsForPrompt(allPaths, { query, activePath });
  const files = [];
  const skipped = [];
  const omitted = [];
  const truncated = [];
  let used = 0;
  for (const p of paths) {
    if (files.length >= maxFiles) { skipped.push({ path: p, reason: 'too many files' }); omitted.push(p); continue; }
    if (used >= totalChars) { skipped.push({ path: p, reason: 'context limit' }); omitted.push(p); continue; }
    let file;
    try {
      file = await readFile(p);
    } catch (e) {
      skipped.push({ path: p, reason: e?.message || 'unreadable' });
      continue;
    }
    let content = file.content;
    let cut = false;
    const cap = Math.min(perFileChars, totalChars - used);
    if (content.length > cap) { content = content.slice(0, cap); cut = true; }
    used += content.length;
    files.push({ path: p, content, truncated: cut });
    if (cut) truncated.push(p);
  }
  return { files, skipped, omitted, truncated, totalChars: used, totalFiles: allPaths.length };
}

function isProbablyBinary(buf) {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

export async function readFile(rel) {
  const { abs, rel: norm } = resolveSafe(rel);
  const stat = await fsp.stat(abs);
  if (!stat.isFile()) throw new Error(`Not a file: ${norm}`);
  if (stat.size > MAX_FILE_BYTES) throw new Error(`File is too large to open (${Math.round(stat.size / 1024)} KB)`);
  const buf = await fsp.readFile(abs);
  if (isProbablyBinary(buf)) throw new Error(`Not a text file: ${norm}`);
  return { path: norm, content: buf.toString('utf8') };
}

/** Save from the editor (no backup, this is a normal manual save). */
export async function writeRaw(rel, content) {
  const { abs, rel: norm } = resolveSafe(rel);
  await fsp.mkdir(path.dirname(abs), { recursive: true });
  // Re-check after mkdir in case a symlinked parent was created somehow.
  resolveSafe(norm);
  await fsp.writeFile(abs, String(content ?? ''), 'utf8');
  cachedTree = null;
  return { path: norm };
}

function projectBackupRoot() {
  const hash = crypto.createHash('sha1').update(projectRoot).digest('hex').slice(0, 10);
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(DATA_DIR, 'backups', hash, stamp);
}

/** Inspect what an edit would do without touching disk. */
export async function inspectTarget(rel) {
  const { abs, rel: norm } = resolveSafe(rel);
  let exists = false;
  let oldContent = '';
  try {
    const stat = await fsp.stat(abs);
    if (!stat.isFile()) return { path: norm, exists: false, oldContent: '', error: 'A folder with this name already exists' };
    exists = true;
    if (stat.size > MAX_FILE_BYTES * 4) return { path: norm, exists: true, oldContent: '', error: 'Existing file is too large' };
    const buf = await fsp.readFile(abs);
    if (isProbablyBinary(buf)) return { path: norm, exists: true, oldContent: '', error: 'Existing file is binary' };
    oldContent = buf.toString('utf8');
  } catch (e) {
    if (e && e.code !== 'ENOENT') return { path: norm, exists: false, oldContent: '', error: e.message };
  }
  return { path: norm, exists, oldContent, error: null };
}

/**
 * Apply full-file edits. Every overwritten file is first copied to
 * data/backups/<project>/<timestamp>/<relative path>.
 */
export async function applyEdits(edits) {
  if (!projectRoot) throw new Error('No project is open');
  if (!Array.isArray(edits) || !edits.length) throw new Error('No edits to apply');
  const backupDir = projectBackupRoot();
  const applied = [];
  for (const ed of edits) {
    const { abs, rel } = resolveSafe(ed.path);
    if (typeof ed.content !== 'string') throw new Error(`Missing content for ${rel}`);
    if (Buffer.byteLength(ed.content, 'utf8') > MAX_FILE_BYTES * 4) throw new Error(`Content for ${rel} is too large`);
    let existed = false;
    try {
      const stat = await fsp.stat(abs);
      if (stat.isFile()) {
        existed = true;
        const backupTarget = path.join(backupDir, rel);
        await fsp.mkdir(path.dirname(backupTarget), { recursive: true });
        await fsp.copyFile(abs, backupTarget);
      }
    } catch (e) { if (e && e.code !== 'ENOENT') throw e; }
    await fsp.mkdir(path.dirname(abs), { recursive: true });
    await fsp.writeFile(abs, ed.content, 'utf8');
    applied.push({ path: rel, created: !existed });
  }
  cachedTree = null;
  return { applied, backupsDir: applied.some((a) => !a.created) ? backupDir : null };
}

function lineSnippet(line, col, len) {
  const MAX = 220;
  if (line.length <= MAX) return { text: line, col };
  let start = Math.max(0, col - 60);
  const end = Math.min(line.length, start + MAX);
  if (end === line.length) start = Math.max(0, end - MAX);
  const prefix = start > 0 ? '…' : '';
  const suffix = end < line.length ? '…' : '';
  return { text: prefix + line.slice(start, end) + suffix, col: (col - start) + prefix.length };
}

/**
 * Search text files in the open project.
 * @param {string} query
 * @param {{caseSensitive?: boolean, regex?: boolean, maxResults?: number}} [opts]
 * @returns {Promise<{query: string, results: {path: string, matches: {line: number, col: number, length: number, text: string}[]}[], total: number, truncated: boolean}>}
 */
export async function searchProject(query, { caseSensitive = false, regex = false, maxResults = 200 } = {}) {
  const q = String(query ?? '');
  if (!projectRoot || !q) return { query: q, results: [], total: 0, truncated: false };
  let re;
  try {
    const source = regex ? q : q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    re = new RegExp(source, caseSensitive ? 'g' : 'gi');
  } catch (e) {
    throw new Error(`Invalid regular expression: ${e.message}`);
  }
  const cap = Math.max(1, Math.min(2000, Number(maxResults) || 200));
  const paths = flattenFiles(getTree()).sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
  const results = [];
  let total = 0;
  let truncated = false;
  outer: for (const p of paths) {
    if (total >= cap) { truncated = true; break; }
    let text;
    try {
      const st = await fsp.stat(resolveSafe(p).abs);
      if (st.size > MAX_FILE_BYTES) continue;
      text = (await readFile(p)).content;
    } catch { continue; }
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    const matches = [];
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(line))) {
        if (m[0] === '') { re.lastIndex++; if (re.lastIndex > line.length) break; continue; }
        if (total >= cap) { truncated = true; break outer; }
        total++;
        const snip = lineSnippet(line, m.index, m[0].length);
        matches.push({ line: i + 1, col: snip.col, length: m[0].length, text: snip.text });
        if (m[0].length === 0) re.lastIndex++;
      }
    }
    if (matches.length) results.push({ path: p, matches });
  }
  return { query: q, results, total, truncated };
}
