/**
 * The edit protocol between the IDE and DeepSeek Chat.
 *
 * DeepSeek Chat (chat.deepseek.com) only returns markdown text. We ask it to
 * wrap every file it wants to create/rewrite in a fenced block whose info
 * string is `edit path=<relative path>` and put the path on its own line
 * right above it (so we can still recover the path if the info string is
 * lost by the web UI's code-block renderer).
 */

const EXT_LANG = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'jsx',
  ts: 'typescript', tsx: 'tsx', html: 'html', htm: 'html', css: 'css', scss: 'css',
  less: 'css', json: 'json', md: 'markdown', mdx: 'markdown', py: 'python',
  rb: 'ruby', php: 'php', java: 'java', kt: 'kotlin', go: 'go', rs: 'rust',
  c: 'c', h: 'c', cpp: 'cpp', hpp: 'cpp', cs: 'csharp', sh: 'bash', bash: 'bash',
  ps1: 'powershell', yml: 'yaml', yaml: 'yaml', toml: 'toml', xml: 'xml',
  svg: 'xml', sql: 'sql', vue: 'vue', svelte: 'svelte',
};

export function languageForPath(p) {
  const ext = String(p || '').toLowerCase().split('.').pop();
  return EXT_LANG[ext] || '';
}

/** Normalise a project-relative path; returns null if it is unsafe/invalid. */
export function normalizeRelPath(p) {
  let s = String(p ?? '').trim();
  if (!s) return null;
  s = s.replace(/\\/g, '/');
  if (/^[A-Za-z]:/.test(s) || s.startsWith('/')) {
    // Allow a leading slash only if it is not a drive/absolute marker.
    if (/^[A-Za-z]:/.test(s) || s.startsWith('//')) return null;
    s = s.replace(/^\/+/, '');
  }
  const parts = [];
  for (const part of s.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') return null;
    parts.push(part);
  }
  if (!parts.length) return null;
  return parts.join('/');
}

function cleanPathToken(s) {
  return String(s || '')
    .trim()
    .replace(/^[`'"*_~]+|[`'"*_~]+$/g, '')
    .replace(/^[-*#>]+\s*/, '')
    .replace(/[:;,.]+$/g, '')
    .trim();
}

function isPathLike(s) {
  // Must be a single token (no spaces) — prose sentences are never paths.
  if (!s || /\s/.test(s)) return false;
  if (/^https?:/i.test(s)) return false;
  if (!/[\\/]/.test(s) && !/\.[A-Za-z0-9]{1,10}$/.test(s)) return false;
  if (!/^[\w@.\-+()[\]\\/]+$/.test(s)) return false;
  // Reject "e.g." / "etc." style noise.
  if (/^(e\.g|i\.e|etc|vs)\./i.test(s)) return false;
  // There must be a real name before the extension.
  if (!/[\w-]+\.[A-Za-z0-9]/.test(s) && !/[\\/]/.test(s)) return false;
  return true;
}

function pathFromInfo(info) {
  if (!info) return null;
  const s = info.trim();
  let m = s.match(/\bpath\s*=\s*("[^"]+"|'[^']+'|`[^`]+`|\S+)/i);
  if (m) return cleanPathToken(m[1]);
  m = s.match(/^(?:edit|edit_file|file|write|create|update|replace)\b\s*[:\-]?\s*(.*)$/i);
  if (m) {
    const rest = cleanPathToken(m[1]);
    return isPathLike(rest) ? rest : null;
  }
  if (isPathLike(s)) return s;
  return null;
}

function pathFromPrecedingLine(beforeText) {
  const lines = String(beforeText || '').replace(/\s+$/, '').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const raw = lines[i].trim();
    if (!raw) continue;
    // Strip markdown decoration: headings, bold, backticks, bullets, trailing colon.
    let line = raw
      .replace(/^#+\s*/, '')
      .replace(/^[-*+]\s+/, '')
      .replace(/\*\*|__/g, '')
      .replace(/`/g, '')
      .replace(/:$/, '')
      .trim();
    // Take the last token if the line is like "File: path/to/file.js" or "1. path"
    const numbered = line.match(/^\d+[.)]\s+(.*)$/);
    if (numbered) line = numbered[1].trim();
    const prefixed = line.match(/^(?:file|path|filename)\s*[:=-]\s*(.+)$/i);
    if (prefixed) line = prefixed[1].trim();
    if (isPathLike(cleanPathToken(line))) return cleanPathToken(line);
    // Only the immediately preceding non-empty line counts.
    return null;
  }
  return null;
}

function resolveEditPath(info, beforeText) {
  const fromInfo = pathFromInfo(info);
  if (fromInfo) return fromInfo;
  // Fallback: model put the path on its own line above a normal fence.
  return pathFromPrecedingLine(beforeText);
}

/**
 * Extract full-file edits from a DeepSeek markdown reply.
 * @returns {{path: string, content: string}[]}
 */
export function parseEdits(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const out = [];
  const indexByPath = new Map();
  const fenceRe = /^[ \t]*```([^\n`]*)\n([\s\S]*?)\n?[ \t]*```[ \t]*$/gm;
  let m;
  while ((m = fenceRe.exec(markdown))) {
    const info = m[1].trim();
    const body = m[2];
    const before = markdown.slice(0, m.index);
    const rawPath = resolveEditPath(info, before);
    if (!rawPath) continue;
    const rel = normalizeRelPath(rawPath);
    if (!rel) continue;
    let content = body;
    if (content !== '' && !content.endsWith('\n')) content += '\n';
    const edit = { path: rel, content };
    if (indexByPath.has(rel)) {
      out[indexByPath.get(rel)] = edit; // later block wins
    } else {
      indexByPath.set(rel, out.length);
      out.push(edit);
    }
  }
  return out;
}

/** Compact flat list of project files for the prompt. */
export function filesForPrompt(tree, limit = 120) {
  const files = [];
  (function walk(nodes) {
    for (const n of nodes || []) {
      if (n.type === 'file') files.push(n.path);
      else if (n.children) walk(n.children);
    }
  })(tree);
  files.sort();
  const shown = files.slice(0, limit);
  return shown.join('\n') + (files.length > shown.length ? `\n... (${files.length - shown.length} more files)` : '');
}

/**
 * Prompt budget.
 *
 * DeepSeek Chat rejects single messages longer than roughly 40,000 characters
 * with "Content is too long. Please shorten it and try again." (server finish
 * reason `input_exceeds_limit`). Keep the whole message comfortably below that
 * cap and spend the space on the code that matters most for the request.
 */
export const PROMPT_TOTAL_CHARS = 34000;
/** Max characters of the open-in-editor file sent separately. */
export const ACTIVE_FILE_MAX_CHARS = 14000;
/** Total characters of project file contents sent with one message (besides the open file). */
export const PROMPT_FILES_TOTAL_CHARS = 16000;
/** Max characters of any single non-active project file. */
export const PROMPT_FILE_MAX_CHARS = 10000;
/** Max characters of the user's own typed message inside the web prompt. */
export const PROMPT_USER_MAX_CHARS = 5000;
/** Max file names listed in the project tree section of the prompt. */
export const PROMPT_TREE_MAX_FILES = 80;

const PROMPT_STOP_WORDS = new Set([
  'the', 'and', 'for', 'this', 'that', 'these', 'those', 'with', 'from', 'into', 'about',
  'what', 'which', 'who', 'why', 'how', 'when', 'where', 'are', 'was', 'were', 'been',
  'can', 'could', 'would', 'should', 'please', 'pls', 'plz', 'help', 'make', 'change',
  'changes', 'add', 'fix', 'file', 'files', 'project', 'code', 'read', 'show', 'explain',
  'not', 'does', 'need', 'want', 'use', 'using', 'you', 'your', 'its', 'our', 'have',
  'has', 'had', 'man', 'bro', 'dude', 'hey', 'hello', 'hi', 'thanks', 'thank', 'ok',
  'okay', 'just', 'some', 'any', 'yes', 'here', 'there', 'work', 'works', 'working',
  'open', 'check', 'look', 'see', 'update',
]);

/** Lowercase search tokens from the user's request used to rank project files. */
export function queryTokens(query) {
  const text = String(query || '').toLowerCase().replace(/\\/g, '/');
  const tokens = new Set();
  for (const m of text.matchAll(/[a-z0-9_][a-z0-9_./-]*/g)) {
    const raw = m[0].replace(/^[./-]+|[./-]+$/g, '');
    if (raw.length >= 2 && !PROMPT_STOP_WORDS.has(raw)) tokens.add(raw);
    for (const part of raw.split(/[./-]+/)) {
      if (part.length >= 3 && !PROMPT_STOP_WORDS.has(part)) tokens.add(part);
    }
  }
  return tokens;
}

const PROMPT_ENTRY_FILES = new Set([
  'readme.md', 'readme.txt', 'package.json', 'requirements.txt', 'pyproject.toml',
  'cargo.toml', 'go.mod', 'pom.xml', 'build.gradle', 'app.py', 'main.py', 'index.js',
  'main.js', 'app.js', 'server.js', 'index.ts', 'main.ts', 'index.html',
]);

function scorePathForQuery(filePath, tokens, queryLower) {
  const lower = filePath.toLowerCase();
  const base = lower.split('/').pop() || lower;
  const segments = new Set(lower.split(/[\/._-]+/).filter(Boolean));
  let score = PROMPT_ENTRY_FILES.has(base) ? 5 : 0;
  if (queryLower && lower && queryLower.includes(lower)) score += 120;
  else if (queryLower && base.length >= 3 && queryLower.includes(base)) score += 80;
  for (const t of tokens) {
    if (t.includes('/')) {
      if (lower.includes(t)) score += 50;
    } else if (t === base) {
      score += 50;
    } else if (segments.has(t)) {
      score += 30;
    } else if (t.length >= 4 && base.includes(t)) {
      score += 14;
    } else if (t.length >= 4 && lower.includes(t)) {
      score += 7;
    }
  }
  return score;
}

/**
 * Order project paths so files mentioned in / relevant to the user's request
 * come first. Deterministic: ties fall back to natural path order.
 */
export function rankPathsForPrompt(paths, { query = '', activePath = null } = {}) {
  const skip = activePath ? new Set([String(activePath)]) : null;
  const unique = Array.from(new Set((Array.isArray(paths) ? paths : []).filter(Boolean)))
    .filter((p) => !skip || !skip.has(p));
  const queryLower = String(query || '').toLowerCase().replace(/\\/g, '/');
  const tokens = queryTokens(query);
  return unique
    .map((p) => ({ p, score: scorePathForQuery(p, tokens, queryLower) }))
    .sort((a, b) => (b.score - a.score)
      || a.p.localeCompare(b.p, undefined, { numeric: true, sensitivity: 'base' }))
    .map((x) => x.p);
}

function clipPromptText(text, maxChars) {
  const s = String(text ?? '');
  if (s.length <= maxChars) return { text: s, truncated: false };
  if (maxChars <= 0) return { text: '', truncated: s.length > 0 };
  let end = maxChars;
  const nl = s.lastIndexOf('\n', maxChars);
  if (nl > Math.floor(maxChars * 0.6)) end = nl;
  return { text: s.slice(0, end), truncated: true };
}

/** A backtick fence that cannot be closed early by backticks inside the content. */
function codeFence(content) {
  const runs = String(content || '').match(/`+/g) || [];
  const longest = runs.reduce((m, r) => Math.max(m, r.length), 0);
  return '`'.repeat(Math.max(3, longest + 1));
}

/**
 * Build the message that is actually typed into DeepSeek Chat: the user's
 * request plus project context plus the output-format instructions.
 *
 * `files` is an optional list of `{ path, content, truncated? }` with the full
 * text of project files so the cloud model can read the actual code, not just
 * the file names. Callers should rank/select files first; this function also
 * enforces the character budgets so the prompt never hits DeepSeek's limit.
 */
function buildContextLines({
  userMessage, projectName, active, tree, files, includeContext = true,
  omittedFiles = [], maxChars = PROMPT_TOTAL_CHARS,
}) {
  const userClip = clipPromptText(String(userMessage || '').trim(), PROMPT_USER_MAX_CHARS);
  const parts = [userClip.truncated ? `${userClip.text}\n... (message truncated to fit the input limit)` : userClip.text];
  const ctx = [];
  if (includeContext && projectName) ctx.push(`Project: ${projectName}`);
  if (includeContext && tree && tree.length) {
    ctx.push(`Project files:\n${filesForPrompt(tree, PROMPT_TREE_MAX_FILES)}`);
  }

  const activeCap = Math.max(0, Math.min(ACTIVE_FILE_MAX_CHARS, Math.floor(maxChars * 0.40)));
  if (active && active.path) {
    if (typeof active.content === 'string') {
      const lang = languageForPath(active.path);
      const clipped = clipPromptText(active.content, activeCap);
      const body = clipped.truncated
        ? clipped.text + '\n... (truncated — file is too large to include in full)'
        : clipped.text;
      ctx.push(`Open in editor: ${active.path}\n\`\`\`${lang}\n${body.replace(/\n$/, '')}\n\`\`\``);
    } else {
      ctx.push(`Open in editor: ${active.path}`);
    }
  }

  const omitted = new Set();
  for (const p of Array.isArray(omittedFiles) ? omittedFiles : []) {
    if (p) omitted.add(String(p));
  }
  if (includeContext && Array.isArray(files) && files.length) {
    const filesBudget = Math.max(0, Math.min(PROMPT_FILES_TOTAL_CHARS, Math.floor(maxChars * 0.45)));
    const fileCap = Math.min(PROMPT_FILE_MAX_CHARS, Math.max(1000, Math.floor(filesBudget * 0.65)));
    const blocks = [];
    let remaining = filesBudget;
    for (const f of files) {
      if (!f || !f.path) continue;
      const lang = languageForPath(f.path);
      const overhead = String(f.path).length + lang.length + 56;
      const cap = Math.min(fileCap, remaining - overhead);
      if (cap < 120) {
        omitted.add(String(f.path));
        continue;
      }
      const raw = String(f.content ?? '');
      const clipped = clipPromptText(raw, cap);
      const cut = !!f.truncated || clipped.truncated;
      const fence = codeFence(raw);
      const body = clipped.text.endsWith('\n') ? clipped.text.slice(0, -1) : clipped.text;
      const cutNote = cut ? ' (truncated — file is too large to include in full)' : '';
      const block = `### ${f.path}${cutNote}\n${fence}${lang}\n${body}\n${fence}`;
      if (blocks.length > 0 && block.length + 2 > remaining) {
        omitted.add(String(f.path));
        continue;
      }
      blocks.push(block);
      remaining = Math.max(0, remaining - block.length - 2);
    }
    if (blocks.length) {
      ctx.push(
        `Project files (full contents of ${blocks.length} text files — this is the current code):\n\n` +
        blocks.join('\n\n')
      );
    }
  }
  if (omitted.size) {
    const names = [...omitted];
    const shown = names.slice(0, 12).join(', ');
    const rest = names.length > 12 ? `, and ${names.length - 12} more` : '';
    ctx.push(
      `Files not included to keep this message within the input limit (${names.length}): ${shown}${rest}. ` +
      'Their names are still in the project file list above — if you need one, ask me to open it or mention its path.'
    );
  }
  if (ctx.length) parts.push('', '---', '[DeepSeek IDE context]', ctx.join('\n\n'));
  return { parts, ctx };
}

function instructionLinesFor(agent, { persona = '', memory = '' } = {}) {
  // Agent mode keeps the short header, then the agent instructions (which
  // include the edit-block format for reviewable changes).
  const base = agent ? [...INSTRUCTION_LINES.slice(0, 2), ...AGENT_INSTRUCTION_LINES] : INSTRUCTION_LINES;
  const extra = [];
  const p = String(persona || '').trim();
  const m = String(memory || '').trim();
  if (p) extra.push('', '[Your persona — follow this in every reply]', p);
  if (m) extra.push('', '[Agent memory — durable facts saved from earlier conversations]', m);
  return extra.length ? [...base, ...extra] : base;
}

function buildPromptString(args) {
  const maxChars = Number.isFinite(args.maxChars) && args.maxChars > 0 ? args.maxChars : PROMPT_TOTAL_CHARS;
  const lines = instructionLinesFor(args.agent, args);
  let budget = maxChars;
  for (let attempt = 0; attempt < 4; attempt++) {
    const { parts } = buildContextLines({ ...args, maxChars: budget });
    const prompt = [...parts, ...lines].join('\n');
    if (prompt.length <= maxChars) return prompt;
    budget = Math.max(4000, Math.floor(budget * 0.75));
  }
  const { parts } = buildContextLines({ ...args, maxChars: 4000 });
  const prompt = [...parts, ...lines].join('\n');
  return prompt.length <= maxChars ? prompt : prompt.slice(0, maxChars);
}

import { AGENT_INSTRUCTION_LINES } from './toolProtocol.js';

const INSTRUCTION_LINES = [
  '',
  '[DeepSeek IDE instructions]',
  'You are pair-programming on my local project. I will automatically write the file blocks below into my project after reviewing them. After this message I will stop seeing this instruction block, but keep following it for the rest of our conversation.',
  '',
  'The [DeepSeek IDE context] block above contains the project file list and the actual contents of the project files. Binary files and very large files may be skipped or truncated, and less relevant files may be omitted to keep the message within the input limit (the note under the contents lists omitted files). Use the included contents as the real, current source code: base your answers and your edits on them instead of guessing from file names. If a file you need is listed but not included in full, say which file you need instead of inventing its contents.',
  '',
  'When you create or change files:',
  '1. Write the relative file path on its own line in bold backticks, e.g. **`src/hello.js`**.',
  '2. Directly below it, output a fenced code block whose info string is exactly `edit path=<that same relative path>`.',
  '3. The block must contain the COMPLETE final content of the file, not a diff or a snippet. Never truncate with "...".',
  '4. Only emit edit blocks for files you really want to create or overwrite. If you are only answering a question, do not emit any edit block.',
  '',
  'Example:',
  '**`src/hello.js`**',
  '```edit path=src/hello.js',
  'console.log("hello");',
  '```',
  '',
  'Outside the blocks, explain briefly what you changed.',
];

export function buildIdePrompt({
  userMessage, projectName, active, tree, files, includeContext = true,
  omittedFiles = [], maxChars = PROMPT_TOTAL_CHARS, agent = false,
  persona = '', memory = '',
}) {
  return buildPromptString({
    userMessage, projectName, active, tree, files, includeContext, omittedFiles, maxChars,
    agent, persona, memory,
  });
}

/**
 * Split the prompt into chat messages for API providers: the system message
 * carries the edit protocol + project context (full file contents), and the
 * user message is just what the user typed. This keeps conversation history
 * small while every turn still sees the current code.
 */
export function buildIdeMessages({
  userMessage, projectName, active, tree, files, includeContext = true,
  omittedFiles = [], maxChars = PROMPT_TOTAL_CHARS, agent = false,
  persona = '', memory = '',
}) {
  let system = '';
  let budget = maxChars;
  const lines = instructionLinesFor(agent, { persona, memory });
  for (let attempt = 0; attempt < 4; attempt++) {
    const { ctx } = buildContextLines({
      userMessage: '', projectName, active, tree, files, includeContext, omittedFiles, maxChars: budget,
    });
    const systemParts = [lines.slice(1).join('\n')];
    if (ctx.length) systemParts.push('---', '[DeepSeek IDE context]', ctx.join('\n\n'));
    system = systemParts.join('\n\n');
    if (system.length <= maxChars) break;
    budget = Math.max(4000, Math.floor(budget * 0.75));
  }
  return [
    { role: 'system', content: system },
    { role: 'user', content: String(userMessage || '').trim().slice(0, PROMPT_USER_MAX_CHARS) },
  ];
}
