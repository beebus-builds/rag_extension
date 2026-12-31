import express from 'express';
import path from 'node:path';
import { APP_DIR, CHAT_URL } from './config.js';
import * as project from './project.js';
import * as ds from './deepseek.js';
import * as providers from './providers.js';
import * as llm from './llm.js';
import {
  buildIdePrompt, buildIdeMessages, parseEdits, normalizeRelPath,
  PROMPT_FILE_MAX_CHARS, PROMPT_FILES_TOTAL_CHARS,
} from './edits.js';
import {
  parseToolCalls, formatToolResults, AGENT_MAX_STEPS, AGENT_MAX_TOOLS_PER_STEP,
} from './toolProtocol.js';
import { runProjectTool, runShellCommand, isSafeCommand } from './tools.js';
import * as appSettings from './appSettings.js';
import { mockReplyFor } from './mock.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** API-mode conversation memory: recent plain-text turns only (context is rebuilt per request). */
const HISTORY_MAX_MESSAGES = 24;
const HISTORY_MAX_CHARS = 30000;

/**
 * Builds the IDE's Express app (REST API + chat SSE relay + UI static files).
 * Used both by the plain Node server (server.js) and by the Electron desktop app.
 */
export function createApp() {
  const app = express();
  app.get('/favicon.ico', (req, res) => res.status(204).end());
  app.use(express.json({ limit: '40mb' }));
  app.use(express.static(path.join(APP_DIR, 'public')));
  app.use('/mock', express.static(path.join(APP_DIR, 'mock')));

  const ah = (fn) => (req, res) => Promise.resolve(fn(req, res)).catch((err) => {
    if (!res.headersSent) res.status(400).json({ error: err?.message || String(err), code: err?.code });
    else try { res.end(); } catch { /* ignore */ }
  });

  let apiHistory = [];
  let activeChatAbort = null;

  async function finishEdits(send, reply, source, extra) {
    const parsed = parseEdits(reply);
    const edits = [];
    const rejected = [];
    for (const ed of parsed) {
      const info = await project.inspectTarget(ed.path);
      if (info.error) rejected.push({ path: ed.path, reason: info.error });
      else edits.push({ path: info.path, content: ed.content, oldContent: info.oldContent, exists: info.exists });
    }
    send({ type: 'done', reply, source, edits, rejected, ...extra });
  }

  /* ----------------------------- agent (tool) mode ----------------------------- */

  let agentToolSeq = 0;
  /** run_command approvals waiting for the user: id -> { resolve, timer }. */
  const pendingApprovals = new Map();

  function resolveApproval(id, approved) {
    const entry = pendingApprovals.get(id);
    if (!entry) return false;
    pendingApprovals.delete(id);
    clearTimeout(entry.timer);
    entry.resolve(!!approved);
    return true;
  }

  function requestCommandApproval(id, command, send, ac) {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolveApproval(id, false), 5 * 60 * 1000);
      pendingApprovals.set(id, { resolve, timer });
      send({ type: 'tool_confirm', id, tool: 'run_command', command });
      ac.signal.addEventListener('abort', () => resolveApproval(id, false), { once: true });
    });
  }

  async function executeAgentTools(calls, { send, ac }) {
    const results = [];
    for (const call of calls.slice(0, AGENT_MAX_TOOLS_PER_STEP)) {
      if (ac.signal.aborted) break;
      const id = `tc${++agentToolSeq}`;
      send({ type: 'tool', id, tool: call.tool, args: call.args, status: 'running' });
      let result;
      if (call.tool === 'run_command') {
        const mode = appSettings.getSettings().permissionMode;
        const command = String(call.args?.command ?? '');
        let approved;
        if (mode === 'auto') {
          approved = true;
        } else if (mode === 'safe' && isSafeCommand(command)) {
          approved = true;
        } else {
          approved = await requestCommandApproval(id, command, send, ac);
        }
        if (!approved) {
          result = { ok: false, summary: 'denied', output: 'The user did not approve this command. Do not run it again unless the user asks.' };
        } else {
          result = await runShellCommand(command, { signal: ac.signal });
        }
      } else {
        try {
          result = await runProjectTool(call);
        } catch (e) {
          result = { ok: false, summary: 'error', output: e?.message || String(e) };
        }
      }
      send({
        type: 'tool', id, tool: call.tool, args: call.args,
        status: result.ok ? 'done' : 'error',
        summary: result.summary || '',
        output: String(result.output || '').slice(0, 4000),
      });
      results.push({ tool: call.tool, args: call.args, result });
      if (call.tool === 'write_file' && result.ok) {
        const rel = normalizeRelPath(call.args?.path);
        if (rel) send({ type: 'file_changed', path: rel });
      }
    }
    return results;
  }

  /**
   * Stream one completion from an API provider, forwarding deltas/reasoning to
   * the client. Returns the full text and reasoning.
   */
  async function streamApiCompletion(sel, msgs, { send, ac }) {
    let full = '';
    let reasoning = '';
    let lastDelta = 0;
    let lastReasoning = 0;
    let lastSentText = '';
    let pendingFlush = null;
    const flushText = () => {
      pendingFlush = null;
      lastDelta = Date.now();
      if (full === lastSentText) return;
      lastSentText = full;
      send({ type: 'delta', text: full.slice(-20000) });
    };
    try {
      const result = await llm.streamChat(sel, msgs, {
        signal: ac.signal,
        onDelta: (chunk) => {
          full += chunk;
          if (Date.now() - lastDelta > 70) {
            if (pendingFlush) { clearTimeout(pendingFlush); pendingFlush = null; }
            flushText();
          } else if (!pendingFlush) {
            pendingFlush = setTimeout(flushText, 70);
          }
        },
        onReasoning: (chunk) => {
          reasoning += chunk;
          const now = Date.now();
          if (now - lastReasoning > 150) {
            lastReasoning = now;
            send({ type: 'reasoning', text: reasoning.slice(-20000) });
          }
        },
      });
      if (pendingFlush) { clearTimeout(pendingFlush); pendingFlush = null; }
      // Make sure the client receives the final text even when a fast stream
      // finished inside the 70ms throttle window (no timer fired yet).
      if (full && full !== lastSentText) {
        lastSentText = full;
        send({ type: 'delta', text: full.slice(-20000) });
      }
      return { text: result.text || full, reasoning: result.reasoning || reasoning };
    } catch (e) {
      if (pendingFlush) clearTimeout(pendingFlush);
      throw e;
    }
  }

  /**
   * The OpenCode-style agent loop: send the request with agent instructions,
   * execute any tool calls the model makes (asking the user before shell
   * commands), feed the results back, and repeat until the model answers
   * without tools or the step cap is reached.
   */
  async function runAgent({ send, sel, text, root, active, fileContents, ac, extraction }) {
    const projectName = path.basename(root);
    const tree = project.getTree();
    const as = appSettings.getSettings();
    if (sel.mode === 'web') {
      let prompt = buildIdePrompt({
        userMessage: text, projectName, active, tree,
        files: fileContents.files, omittedFiles: fileContents.omitted || [], agent: true,
        persona: as.persona, memory: as.memory,
      });
      let lastDelta = 0;
      for (let step = 1; step <= AGENT_MAX_STEPS; step++) {
        if (ac.signal.aborted) throw appAbortError();
        send({
          type: 'status',
          text: step === 1 ? 'Agent: sending the project context to DeepSeek…' : `Agent: step ${step} of ${AGENT_MAX_STEPS}…`,
        });
        const result = await ds.sendMessage({
          prompt,
          extraction: extraction || 'auto',
          onProgress: ({ text: preview }) => {
            const now = Date.now();
            if (now - lastDelta > 350) {
              lastDelta = now;
              send({ type: 'delta', text: preview.slice(-20000) });
            }
          },
        });
        lastDelta = 0;
        const reply = result.reply || '';
        const calls = parseToolCalls(reply);
        if (!calls.length) {
          await finishEdits(send, reply, result.source, { agent: true, steps: step });
          return;
        }
        const results = await executeAgentTools(calls, { send, ac });
        prompt = formatToolResults(results);
      }
      send({ type: 'note', text: `Agent stopped after ${AGENT_MAX_STEPS} steps without a final answer. Send a follow-up message to continue.` });
    } else {
      const [sysMsg] = buildIdeMessages({
        userMessage: text, projectName, active, tree,
        files: fileContents.files, omittedFiles: fileContents.omitted || [], agent: true,
        persona: as.persona, memory: as.memory,
      });
      const msgs = [sysMsg, { role: 'user', content: text }];
      const modelLabel = sel.model ? ` · ${sel.model}` : '';
      for (let step = 1; step <= AGENT_MAX_STEPS; step++) {
        if (ac.signal.aborted) throw appAbortError();
        send({
          type: 'status',
          text: step === 1 ? `Agent: asking ${sel.name}${modelLabel}…` : `Agent: step ${step} of ${AGENT_MAX_STEPS}…`,
        });
        const { text: reply, reasoning } = await streamApiCompletion(sel, msgs, { send, ac });
        const calls = parseToolCalls(reply);
        if (!calls.length) {
          apiHistory.push(
            { role: 'user', content: text.slice(0, HISTORY_MAX_CHARS) },
            { role: 'assistant', content: reply.slice(0, HISTORY_MAX_CHARS) },
          );
          if (apiHistory.length > HISTORY_MAX_MESSAGES) apiHistory = apiHistory.slice(-HISTORY_MAX_MESSAGES);
          await finishEdits(send, reply, 'api', {
            provider: sel.providerId, model: sel.model, agent: true, steps: step,
            ...(reasoning ? { reasoning: reasoning.slice(-20000) } : {}),
          });
          return;
        }
        msgs.push({ role: 'assistant', content: reply });
        const results = await executeAgentTools(calls, { send, ac });
        msgs.push({ role: 'user', content: formatToolResults(results) });
      }
      send({ type: 'note', text: `Agent stopped after ${AGENT_MAX_STEPS} steps without a final answer. Send a follow-up message to continue.` });
    }
  }

  function appAbortError() {
    const e = new Error('Response stopped.');
    e.code = 'ABORTED';
    return e;
  }

  app.get('/api/state', ah(async (req, res) => {
    let browser;
    try { browser = await ds.getStatus(); } catch (e) { browser = { connected: false, loggedIn: false, error: e.message }; }
    res.json({
      projectRoot: project.getRoot(),
      browser,
      chatBusy: ds.isBusy() || llm.isBusy(),
      chatUrl: CHAT_URL,
      mockPage: CHAT_URL.includes('/mock/'),
      desktop: process.env.DEEPSEEK_IDE_DESKTOP === '1',
      ai: providers.publicState(),
      appSettings: appSettings.getSettings(),
    });
  }));

  /* ----------------------------- agent app settings ----------------------------- */

  app.get('/api/app-settings', ah(async (req, res) => {
    res.json(appSettings.getSettings());
  }));

  app.put('/api/app-settings', ah(async (req, res) => {
    res.json(appSettings.updateSettings(req.body || {}));
  }));

  app.post('/api/project', ah(async (req, res) => {
    const prev = project.getRoot();
    const root = project.setRoot(req.body?.path);
    if (root !== prev) apiHistory = [];
    const tree = project.getTree(true);
    res.json({ projectRoot: root, tree });
  }));

  app.get('/api/tree', ah(async (req, res) => {
    res.json({ projectRoot: project.getRoot(), tree: project.getTree(true) });
  }));

  app.get('/api/file', ah(async (req, res) => {
    const rel = normalizeRelPath(req.query.path);
    if (!rel) throw new Error('Invalid file path');
    const file = await project.readFile(rel);
    res.json(file);
  }));

  app.put('/api/file', ah(async (req, res) => {
    const rel = normalizeRelPath(req.body?.path);
    if (!rel) throw new Error('Invalid file path');
    if (typeof req.body?.content !== 'string') throw new Error('Missing content');
    const out = await project.writeRaw(rel, req.body.content);
    res.json({ ok: true, ...out });
  }));

  /* ----------------------------- project search ----------------------------- */

  app.get('/api/search', ah(async (req, res) => {
    const q = String(req.query.q ?? '');
    if (!q.trim()) return res.json({ query: q, results: [], total: 0, truncated: false });
    const caseSensitive = req.query.case === '1' || req.query.case === 'true';
    const regex = req.query.regex === '1' || req.query.regex === 'true';
    const max = Math.min(2000, Math.max(1, Number(req.query.max) || 200));
    const out = await project.searchProject(q, { caseSensitive, regex, maxResults: max });
    res.json(out);
  }));

  /* ----------------------------- AI providers ----------------------------- */

  app.get('/api/providers', ah(async (req, res) => {
    res.json(providers.publicState());
  }));

  app.post('/api/settings', ah(async (req, res) => {
    const body = req.body || {};
    const action = body.action || (body.provider && body.model !== undefined ? 'select' : null);
    if (action === 'select') {
      return res.json(providers.setActive({ provider: body.provider || body.providerId, model: body.model }));
    }
    if (action === 'set-key') {
      return res.json(providers.setApiKey(body.provider || body.providerId, body.key));
    }
    if (action === 'clear-key') {
      return res.json(providers.clearApiKey(body.provider || body.providerId));
    }
    if (action === 'set-custom') {
      return res.json(providers.setCustom({ baseUrl: body.baseUrl, model: body.model }));
    }
    throw new Error('Unknown settings action');
  }));

  app.get('/api/providers/models', ah(async (req, res) => {
    const id = req.query.provider ? String(req.query.provider) : undefined;
    if (id && !providers.PROVIDER_MAP.has(id)) throw new Error(`Unknown provider: ${id}`);
    const sel = providers.credentialsFor({ provider: id });
    if (sel.mode === 'web') return res.json({ provider: sel.providerId, models: [] });
    const models = await llm.fetchModels(sel);
    res.json({ provider: sel.providerId, models });
  }));

  app.post('/api/test-connection', ah(async (req, res) => {
    const body = req.body || {};
    const id = body.provider || body.providerId;
    if (id && !providers.PROVIDER_MAP.has(id)) throw new Error(`Unknown provider: ${id}`);
    const sel = providers.credentialsFor({
      provider: id,
      model: typeof body.model === 'string' && body.model.trim() ? body.model : undefined,
      apiKey: typeof body.apiKey === 'string' && body.apiKey.trim() ? body.apiKey : undefined,
      baseUrl: typeof body.baseUrl === 'string' && body.baseUrl.trim() ? body.baseUrl : undefined,
    });
    const out = await llm.testConnection(sel);
    res.json({ provider: sel.providerId, ...out });
  }));

  app.post('/api/chat/reset', ah(async (req, res) => {
    apiHistory = [];
    res.json({ ok: true });
  }));

  app.post('/api/chat/stop', ah(async (req, res) => {
    const aborted = !!activeChatAbort;
    try { activeChatAbort?.abort(); } catch { /* ignore */ }
    res.json({ ok: true, aborted });
  }));

  /** Answer to a pending run_command approval from the UI. */
  app.post('/api/tool-response', (req, res) => {
    const { id, approved } = req.body || {};
    const ok = resolveApproval(String(id || ''), !!approved);
    res.json({ ok });
  });

  /* ----------------------------- Chrome automation ----------------------------- */

  app.post('/api/browser/open', ah(async (req, res) => {
    const st = await ds.openBrowser();
    res.json(st);
  }));

  app.get('/api/browser/status', ah(async (req, res) => {
    res.json(await ds.getStatus());
  }));

  app.post('/api/browser/new-chat', ah(async (req, res) => {
    const st = await ds.newChat();
    res.json(st);
  }));

  app.post('/api/browser/close', ah(async (req, res) => {
    await ds.closeBrowser();
    res.json({ ok: true });
  }));

  app.post('/api/apply', ah(async (req, res) => {
    const raw = Array.isArray(req.body?.edits) ? req.body.edits : [];
    const edits = raw.map((e) => ({ path: normalizeRelPath(e.path), content: e.content }));
    for (const e of edits) {
      if (!e.path) throw new Error('Invalid path in edits');
      if (typeof e.content !== 'string') throw new Error(`Missing content for ${e.path}`);
    }
    const out = await project.applyEdits(edits);
    res.json(out);
  }));

  /* ---------------------------------- chat ---------------------------------- */

  app.post('/api/chat', async (req, res) => {
    const { message, activeFile, includeActiveFile = true, extraction, agent = false } = req.body || {};
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) return res.status(400).json({ error: 'Message is required' });
    const root = project.getRoot();
    if (!root) return res.status(400).json({ error: 'Open a project folder first' });

    let sel;
    try {
      sel = providers.credentialsFor();
      if (sel.mode !== 'web') llm.validateSelection(sel);
    } catch (err) {
      return res.status(400).json({ error: err?.message || String(err), code: err?.code || 'NOT_READY' });
    }
    if (sel.mode === 'web') {
      if (ds.isBusy()) return res.status(409).json({ error: 'DeepSeek is still replying to the previous message' });
    } else if (llm.isBusy()) {
      return res.status(409).json({ error: 'A model request is already in progress' });
    }

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const send = (event) => {
      if (res.writableEnded || res.destroyed) return;
      try { res.write(`data: ${JSON.stringify(event)}\n\n`); } catch { /* client went away */ }
    };

    let finished = false;
    const ac = new AbortController();
    activeChatAbort = ac;
    res.on('close', () => { if (!finished) ac.abort(); });

    try {
      const as = appSettings.getSettings();
      let active = null;
      const rel = activeFile ? normalizeRelPath(activeFile) : null;
      if (rel) {
        let content = null;
        if (includeActiveFile) {
          try { content = (await project.readFile(rel)).content; } catch { content = null; }
        }
        active = { path: rel, content };
      }
      // Give the model the actual file contents, not just the file names.
      // Files are ranked by relevance to the request and kept within a budget
      // that stays safely under DeepSeek Web's ~40,000-character message cap.
      // The open file is included separately (up to ACTIVE_FILE_MAX_CHARS), so it
      // is left out of the project-files block to avoid sending it twice.
      const activeIncluded = !!(active && typeof active.content === 'string');
      const fileContents = await project.collectPromptFiles({
        exclude: activeIncluded ? [active.path] : [],
        perFileChars: PROMPT_FILE_MAX_CHARS,
        totalChars: PROMPT_FILES_TOTAL_CHARS,
        query: text,
        activePath: activeIncluded ? active.path : null,
      });
      const kb = Math.max(1, Math.round(fileContents.totalChars / 1024));
      const includedCount = fileContents.files.length;
      const omittedCount = fileContents.omitted?.length || 0;
      const truncatedCount = fileContents.truncated?.length || 0;
      const contextBits = [];
      if (includedCount) contextBits.push(`${includedCount} project file${includedCount === 1 ? '' : 's'} (${kb} KB of code)`);
      if (truncatedCount) contextBits.push(`${truncatedCount} truncated`);
      if (omittedCount) contextBits.push(`${omittedCount} omitted to fit the input limit`);
      const contextLabel = contextBits.join(', ');

      if (agent) {
        await runAgent({ send, sel, text, root, active, fileContents, ac, extraction });
      } else if (sel.mode === 'web') {
        const prompt = buildIdePrompt({
          userMessage: text,
          projectName: path.basename(root),
          active,
          tree: project.getTree(),
          files: fileContents.files,
          omittedFiles: fileContents.omitted || [],
          persona: as.persona,
          memory: as.memory,
        });
        send({
          type: 'status',
          text: contextLabel ? `Sending ${contextLabel} to DeepSeek…` : 'Sending to DeepSeek…',
        });
        let lastDelta = 0;
        const result = await ds.sendMessage({
          prompt,
          extraction: extraction || 'auto',
          onProgress: ({ text: preview }) => {
            const now = Date.now();
            if (now - lastDelta > 350) {
              lastDelta = now;
              send({ type: 'delta', text: preview.slice(-20000) });
            }
          },
        });
        await finishEdits(send, result.reply, result.source, {});
      } else {
        const [sysMsg, userMsg] = buildIdeMessages({
          userMessage: text,
          projectName: path.basename(root),
          active,
          tree: project.getTree(),
          files: fileContents.files,
          omittedFiles: fileContents.omitted || [],
          persona: as.persona,
          memory: as.memory,
        });
        const msgs = [sysMsg, ...apiHistory, userMsg];
        const modelLabel = sel.model ? ` · ${sel.model}` : '';
        send({
          type: 'status',
          text: contextLabel
            ? `Asking ${sel.name}${modelLabel} with ${contextLabel}…`
            : `Asking ${sel.name}${modelLabel}…`,
        });
        const { text: reply, reasoning: think } = await streamApiCompletion(sel, msgs, { send, ac });
        apiHistory.push(
          { role: 'user', content: text.slice(0, HISTORY_MAX_CHARS) },
          { role: 'assistant', content: reply.slice(0, HISTORY_MAX_CHARS) },
        );
        if (apiHistory.length > HISTORY_MAX_MESSAGES) apiHistory = apiHistory.slice(-HISTORY_MAX_MESSAGES);
        await finishEdits(send, reply, 'api', {
          provider: sel.providerId,
          model: sel.model,
          ...(think ? { reasoning: think.slice(-20000) } : {}),
        });
      }
    } catch (err) {
      const aborted = ac.signal.aborted || err?.code === 'ABORTED' || err?.name === 'AbortError';
      if (aborted) send({ type: 'error', code: 'ABORTED', message: 'Response stopped.' });
      else send({ type: 'error', code: err?.code || 'ERROR', message: err?.message || String(err) });
    } finally {
      finished = true;
      // Deny any run_command approvals still waiting so the agent loop unwinds.
      for (const id of [...pendingApprovals.keys()]) resolveApproval(id, false);
      if (activeChatAbort === ac) activeChatAbort = null;
      if (!res.writableEnded) res.end();
    }
  });

  /* ------------------------------------------------------------------ */
  /* Mock DeepSeek web app — only used by the Playwright mock page/tests */
  /* ------------------------------------------------------------------ */

  app.post('/api/v0/chat/completion', async (req, res) => {
    const prompt = String(req.body?.prompt || '');
    const { reply, think } = mockReplyFor(prompt);
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    res.flushHeaders?.();
    const frame = (obj, event) => {
      if (res.writableEnded) return;
      if (event) res.write(`event: ${event}\n`);
      res.write(`data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`);
    };
    try {
      frame({ request_message_id: 1, response_message_id: 2, model_type: 'default' }, 'ready');
      if (/MOCK-TOO-LONG/.test(prompt)) {
        // Test hook: mirror DeepSeek Web's rejection of overly long inputs.
        await sleep(30);
        frame({
          content: 'Content is too long. Please shorten it and try again.',
          type: 'error',
          clear_response: true,
          finish_reason: 'input_exceeds_limit',
        }, 'hint');
        frame({ click_behavior: 'none' }, 'close');
      } else {
        await sleep(60);
        frame({ v: { response: { message_id: 2, role: 'ASSISTANT', fragments: [{ type: 'THINK', content: think.slice(0, 20) }] } } });
        await sleep(40);
        frame({ p: 'response/fragments/0/content', o: 'APPEND', v: think.slice(20) });
        await sleep(80);
        frame({ p: 'response/fragments', o: 'APPEND', v: [{ type: 'RESPONSE', content: '' }] });
        const chunks = [];
        for (let i = 0; i < reply.length; i += 26) chunks.push(reply.slice(i, i + 26));
        let toggle = 0;
        for (const chunk of chunks) {
          if (toggle++ % 2 === 0) frame({ p: 'response/fragments/-1/content', o: 'APPEND', v: chunk });
          else frame({ v: chunk }); // bare continuation: sticky path
          await sleep(45);
          if (res.writableEnded) break;
        }
        if (!res.writableEnded) {
          frame({ p: 'response/status', o: 'SET', v: 'FINISHED' });
          frame({ updated_at: Date.now() }, 'update_session');
          frame({ click_behavior: 'none' }, 'close');
        }
      }
    } catch { /* client went away */ }
    if (!res.writableEnded) res.end();
  });

  return app;
}

/**
 * Initialise project state and start listening. port 0 picks a free port.
 * @returns {Promise<{app: import('express').Express, server: import('node:http').Server, port: number, url: string}>}
 */
export function startServer({ port = 0, host = '127.0.0.1' } = {}) {
  project.initProjectFromState();
  const app = createApp();
  return new Promise((resolve, reject) => {
    const server = app.listen(port, host);
    server.once('error', reject);
    server.once('listening', () => {
      const addr = server.address();
      resolve({ app, server, port: addr.port, url: `http://${host}:${addr.port}` });
    });
  });
}
