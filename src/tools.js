/**
 * Desktop (Node) executor for the agent tool protocol.
 *
 * Runs the file tools against the open project and executes shell commands
 * for run_command (the caller is responsible for asking the user first).
 * Every path goes through project.resolveSafe / normalizeRelPath so the agent
 * can never escape the project folder.
 */
import { spawn } from 'node:child_process';
import * as project from './project.js';
import { normalizeRelPath } from './edits.js';
import { TOOL_RESULT_MAX_CHARS } from './toolProtocol.js';

const READ_MAX_CHARS = 12000;
const SEARCH_MAX_MATCHES = 60;

function clip(text, max = TOOL_RESULT_MAX_CHARS) {
  const s = String(text ?? '');
  if (s.length <= max) return s;
  return s.slice(0, max) + `\n... (truncated at ${max} characters)`;
}

/** list_dir {"path": "."} */
export async function toolListDir(args) {
  const rawPath = args?.path ?? '.';
  const rel = normalizeRelPath(rawPath);
  if (String(rawPath).trim() !== '.' && !rel) {
    return { ok: false, summary: 'error', output: `Invalid path: ${rawPath}` };
  }
  const target = rel || '.';
  const abs = target === '.' ? project.getRoot() : project.resolveSafe(target).abs;
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  let entries;
  try {
    entries = await fs.readdir(abs, { withFileTypes: true });
  } catch (e) {
    return { ok: false, summary: 'error', output: `Cannot list ${target}: ${e.message}` };
  }
  const lines = [];
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }))) {
    if (ent.name.startsWith('.') && ent.name !== '.env' && ent.name !== '.github') continue;
    const relName = target === '.' ? ent.name : `${target}/${ent.name}`;
    lines.push(`${ent.isDirectory() ? '[dir) ' : '[file] '}${relName}`);
    if (lines.length >= 300) { lines.push('... (too many entries)'); break; }
  }
  return {
    ok: true,
    summary: `${lines.length} entries in ${target}`,
    output: lines.join('\n') || '(empty directory)',
  };
}

/** read_file {"path": "src/app.js", "startLine": 1, "endLine": 120} */
export async function toolReadFile(args) {
  const rel = normalizeRelPath(args?.path);
  if (!rel) return { ok: false, summary: 'error', output: `Invalid or missing path: ${args?.path}` };
  let file;
  try {
    file = await project.readFile(rel);
  } catch (e) {
    return { ok: false, summary: 'error', output: `Cannot read ${rel}: ${e.message}` };
  }
  const lines = file.content.split('\n');
  const start = Math.max(1, Number(args?.startLine) || 1);
  const end = Math.min(lines.length, Number(args?.endLine) || lines.length);
  const slice = lines.slice(start - 1, end);
  const numbered = slice.map((l, i) => `${String(start + i).padStart(5, ' ')}| ${l}`).join('\n');
  const header = `${rel} · lines ${start}-${end} of ${lines.length}`;
  return {
    ok: true,
    summary: `read ${rel} (${end - start + 1} lines)`,
    output: clip(`${header}\n${numbered}`, READ_MAX_CHARS),
  };
}

/** search {"query": "text", "path": "src", "regex": false, "caseSensitive": false} */
export async function toolSearch(args) {
  const q = String(args?.query ?? '');
  if (!q.trim()) return { ok: false, summary: 'error', output: 'Missing search query' };
  const scope = normalizeRelPath(args?.path) || null;
  let out;
  try {
    out = await project.searchProject(q, {
      caseSensitive: !!args?.caseSensitive,
      regex: !!args?.regex,
      maxResults: 400,
    });
  } catch (e) {
    return { ok: false, summary: 'error', output: `Search failed: ${e.message}` };
  }
  const lines = [];
  let shown = 0;
  for (const f of out.results) {
    if (scope && !f.path.startsWith(scope.replace(/\/$/, '') + '/')) continue;
    for (const m of f.matches) {
      if (shown >= SEARCH_MAX_MATCHES) break;
      shown++;
      lines.push(`${f.path}:${m.line}: ${m.text.trim().slice(0, 160)}`);
    }
    if (shown >= SEARCH_MAX_MATCHES) break;
  }
  return {
    ok: true,
    summary: shown ? `${shown} match(es) for "${q.slice(0, 40)}"` : `no matches for "${q.slice(0, 40)}"`,
    output: lines.length ? clip(lines.join('\n')) : 'No matches found.',
  };
}

/** write_file {"path": "src/app.js", "content": "..."} — applied immediately, backup kept. */
export async function toolWriteFile(args) {
  const rel = normalizeRelPath(args?.path);
  if (!rel) return { ok: false, summary: 'error', output: `Invalid or missing path: ${args?.path}` };
  if (typeof args?.content !== 'string') {
    return { ok: false, summary: 'error', output: `Missing content for ${rel}` };
  }
  const info = await project.inspectTarget(rel);
  if (info.error) return { ok: false, summary: 'error', output: `Cannot write ${rel}: ${info.error}` };
  const oldLines = info.exists ? (info.oldContent || '').split('\n').length : 0;
  const newLines = args.content.split('\n').length;
  let out;
  try {
    out = await project.applyEdits([{ path: rel, content: args.content }]);
  } catch (e) {
    return { ok: false, summary: 'error', output: `Write failed for ${rel}: ${e.message}` };
  }
  const created = out.applied[0]?.created;
  return {
    ok: true,
    summary: `${created ? 'created' : 'updated'} ${rel} (${oldLines} → ${newLines} lines)${out.backupsDir ? ' · backup saved' : ''}`,
    output: `${created ? 'File created' : 'File overwritten'}: ${rel}\n${newLines} lines written. Previous version backed up.`,
  };
}

/**
 * run_command {"command": "..."} — executed only after the user approved it.
 * Runs in the project folder with a timeout; stdout+stderr are captured.
 */
export function runShellCommand(command, { signal, timeoutMs = 120000 } = {}) {
  return new Promise((resolve) => {
    const root = project.getRoot();
    if (!root) return resolve({ ok: false, summary: 'error', output: 'No project is open' });
    const cmd = String(command ?? '').trim();
    if (!cmd) return resolve({ ok: false, summary: 'error', output: 'Empty command' });
    const isWin = process.platform === 'win32';
    const child = isWin
      ? spawn('cmd.exe', ['/d', '/s', '/c', cmd], { cwd: root, windowsHide: true })
      : spawn('sh', ['-c', cmd], { cwd: root });
    let out = '';
    let killed = false;
    let settled = false;
    const finish = (result) => { if (!settled) { settled = true; resolve(result); } };
    const timer = setTimeout(() => { killed = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } }, timeoutMs);
    const onAbort = () => { killed = true; try { child.kill('SIGKILL'); } catch { /* ignore */ } };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.stdout?.on('data', (d) => { if (out.length < 200000) out += d.toString(); });
    child.stderr?.on('data', (d) => { if (out.length < 200000) out += d.toString(); });
    child.on('error', (e) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      finish({ ok: false, summary: 'error', output: `Cannot start command: ${e.message}` });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      const text = clip(out || (killed ? '(no output)' : '(no output)'), 8000);
      if (killed) {
        finish({ ok: false, summary: signal?.aborted ? 'stopped by user' : 'timed out', output: `${text}\nCommand ${signal?.aborted ? 'was stopped' : `timed out after ${Math.round(timeoutMs / 1000)}s`}.` });
      } else {
        finish({ ok: code === 0, summary: `exit code ${code}`, output: text || '(no output)' });
      }
    });
  });
}

/**
 * Heuristic for the "auto-approve safe commands" permission mode: read-only
 * inspection, tests and builds. Anything that installs packages, downloads,
 * deletes, moves outside the project or can alter the system still asks.
 */
const SAFE_COMMAND_RE = new RegExp([
  '^npm (?:test|ci|run\\s+[\\w:.-]+|start)$',
  '^node(?:\\.exe)?\\s+(?:--\\S+\\s+)*\\S+$',
  '^git (?:status|log|diff|branch|show|rev-parse|blame|ls-files|shortlog)(?:\\s|$)',
  '^tsc\\s+--noEmit(?:\\s|$)',
  '^(?:npx\\s+)?(?:jest|vitest|mocha|pytest|rspec)(?:\\s|$)',
  '^go\\s+(?:test|vet|build)(?:\\s|$)',
  '^cargo\\s+(?:test|check|build|fmt)(?:\\s|$)',
  '^(?:python[\\d.]*|py)\\s+-m\\s+(?:pytest|json\\.tool|http\\.server)(?:\\s|$)',
  '^(?:gradlew?|mvn)\\s+(?:test|check|build|verify)(?:\\s|$)',
  '^(?:echo|dir|ls|cat|type|pwd|where|which|tree|findstr|grep)(?:\\s|$)',
].join('|'), 'i');

export function isSafeCommand(command) {
  const cmd = String(command ?? '').trim().replace(/\s+/g, ' ');
  if (!cmd) return false;
  // Never auto-approve chains, redirects or anything with shell metacharacters
  // beyond pipes inside a single safe segment.
  if (/[;&|`$<>]/.test(cmd)) return false;
  if (/^(?:rm|del|rmdir|mkdir|move|ren|copy|xcopy|format|diskpart|reg|net|schtasks|curl|wget|invoke-webrequest|pip|npm\s+(?:install|i|add|uninstall|update|publish)|yarn|pnpm|chmod|chown|sudo|runas|cmd|powershell|pwsh|bash|sh)\b/i.test(cmd)) return false;
  return SAFE_COMMAND_RE.test(cmd);
}

/**
 * Execute a non-command tool call.
 * @returns {Promise<{ok: boolean, summary: string, output: string}>}
 */
export async function runProjectTool(call) {
  switch (call.tool) {
    case 'list_dir': return toolListDir(call.args);
    case 'read_file': return toolReadFile(call.args);
    case 'search': return toolSearch(call.args);
    case 'write_file': return toolWriteFile(call.args);
    case 'remember': {
      const text = String(call.args?.text ?? '').trim();
      if (!text) return { ok: false, summary: 'error', output: 'Nothing to remember: empty text' };
      const { appendMemory } = await import('./appSettings.js');
      const memory = appendMemory(text);
      return { ok: true, summary: 'saved to memory', output: `Remembered: ${text}\nMemory now holds ${memory.length} characters.` };
    }
    case 'run_command':
      return { ok: false, summary: 'error', output: 'run_command must be executed through the command runner (user approval required).' };
    default:
      return { ok: false, summary: 'error', output: `Unknown tool: ${call.tool}. Available: list_dir, read_file, search, write_file, run_command, remember.` };
  }
}