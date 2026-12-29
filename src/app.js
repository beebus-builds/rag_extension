import express from 'express';
import path from 'node:path';
import { APP_DIR, CHAT_URL } from './config.js';
import * as project from './project.js';
import * as ds from './deepseek.js';
import {
  buildIdePrompt, parseEdits, normalizeRelPath,
  ACTIVE_FILE_MAX_CHARS, PROMPT_FILES_TOTAL_CHARS,
} from './edits.js';
import { mockReplyFor } from './mock.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
    if (!res.headersSent) res.status(400).json({ error: err?.message || String(err) });
    else try { res.end(); } catch { /* ignore */ }
  });

  app.get('/api/state', ah(async (req, res) => {
    let browser;
    try { browser = await ds.getStatus(); } catch (e) { browser = { connected: false, loggedIn: false, error: e.message }; }
    res.json({
      projectRoot: project.getRoot(),
      browser,
      chatBusy: ds.isBusy(),
      chatUrl: CHAT_URL,
      mockPage: CHAT_URL.includes('/mock/'),
      desktop: process.env.DEEPSEEK_IDE_DESKTOP === '1',
    });
  }));

  app.post('/api/project', ah(async (req, res) => {
    const root = project.setRoot(req.body?.path);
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

  app.post('/api/chat', async (req, res) => {
    const { message, activeFile, includeActiveFile = true, extraction } = req.body || {};
    const text = typeof message === 'string' ? message.trim() : '';
    if (!text) return res.status(400).json({ error: 'Message is required' });
    const root = project.getRoot();
    if (!root) return res.status(400).json({ error: 'Open a project folder first' });
    if (ds.isBusy()) return res.status(409).json({ error: 'DeepSeek is still replying to the previous message' });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();
    const send = (event) => { if (!res.writableEnded) res.write(`data: ${JSON.stringify(event)}\n\n`); };

    try {
      let active = null;
      const rel = activeFile ? normalizeRelPath(activeFile) : null;
      if (rel) {
        let content = null;
        if (includeActiveFile) {
          try { content = (await project.readFile(rel)).content; } catch { content = null; }
        }
        active = { path: rel, content };
      }
      // Give the cloud model the actual file contents, not just the file names.
      // The open file is already included separately (up to 24k chars), so it is
      // left out here to avoid sending it twice.
      const activeChars = active && typeof active.content === 'string'
        ? Math.min(active.content.length, ACTIVE_FILE_MAX_CHARS)
        : 0;
      const fileContents = await project.collectPromptFiles({
        exclude: active && typeof active.content === 'string' ? [active.path] : [],
        // Keep the whole code payload (open file + project files) within one total budget.
        totalChars: Math.max(0, PROMPT_FILES_TOTAL_CHARS - activeChars),
      });
      const prompt = buildIdePrompt({
        userMessage: text,
        projectName: path.basename(root),
        active,
        tree: project.getTree(),
        files: fileContents.files,
      });

      const kb = Math.max(1, Math.round(fileContents.totalChars / 1024));
      send({
        type: 'status',
        text: fileContents.files.length
          ? `Sending ${fileContents.files.length} project files (${kb} KB of code) to DeepSeek…`
          : 'Sending to DeepSeek…',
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

      const parsed = parseEdits(result.reply);
      const edits = [];
      const rejected = [];
      for (const ed of parsed) {
        const info = await project.inspectTarget(ed.path);
        if (info.error) rejected.push({ path: ed.path, reason: info.error });
        else edits.push({ path: info.path, content: ed.content, oldContent: info.oldContent, exists: info.exists });
      }
      send({ type: 'done', reply: result.reply, source: result.source, edits, rejected });
    } catch (err) {
      send({ type: 'error', code: err?.code || 'ERROR', message: err?.message || String(err) });
    } finally {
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
        if (res.writableEnded) return;
      }
      frame({ p: 'response/status', o: 'SET', v: 'FINISHED' });
      frame({ updated_at: Date.now() }, 'update_session');
      frame({ click_behavior: 'none' }, 'close');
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
