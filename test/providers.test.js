import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ds-ide-prov-'));
process.env.APP_DATA_DIR = path.join(tmp, 'data');
process.env.DEEPSEEK_URL = 'http://127.0.0.1:9/mock/';
// Point CDP at a closed port so /api/state never attaches to a real Chrome that
// happens to be running on the default debugging port (which would keep the
// test process alive through the open CDP WebSocket).
process.env.DEEPSEEK_CDP_URL = 'http://127.0.0.1:9';
process.env.DEEPSEEK_CDP_PORT = '9';

const providers = await import('../src/providers.js');
const llm = await import('../src/llm.js');
const project = await import('../src/project.js');
const { createApp } = await import('../src/app.js');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function closeServer(server) {
  return new Promise((resolve) => {
    const done = () => resolve();
    const timer = setTimeout(done, 800);
    timer.unref?.();
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(() => { clearTimeout(timer); done(); }); } catch { clearTimeout(timer); done(); }
  });
}

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, url: `http://127.0.0.1:${port}`, close: () => closeServer(server) });
    });
  });
}

async function readBody(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

const servers = [];
async function fakeServer(handler) {
  const s = await listen(handler);
  servers.push(s);
  return s;
}

after(async () => {
  for (const s of servers) { try { await s.close(); } catch { /* ignore */ } }
  try { await fsp.rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ }
});

/* ------------------------------------------------------------------ */
/* provider registry + local settings                                  */
/* ------------------------------------------------------------------ */

test('providers: registry contains web + API providers, defaults to DeepSeek Web', () => {
  const ids = providers.PROVIDERS.map((p) => p.id);
  for (const id of ['deepseek-web', 'deepseek-api', 'openai', 'anthropic', 'google', 'qwen', 'meta', 'nvidia', 'groq', 'mistral', 'openrouter', 'together', 'custom']) {
    assert.ok(ids.includes(id), `missing provider ${id}`);
  }
  const st = providers.publicState();
  assert.equal(st.activeId, 'deepseek-web');
  assert.equal(st.mode, 'web');
  assert.equal(st.ready, true);
  assert.equal(st.providers.length, providers.PROVIDERS.length);
  // The legacy mock flow still targets DeepSeek Web.
  assert.equal(providers.credentialsFor().providerId, 'deepseek-web');
});

test('providers: API keys stay local and only hasKey is exposed', () => {
  const secret = 'sk-test-secret-xyz-123';
  const st = providers.setApiKey('openai', `  ${secret}  `);
  const openai = st.providers.find((p) => p.id === 'openai');
  assert.equal(openai.hasKey, true);
  assert.ok(!JSON.stringify(st).includes(secret), 'public state must never include the API key');
  assert.ok(!JSON.stringify(providers.publicList()).includes(secret));
  const file = path.join(tmp, 'data', 'settings.json');
  const onDisk = fs.readFileSync(file, 'utf8');
  assert.ok(onDisk.includes(secret), 'key is stored locally in data/settings.json');

  const sel = providers.credentialsFor({ provider: 'openai' });
  assert.equal(sel.apiKey, secret);
  assert.equal(sel.baseUrl, 'https://api.openai.com/v1');
  assert.equal(sel.model, 'gpt-4.1-mini');
  assert.equal(sel.mode, 'openai');

  // Activating with a model persists the model for that provider.
  const st2 = providers.setActive({ provider: 'openai', model: 'gpt-4.1' });
  assert.equal(st2.activeId, 'openai');
  assert.equal(st2.model, 'gpt-4.1');
  assert.equal(providers.credentialsFor().model, 'gpt-4.1');

  const cleared = providers.clearApiKey('openai');
  assert.equal(cleared.providers.find((p) => p.id === 'openai').hasKey, false);
  assert.ok(!fs.readFileSync(file, 'utf8').includes(secret));

  // Back to the keyless web provider for later tests.
  providers.setActive({ provider: 'deepseek-web' });
  assert.equal(providers.publicState().mode, 'web');
});

test('providers: custom server URL validation + model selection', () => {
  assert.throws(() => providers.setCustom({ baseUrl: 'ftp://example.com' }), /http/);
  const st = providers.setCustom({ baseUrl: 'http://localhost:11434/v1/', model: 'llama3.1' });
  assert.equal(st.customBaseUrl, 'http://localhost:11434/v1');
  const sel = providers.credentialsFor({ provider: 'custom' });
  assert.equal(sel.baseUrl, 'http://localhost:11434/v1');
  assert.equal(sel.model, 'llama3.1');
  assert.equal(sel.provider.requiresKey, false);
  // Selection override wins over saved state.
  const over = providers.credentialsFor({ provider: 'custom', baseUrl: 'http://localhost:9999/v1', model: 'other', apiKey: 'k' });
  assert.equal(over.baseUrl, 'http://localhost:9999/v1');
  assert.equal(over.model, 'other');
  assert.equal(over.apiKey, 'k');
});

/* ------------------------------------------------------------------ */
/* llm.js streaming clients                                           */
/* ------------------------------------------------------------------ */

const FAKE_REPLY = 'Updated the file.\n\n**`src/hello.js`**\n```edit path=src/hello.js\nexport const hi = 1;\n```\n';

function sseFrame(obj) {
  return `data: ${typeof obj === 'string' ? obj : JSON.stringify(obj)}\n\n`;
}

function makeOpenAiFake() {
  const requests = [];
  const handler = async (req, res) => {
    const raw = await readBody(req);
    const url = req.url;
    if (url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'models/fake-1' }, { id: 'fake-2' }] }));
      return;
    }
    const body = raw ? JSON.parse(raw) : {};
    requests.push({ url, headers: req.headers, body });
    if (url.includes('/authfail/')) {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'Incorrect API key provided' } }));
      return;
    }
    if (body.model === 'json-model') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'Plain JSON reply', reasoning_content: 'json-thought' } }] }));
      return;
    }
    if (body.model === 'empty-model') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(sseFrame({ choices: [{ delta: { content: '' } }] }) + sseFrame('[DONE]'));
      return;
    }
    if (body.model === 'silent-model') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(sseFrame({ choices: [{ delta: { content: 'partial ' } }] }));
      // Wait until the client aborts or a safety timer fires.
      const timer = setTimeout(() => { try { res.end(); } catch { /* ignore */ } }, 3000);
      timer.unref?.();
      res.on('close', () => clearTimeout(timer));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8' });
    res.write(sseFrame({ choices: [{ delta: { reasoning_content: 'thinking ' } }] }));
    res.write(sseFrame({ choices: [{ delta: { reasoning_content: 'hard' } }] }));
    for (let i = 0; i < FAKE_REPLY.length; i += 9) {
      res.write(sseFrame({ choices: [{ delta: { content: FAKE_REPLY.slice(i, i + 9) } }] }));
      await sleep(2);
    }
    res.write(sseFrame('[DONE]'));
    res.end();
  };
  return { handler, requests };
}

test('llm: OpenAI-compatible SSE streams text + reasoning and sends credentials', async () => {
  const fake = makeOpenAiFake();
  const srv = await fakeServer(fake.handler);
  const sel = {
    provider: { id: 'openai', name: 'FakeAI', requiresKey: true },
    providerId: 'openai', name: 'FakeAI', mode: 'openai',
    baseUrl: `${srv.url}/v1`, apiKey: 'sk-local', model: 'fake-1',
  };
  const deltas = [];
  const reasoning = [];
  const out = await llm.streamChat(sel, [
    { role: 'system', content: 'be helpful' },
    { role: 'user', content: 'hello' },
  ], { onDelta: (t) => deltas.push(t), onReasoning: (t) => reasoning.push(t) });
  assert.equal(out.text, FAKE_REPLY);
  assert.equal(out.reasoning, 'thinking hard');
  assert.equal(deltas.join(''), FAKE_REPLY);
  assert.equal(reasoning.join(''), 'thinking hard');
  assert.equal(fake.requests.length, 1);
  const req = fake.requests[0];
  assert.equal(req.url, '/v1/chat/completions');
  assert.equal(req.headers.authorization, 'Bearer sk-local');
  assert.equal(req.body.model, 'fake-1');
  assert.equal(req.body.stream, true);
  assert.deepEqual(req.body.messages, [
    { role: 'system', content: 'be helpful' },
    { role: 'user', content: 'hello' },
  ]);

  // Plain JSON fallback when a gateway ignores stream:true
  const outJson = await llm.streamChat({ ...sel, model: 'json-model' }, [{ role: 'user', content: 'hi' }]);
  assert.equal(outJson.text, 'Plain JSON reply');
  assert.equal(outJson.reasoning, 'json-thought');

  // Empty stream → clear EMPTY_RESPONSE error
  await assert.rejects(
    () => llm.streamChat({ ...sel, model: 'empty-model' }, [{ role: 'user', content: 'hi' }]),
    (e) => e.code === 'EMPTY_RESPONSE'
  );

  // 401 → friendly auth error naming the provider
  await assert.rejects(
    () => llm.streamChat({ ...sel, baseUrl: `${srv.url}/authfail/v1` }, [{ role: 'user', content: 'hi' }]),
    (e) => e.code === 'AUTH_ERROR' && e.status === 401 && /FakeAI rejected the API key/.test(e.message)
  );

  // Abort mid-stream → ABORTED
  const ac = new AbortController();
  const p = llm.streamChat({ ...sel, model: 'silent-model' }, [{ role: 'user', content: 'hi' }], {
    signal: ac.signal,
    onDelta: (t) => { if (t.includes('partial')) ac.abort(); },
  });
  await assert.rejects(() => p, (e) => e.code === 'ABORTED');
  assert.equal(llm.isBusy(), false);
});

test('llm: fetchModels + testConnection + fallback when /models is missing', async () => {
  const fake = makeOpenAiFake();
  const srv = await fakeServer(fake.handler);
  const sel = {
    provider: { id: 'openai', name: 'FakeAI', requiresKey: true },
    providerId: 'openai', name: 'FakeAI', mode: 'openai',
    baseUrl: `${srv.url}/v1`, apiKey: 'sk-local', model: 'fake-1',
  };
  const models = await llm.fetchModels(sel);
  assert.deepEqual(models, ['fake-2', 'fake-1'].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));
  const ok = await llm.testConnection(sel);
  assert.equal(ok.ok, true);
  assert.equal(ok.modelFound, true);
  assert.match(ok.detail, /FakeAI is reachable/);

  // Server without GET /models → testConnection falls back to a tiny chat call.
  const srv2 = await fakeServer(async (req, res) => {
    if (req.url.endsWith('/models')) { res.writeHead(404, { 'content-type': 'application/json' }); res.end('{"error":"not found"}'); return; }
    await readBody(req);
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message: { content: 'OK' } }] }));
  });
  const fail = await llm.fetchModels({ ...sel, baseUrl: `${srv2.url}/v1` }).then(() => null, (e) => e);
  assert.equal(fail.code, 'NOT_FOUND');
  const out = await llm.testConnection({ ...sel, baseUrl: `${srv2.url}/v1` });
  assert.equal(out.ok, true);
  assert.match(out.detail, /answered a test prompt/);

  // Missing key / base URL produce actionable errors before any network call.
  await assert.rejects(
    () => llm.fetchModels({ ...sel, apiKey: '' }),
    (e) => e.code === 'NO_API_KEY' && /Add your FakeAI API key/.test(e.message)
  );
  await assert.rejects(
    () => llm.streamChat({ ...sel, model: '' }, [{ role: 'user', content: 'x' }]),
    (e) => e.code === 'NO_MODEL'
  );
  // Keyless web provider is rejected for API calls.
  await assert.rejects(
    () => llm.streamChat({ providerId: 'deepseek-web', name: 'DeepSeek Web', mode: 'web' }, []),
    (e) => e.code === 'BAD_MODE'
  );
});

test('llm: Anthropic Messages API SSE with thinking + text blocks', async () => {
  const requests = [];
  const srv = await fakeServer(async (req, res) => {
    if (req.url.endsWith('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'claude-test' }] }));
      return;
    }
    const raw = await readBody(req);
    const body = JSON.parse(raw || '{}');
    requests.push({ url: req.url, headers: req.headers, body });
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (event, data) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    send('message_start', { type: 'message_start', message: { id: 'msg_1', role: 'assistant', content: [] } });
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'step 1' } });
    send('content_block_stop', { type: 'content_block_stop', index: 0 });
    send('content_block_start', { type: 'content_block_start', index: 1, content_block: { type: 'text', text: '' } });
    send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Hello ' } });
    send('content_block_delta', { type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'Claude' } });
    send('content_block_stop', { type: 'content_block_stop', index: 1 });
    send('message_delta', { type: 'message_delta', delta: { stop_reason: 'end_turn' } });
    send('message_stop', { type: 'message_stop' });
    res.end();
  });
  const sel = {
    provider: { id: 'anthropic', name: 'Anthropic', requiresKey: true },
    providerId: 'anthropic', name: 'Anthropic', mode: 'anthropic',
    baseUrl: `${srv.url}/v1`, apiKey: 'sk-ant-local', model: 'claude-test',
  };
  const deltas = [];
  const thoughts = [];
  const out = await llm.streamChat(sel, [
    { role: 'system', content: 'You are a coding assistant.' },
    { role: 'user', content: 'First question' },
    { role: 'assistant', content: 'First answer' },
    { role: 'user', content: 'Second question' },
  ], { onDelta: (t) => deltas.push(t), onReasoning: (t) => thoughts.push(t) });
  assert.equal(out.text, 'Hello Claude');
  assert.equal(out.reasoning, 'step 1');
  assert.equal(deltas.join(''), 'Hello Claude');
  assert.equal(thoughts.join(''), 'step 1');
  const req = requests[0];
  assert.equal(req.url, '/v1/messages');
  assert.equal(req.headers['x-api-key'], 'sk-ant-local');
  assert.equal(req.headers['anthropic-version'], '2023-06-01');
  assert.equal(req.body.model, 'claude-test');
  assert.equal(req.body.stream, true);
  assert.equal(req.body.system, 'You are a coding assistant.');
  assert.deepEqual(req.body.messages, [
    { role: 'user', content: 'First question' },
    { role: 'assistant', content: 'First answer' },
    { role: 'user', content: 'Second question' },
  ]);
  assert.deepEqual(await llm.fetchModels(sel), ['claude-test']);
});

/* ------------------------------------------------------------------ */
/* HTTP API: settings, models, search, streaming chat                  */
/* ------------------------------------------------------------------ */

test('app API: providers settings, model refresh, connection test, search', async () => {
  const fake = makeOpenAiFake();
  const fakeSrv = await fakeServer(fake.handler);
  project.setRoot(tmp);
  await fsp.mkdir(path.join(tmp, 'src'), { recursive: true });
  await fsp.writeFile(path.join(tmp, 'src', 'greet.js'), 'export function greet(name) {\n  return `Hello ${name}`;\n}\n');
  await fsp.writeFile(path.join(tmp, 'README.md'), '# Provider test project\n');

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push({ close: () => closeServer(server) });
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (url, body) => fetch(base + url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const getJson = async (url) => (await fetch(base + url)).json();

  const providersState = await getJson('/api/providers');
  assert.equal(providersState.mode, 'web');

  let r = await post('/api/settings', { action: 'set-key', provider: 'openai', key: 'sk-secret-route' });
  assert.equal(r.status, 200);
  let j = await r.json();
  assert.ok(j.providers.find((p) => p.id === 'openai').hasKey);
  assert.ok(!JSON.stringify(j).includes('sk-secret-route'));
  j = await getJson('/api/state');
  assert.ok(!JSON.stringify(j).includes('sk-secret-route'));
  assert.equal(j.ai.activeId, 'deepseek-web');

  j = await (await post('/api/settings', { action: 'clear-key', provider: 'openai' })).json();
  assert.equal(j.providers.find((p) => p.id === 'openai').hasKey, false);

  j = await (await post('/api/settings', { action: 'set-custom', baseUrl: `${fakeSrv.url}/v1`, model: 'fake-1' })).json();
  assert.equal(j.customBaseUrl, `${fakeSrv.url}/v1`);
  assert.equal(j.providers.find((p) => p.id === 'custom').baseUrl, `${fakeSrv.url}/v1`);

  j = await (await post('/api/test-connection', { provider: 'custom', model: 'fake-1' })).json();
  assert.equal(j.ok, true);
  assert.equal(j.modelFound, true);

  j = await getJson('/api/providers/models?provider=custom');
  assert.equal(j.provider, 'custom');
  assert.deepEqual(j.models, ['fake-2', 'fake-1'].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' })));

  const bad = await post('/api/settings', { action: 'set-custom', baseUrl: 'not-a-url' });
  assert.equal(bad.status, 400);

  const search = await getJson('/api/search?q=greet&case=1');
  assert.equal(search.total, 1);
  assert.equal(search.results[0].path, 'src/greet.js');
  assert.equal(search.results[0].matches[0].line, 1);
  assert.match(search.results[0].matches[0].text, /function greet/);
  const regex = await getJson('/api/search?q=' + encodeURIComponent('greet\\(\\w+\\)') + '&regex=1');
  assert.equal(regex.total, 1);
  const badRegex = await fetch(base + '/api/search?q=' + encodeURIComponent('[') + '&regex=1');
  assert.equal(badRegex.status, 400);
  await badRegex.text().catch(() => {});
  const noMatch = await getJson('/api/search?q=zzz_not_found');
  assert.equal(noMatch.total, 0);

  // Reset active provider back to legacy web for the next test.
  await post('/api/settings', { action: 'select', provider: 'deepseek-web' });
});

test('project.collectPromptFiles ranks relevant files first and enforces the budget', async () => {
  const projectDir = path.join(tmp, 'budget-project');
  await fsp.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(projectDir, 'src', 'card_generator.py'), 'def gen():\n    return "cards"\n');
  await fsp.writeFile(path.join(projectDir, 'src', 'big.js'), 'x'.repeat(20000));
  await fsp.writeFile(path.join(projectDir, 'README.md'), '# readme\n');
  await fsp.writeFile(path.join(projectDir, 'package.json'), '{}\n');
  project.setRoot(projectDir);
  const out = await project.collectPromptFiles({
    query: 'Explain src/card_generator.py and big.js',
    activePath: 'README.md',
    perFileChars: 4000,
    totalChars: 6000,
    maxFiles: 2,
  });
  assert.equal(out.files.length, 2);
  assert.equal(out.files[0].path, 'src/card_generator.py');
  assert.equal(out.files[1].path, 'src/big.js');
  assert.equal(out.files[1].truncated, true);
  assert.ok(out.files[1].content.length <= 4000);
  assert.ok(out.totalChars <= 6000);
  assert.ok(out.omitted.includes('package.json'));
  assert.ok(!out.files.some((f) => f.path === 'README.md'));
  assert.ok(!out.omitted.includes('README.md'), 'the active file is excluded, not listed as omitted');
});

async function readChatSse(resp, onEvent) {
  const events = [];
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
      const ev = JSON.parse(line.slice(5).trim());
      events.push(ev);
      onEvent?.(ev);
    }
  }
  return events;
}

test('app API: /api/chat streams from an API provider, keeps history, extracts edits, resets', async () => {
  const fake = makeOpenAiFake();
  const fakeSrv = await fakeServer(fake.handler);
  const projectDir = path.join(tmp, 'chat-project');
  await fsp.mkdir(path.join(projectDir, 'src'), { recursive: true });
  await fsp.writeFile(path.join(projectDir, 'src', 'app.js'), 'export const version = 1;\n');
  await fsp.writeFile(path.join(projectDir, 'README.md'), '# Chat project\n');
  project.setRoot(projectDir);

  providers.setCustom({ baseUrl: `${fakeSrv.url}/v1`, model: 'fake-1' });
  providers.setApiKey('custom', 'sk-custom-secret');
  providers.setActive({ provider: 'custom', model: 'fake-1' });
  assert.equal(providers.publicState().ready, true);

  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  servers.push({ close: () => closeServer(server) });
  const base = `http://127.0.0.1:${server.address().port}`;
  const chat = (message, extra = {}) => fetch(base + '/api/chat', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, activeFile: 'src/app.js', includeActiveFile: true, ...extra }),
  });

  // 1st turn
  const resp1 = await chat('Add src/hello.js');
  assert.equal(resp1.status, 200);
  assert.match(resp1.headers.get('content-type'), /text\/event-stream/);
  const events1 = await readChatSse(resp1);
  assert.ok(events1.some((e) => e.type === 'status'));
  assert.ok(events1.some((e) => e.type === 'reasoning' && /thinking/.test(e.text)));
  const deltaText = events1.filter((e) => e.type === 'delta').map((e) => e.text).pop() || '';
  assert.ok(deltaText.includes('Updated the file.'), 'delta event carries the reply text');
  const done1 = events1.find((e) => e.type === 'done');
  assert.ok(done1, 'done event emitted');
  assert.equal(done1.source, 'api');
  assert.equal(done1.reply, FAKE_REPLY);
  assert.equal(done1.provider, 'custom');
  assert.equal(done1.model, 'fake-1');
  assert.match(done1.reasoning, /thinking hard/);
  assert.equal(done1.edits.length, 1);
  assert.equal(done1.edits[0].path, 'src/hello.js');
  assert.equal(done1.edits[0].exists, false);
  assert.equal(done1.edits[0].content, 'export const hi = 1;\n');

  assert.equal(fake.requests.length, 1);
  const req1 = fake.requests[0];
  assert.equal(req1.headers.authorization, 'Bearer sk-custom-secret');
  assert.equal(req1.body.model, 'fake-1');
  assert.equal(req1.body.messages.length, 2);
  assert.equal(req1.body.messages[0].role, 'system');
  assert.match(req1.body.messages[0].content, /\[DeepSeek IDE instructions\]/);
  assert.match(req1.body.messages[0].content, /Project files \(full contents of 1 text file/);
  assert.ok(req1.body.messages[0].content.includes('export const version = 1;'));
  assert.match(req1.body.messages[0].content, /Open in editor: src\/app\.js/);
  assert.deepEqual(req1.body.messages[1], { role: 'user', content: 'Add src/hello.js' });

  // 2nd turn keeps history and rebuilds fresh context
  const resp2 = await chat('Now explain it');
  const events2 = await readChatSse(resp2);
  assert.ok(events2.find((e) => e.type === 'done'));
  assert.equal(fake.requests.length, 2);
  const msgs2 = fake.requests[1].body.messages;
  assert.equal(msgs2.length, 4);
  assert.equal(msgs2[0].role, 'system');
  assert.deepEqual(msgs2[1], { role: 'user', content: 'Add src/hello.js' });
  assert.equal(msgs2[2].role, 'assistant');
  assert.equal(msgs2[2].content, FAKE_REPLY);
  assert.deepEqual(msgs2[3], { role: 'user', content: 'Now explain it' });

  // Reset clears history
  const reset = await (await fetch(base + '/api/chat/reset', { method: 'POST' })).json();
  assert.equal(reset.ok, true);
  const events3 = await readChatSse(await chat('Fresh start'));
  assert.ok(events3.find((e) => e.type === 'done'));
  assert.equal(fake.requests[2].body.messages.length, 2);
  assert.deepEqual(fake.requests[2].body.messages[1], { role: 'user', content: 'Fresh start' });

  // Provider errors surface as an SSE error event, not a crash
  providers.setCustom({ baseUrl: `${fakeSrv.url}/authfail/v1`, model: 'fake-1' });
  const eventsErr = await readChatSse(await chat('Should fail'));
  const errEv = eventsErr.find((e) => e.type === 'error');
  assert.ok(errEv);
  assert.equal(errEv.code, 'AUTH_ERROR');
  assert.match(errEv.message, /rejected the API key/);
  assert.ok(!eventsErr.some((e) => e.type === 'done'));

  // Stop aborts an in-flight API stream
  providers.setCustom({ baseUrl: `${fakeSrv.url}/v1`, model: 'silent-model' });
  const respStop = await chat('Stop me');
  assert.equal(respStop.status, 200);
  const reader = respStop.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let sawDelta = false;
  let second;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    if (!sawDelta && buf.includes('"type":"delta"')) {
      sawDelta = true;
      const stopResp = await fetch(base + '/api/chat/stop', { method: 'POST' });
      await stopResp.text().catch(() => {});
    }
    let idx;
    while ((idx = buf.indexOf('\n\n')) >= 0) {
      const chunk = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      const line = chunk.split('\n').find((l) => l.startsWith('data:'));
      if (line) { const ev = JSON.parse(line.slice(5).trim()); if (ev.type === 'error' || ev.type === 'done') second = ev; }
    }
    if (second) break;
  }
  try { await reader.cancel(); } catch { /* ignore */ }
  assert.ok(sawDelta, 'received at least one delta before stopping');
  assert.equal(second?.type, 'error');
  assert.equal(second?.code, 'ABORTED');

  // API mode validation: no key → 400 before starting a stream
  providers.setActive({ provider: 'openai' });
  providers.clearApiKey('openai');
  const noKey = await chat('No key here');
  assert.equal(noKey.status, 400);
  const err = await noKey.json();
  assert.equal(err.code, 'NO_API_KEY');
  assert.match(err.error, /Add your OpenAI \(GPT\) API key/);

  providers.setActive({ provider: 'deepseek-web' });
  project.setRoot(projectDir);
});
