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

/** Max characters of the open-in-editor file sent separately (same as one file in the contents block). */
export const ACTIVE_FILE_MAX_CHARS = 80000;
/** Total characters of project file contents sent with one message. */
export const PROMPT_FILES_TOTAL_CHARS = 300000;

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
 * the file names.
 */
function buildContextLines({ userMessage, projectName, active, tree, files, includeContext = true }) {
  const parts = [String(userMessage || '').trim()];
  const ctx = [];
  if (includeContext && projectName) ctx.push(`Project: ${projectName}`);
  if (includeContext && tree && tree.length) {
    ctx.push(`Project files:\n${filesForPrompt(tree)}`);
  }
  if (active && active.path) {
    if (typeof active.content === 'string') {
      const lang = languageForPath(active.path);
      const MAX = ACTIVE_FILE_MAX_CHARS;
      const truncated = active.content.length > MAX;
      const body = truncated ? active.content.slice(0, MAX) + '\n... (truncated)' : active.content;
      ctx.push(`Open in editor: ${active.path}\n\`\`\`${lang}\n${body.replace(/\n$/, '')}\n\`\`\``);
    } else {
      ctx.push(`Open in editor: ${active.path}`);
    }
  }
  if (includeContext && Array.isArray(files) && files.length) {
    const blocks = files.map((f) => {
      const lang = languageForPath(f.path);
      const fence = codeFence(f.content);
      const raw = String(f.content ?? '');
      const body = raw.endsWith('\n') ? raw.slice(0, -1) : raw;
      const cut = f.truncated ? ' (truncated — file is too large to include in full)' : '';
      return `### ${f.path}${cut}\n${fence}${lang}\n${body}\n${fence}`;
    });
    ctx.push(
      `Project files (full contents of ${files.length} text files — this is the current code):\n\n` +
      blocks.join('\n\n')
    );
  }
  if (ctx.length) parts.push('', '---', '[DeepSeek IDE context]', ctx.join('\n\n'));
  return { parts, ctx };
}

const INSTRUCTION_LINES = [
  '',
  '[DeepSeek IDE instructions]',
  'You are pair-programming on my local project. I will automatically write the file blocks below into my project after reviewing them. After this message I will stop seeing this instruction block, but keep following it for the rest of our conversation.',
  '',
  'The [DeepSeek IDE context] block above contains the project file list and the actual contents of the project files (binary files and very large files may be skipped or truncated; the open-in-editor file may be truncated to 80000 characters). Use those contents as the real, current source code: base your answers and your edits on them instead of guessing from file names, and do not say you cannot see the files unless a file is not listed in the context at all.',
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

export function buildIdePrompt({ userMessage, projectName, active, tree, files, includeContext = true }) {
  const { parts } = buildContextLines({ userMessage, projectName, active, tree, files, includeContext });
  return [...parts, ...INSTRUCTION_LINES].join('\n');
}

/**
 * Split the prompt into chat messages for API providers: the system message
 * carries the edit protocol + project context (full file contents), and the
 * user message is just what the user typed. This keeps conversation history
 * small while every turn still sees the current code.
 */
export function buildIdeMessages({ userMessage, projectName, active, tree, files, includeContext = true }) {
  const { ctx } = buildContextLines({ userMessage: '', projectName, active, tree, files, includeContext });
  const systemParts = [INSTRUCTION_LINES.slice(1).join('\n')];
  if (ctx.length) systemParts.push('---', '[DeepSeek IDE context]', ctx.join('\n\n'));
  return [
    { role: 'system', content: systemParts.join('\n\n') },
    { role: 'user', content: String(userMessage || '').trim() },
  ];
}
