/**
 * The agent tool protocol shared by the desktop app and the Android app.
 *
 * In agent mode the model can call tools to explore and change the project,
 * OpenCode-style. It does so with fenced blocks whose info string is `tool`
 * and whose body is one JSON object (or an array of objects):
 *
 * ```tool
 * {"tool": "read_file", "path": "src/app.js"}
 * ```
 *
 * This file is pure (no Node or DOM dependencies) so both the desktop server
 * and the mobile bundle can import it.
 */

export const TOOL_NAMES = ['list_dir', 'read_file', 'search', 'write_file', 'run_command', 'remember'];

/** Tools that are safe to run without asking the user first (desktop). */
export const TOOL_NEEDS_CONFIRM = new Set(['run_command']);

/** Max characters of one tool result fed back to the model. */
export const TOOL_RESULT_MAX_CHARS = 6000;
/** Max characters of the whole tool-result message fed back in one step. */
export const TOOL_RESULTS_TOTAL_MAX_CHARS = 16000;
/** Max model turns in one agent run. */
export const AGENT_MAX_STEPS = 10;
/** Max tool calls executed per model turn. */
export const AGENT_MAX_TOOLS_PER_STEP = 6;

/**
 * Instructions appended to the prompt in agent mode. The edit-block protocol
 * stays available for the final answer, but the preferred way to change files
 * is the write_file tool (applied immediately, with a backup).
 */
export const AGENT_INSTRUCTION_LINES = [
  '',
  '[DeepSeek IDE agent mode]',
  'You are an AI coding agent working on my local project, like OpenCode. You can call tools to explore the project, change files and run commands. The IDE executes them and sends you the results, then you continue.',
  '',
  'To call a tool, output a fenced block whose info string is exactly `tool` and whose body is ONE JSON object (you may output several tool blocks in one message). Example:',
  '',
  '```tool',
  '{"tool": "read_file", "path": "src/app.js"}',
  '```',
  '',
  'Available tools:',
  '- list_dir {"path": "."} — list the files and folders of a project-relative directory ("." = project root).',
  '- read_file {"path": "src/app.js", "startLine": 1, "endLine": 120} — read a text file, optionally only a line range. Use this instead of guessing file contents.',
  '- search {"query": "text", "path": "optional/subfolder", "regex": false, "caseSensitive": false} — search file contents; returns path:line matches.',
  '- write_file {"path": "src/app.js", "content": "...COMPLETE new file content..."} — create or overwrite a file. The IDE writes it immediately and keeps a backup. The content must be the COMPLETE final file, never a diff or a snippet.',
  '- run_command {"command": "npm test"} — run a shell command in the project folder (builds, tests, installs). Depending on the user\'s permission setting it runs automatically or the user approves it first, so only use it when it truly helps.',
  '- remember {"text": "..."} — save a durable fact about the user or this project (preferences, decisions, gotchas, names). Your memory is shown to you at the start of every conversation, so store only things worth remembering long-term.',
  '',
  'Agent rules:',
  '1. Use tools to gather what you need BEFORE answering or writing code; never invent file contents.',
  '2. One tool block per call; keep arguments minimal and valid JSON (double quotes, escaped newlines inside strings).',
  '3. After each tool result you get, continue: call more tools if needed, or give the final answer.',
  '4. Your final message must contain NO tool blocks — answer in plain markdown. For changes you want the user to review as a diff instead of writing directly, put the relative path on its own line in bold backticks (e.g. **`src/app.js`**) followed by a fenced block whose info string is exactly `edit path=src/app.js` containing the COMPLETE final file content.',
  '5. Do not repeat the same tool call with identical arguments. Do not run destructive commands (deleting many files, force-push, etc.) without the user asking for it.',
  '6. Keep text outside tool blocks short and useful.',
  '7. Use remember only for durable facts (not one-off task details), one call per fact, and never store secrets like API keys or passwords.',
];

const FENCE_RE = /^[ \t]*```([^\n`]*)\n([\s\S]*?)\n?[ \t]*```[ \t]*$/gm;

function isToolInfo(info) {
  const first = String(info || '').trim().split(/\s+/)[0].toLowerCase();
  return first === 'tool' || first === 'tool_call' || first === 'toolcall';
}

function coerceCalls(value, out) {
  if (Array.isArray(value)) {
    for (const v of value) coerceCalls(v, out);
    return;
  }
  if (!value || typeof value !== 'object') return;
  const name = String(value.tool || value.name || value.function || '').trim();
  if (!name) return;
  const args = (value.args && typeof value.args === 'object' ? value.args
    : value.arguments && typeof value.arguments === 'object' ? value.arguments
      : value.params && typeof value.params === 'object' ? value.params
        : value.input && typeof value.input === 'object' ? value.input
          : value);
  out.push({ tool: name, args: args && typeof args === 'object' ? args : {} });
}

/**
 * Extract tool calls from a model reply. Tolerant: multiple fences, one object
 * or an array per fence, `tool_call` alias, unknown tools kept (the executor
 * reports them back as errors). Malformed JSON blocks are ignored.
 * @returns {{tool: string, args: object}[]}
 */
export function parseToolCalls(markdown) {
  const text = String(markdown ?? '');
  if (!text.trim()) return [];
  const out = [];
  FENCE_RE.lastIndex = 0;
  let m;
  while ((m = FENCE_RE.exec(text))) {
    if (!isToolInfo(m[1])) continue;
    const body = String(m[2]).trim();
    if (!body) continue;
    // Try the whole body as JSON first, then line by line.
    let parsedAny = false;
    try {
      const parsed = JSON.parse(body);
      coerceCalls(parsed, out);
      parsedAny = true;
    } catch { /* fall through to line-by-line */ }
    if (!parsedAny) {
      for (const line of body.split('\n')) {
        const t = line.trim();
        if (!t) continue;
        try {
          coerceCalls(JSON.parse(t.endsWith(',') ? t.slice(0, -1) : t), out);
        } catch { /* ignore bad line */ }
      }
    }
  }
  return out;
}

/** Short human-readable summary of a tool call's arguments (for the UI). */
export function summarizeToolArgs(tool, args) {
  const a = args && typeof args === 'object' ? args : {};
  switch (tool) {
    case 'list_dir': return String(a.path || '.');
    case 'read_file': {
      const range = a.startLine || a.endLine ? `:${a.startLine || 1}-${a.endLine || 'end'}` : '';
      return `${a.path || '?'}${range}`;
    }
    case 'search': return `"${String(a.query ?? '').slice(0, 60)}"${a.path ? ` in ${a.path}` : ''}`;
    case 'write_file': {
      const lines = String(a.content ?? '').split('\n').length;
      return `${a.path || '?'} · ${lines} line${lines === 1 ? '' : 's'}`;
    }
    case 'run_command': return String(a.command ?? '').slice(0, 200);
    case 'remember': return String(a.text ?? '').slice(0, 120);
    default: return JSON.stringify(a).slice(0, 120);
  }
}

/**
 * Format executed tool results as the message fed back to the model.
 * @param {{tool: string, args: object, result: {ok: boolean, summary?: string, output?: string}}[]} results
 */
export function formatToolResults(results) {
  const parts = [];
  let total = 0;
  for (const r of results || []) {
    const head = `[tool result ${r.tool}${r.args && r.args.path ? ` ${r.args.path}` : r.args && r.args.command ? ` ${String(r.args.command).slice(0, 80)}` : ''}]`;
    let body = String(r.result?.output ?? r.result?.summary ?? '');
    if (!r.result?.ok && !body) body = 'error';
    if (body.length > TOOL_RESULT_MAX_CHARS) {
      body = body.slice(0, TOOL_RESULT_MAX_CHARS) + `\n... (result truncated at ${TOOL_RESULT_MAX_CHARS} characters)`;
    }
    const chunk = `${head}\n${body}`;
    if (total + chunk.length > TOOL_RESULTS_TOTAL_MAX_CHARS) {
      parts.push('[more tool results omitted to fit the message limit]');
      break;
    }
    parts.push(chunk);
    total += chunk.length;
  }
  return parts.join('\n\n') || '[tool results empty]';
}