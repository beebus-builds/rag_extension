/**
 * Streaming client for cloud model providers.
 *
 * - 'openai' providers: OpenAI-compatible POST {baseUrl}/chat/completions (SSE)
 * - 'anthropic' provider: Anthropic Messages API POST {baseUrl}/messages (SSE)
 *
 * Keys are supplied by src/providers.js and only ever sent to the configured
 * provider endpoint. Built on global fetch (Node 18+ / Electron).
 */

export class LLMError extends Error {
  constructor(message, { code = 'LLM_ERROR', status = 0 } = {}) {
    super(message);
    this.name = 'LLMError';
    this.code = code;
    this.status = status;
  }
}

let activeStreams = 0;

/** True while an API stream is in flight. */
export function isBusy() {
  return activeStreams > 0;
}

function providerLabel(sel) {
  return sel?.name || sel?.provider?.name || 'The provider';
}

function baseRequirements(sel) {
  if (!sel || sel.mode === 'web') {
    throw new LLMError('This provider is not an API provider.', { code: 'BAD_MODE' });
  }
  if (!sel.baseUrl) {
    throw new LLMError(
      sel.provider?.customBase
        ? 'Enter the server base URL in Settings first.'
        : `${providerLabel(sel)} has no API endpoint configured.`,
      { code: 'NO_BASE_URL' }
    );
  }
  if (sel.provider?.requiresKey !== false && !sel.apiKey) {
    throw new LLMError(`Add your ${providerLabel(sel)} API key in Settings first.`, { code: 'NO_API_KEY' });
  }
}

/** Throw a helpful LLMError if the selection can't be used for chat yet. */
export function validateSelection(sel) {
  baseRequirements(sel);
  if (sel.mode === 'web') return;
  if (!sel.model) {
    throw new LLMError(`Choose a model for ${providerLabel(sel)} first.`, { code: 'NO_MODEL' });
  }
}

function hostOf(url) {
  try { return new URL(url).host; } catch { return url; }
}

async function doFetch(url, init, sel, fetchImpl = fetch) {
  try {
    return await fetchImpl(url, init);
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ABORTED') {
      throw new LLMError('Response stopped.', { code: 'ABORTED' });
    }
    const cause = err?.cause?.code || err?.code || err?.message || String(err);
    throw new LLMError(
      `Could not reach ${providerLabel(sel)} at ${hostOf(url)} (${cause}). Check your connection and base URL.`,
      { code: 'NETWORK' }
    );
  }
}

async function httpError(res, sel) {
  let raw = '';
  try { raw = await res.text(); } catch { /* ignore */ }
  let msg = raw;
  try {
    const j = JSON.parse(raw);
    msg = j?.error?.message
      || (typeof j?.error === 'string' ? j.error : '')
      || j?.message
      || raw;
  } catch { /* not json */ }
  msg = String(msg || res.statusText || 'Request failed').replace(/\s+/g, ' ').trim().slice(0, 600);
  const name = providerLabel(sel);
  const status = res.status;
  let friendly = `${name} error ${status}: ${msg}`;
  let code = `HTTP_${status}`;
  if (status === 401 || status === 403) {
    friendly = `${name} rejected the API key (${status}). Check it in Settings. ${msg}`;
    code = 'AUTH_ERROR';
  } else if (status === 402) {
    friendly = `${name} reports insufficient credit or quota (402). ${msg}`;
    code = 'NO_CREDIT';
  } else if (status === 404) {
    friendly = `${name} returned 404 — check the model name and base URL. ${msg}`;
    code = 'NOT_FOUND';
  } else if (status === 429) {
    friendly = `${name} rate limit or quota exceeded (429). ${msg}`;
    code = 'RATE_LIMIT';
  }
  return new LLMError(friendly, { code, status });
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => {
      if (typeof part === 'string') return part;
      if (part && typeof part === 'object') return part.text ?? part.content ?? '';
      return '';
    }).join('');
  }
  return '';
}

function cleanMessages(messages) {
  const out = [];
  for (const m of messages || []) {
    if (!m) continue;
    const role = m.role === 'assistant' ? 'assistant' : m.role === 'system' ? 'system' : 'user';
    const content = typeof m.content === 'string' ? m.content : textFromContent(m.content);
    if (!content) continue;
    out.push({ role, content });
  }
  return out;
}

/* ------------------------------- SSE parser ------------------------------- */

function parseSseBlock(raw) {
  let event = '';
  const data = [];
  for (const line of raw.split(/\r?\n/)) {
    if (!line || line.startsWith(':')) continue;
    if (line.startsWith('event:')) event = line.slice(6).trim();
    else if (line.startsWith('data:')) {
      let v = line.slice(5);
      if (v.startsWith(' ')) v = v.slice(1);
      data.push(v);
    }
  }
  if (!data.length && !event) return null;
  return { event, data: data.join('\n') };
}

async function* readSse(body) {
  if (!body || typeof body.getReader !== 'function') {
    throw new LLMError('The provider did not return a streaming response body.', { code: 'BAD_RESPONSE' });
  }
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  let first = true;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      if (first) { first = false; if (buf.charCodeAt(0) === 0xfeff) buf = buf.slice(1); }
      let m;
      while ((m = /\r?\n\r?\n/.exec(buf))) {
        const raw = buf.slice(0, m.index);
        buf = buf.slice(m.index + m[0].length);
        const ev = parseSseBlock(raw);
        if (ev) yield ev;
      }
    }
    buf += dec.decode();
    if (buf.trim()) {
      const ev = parseSseBlock(buf);
      if (ev) yield ev;
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
}

/* --------------------------- OpenAI-compatible API --------------------------- */

async function streamOpenAI(sel, messages, { signal, onDelta, onReasoning, fetchImpl }) {
  const url = `${sel.baseUrl}/chat/completions`;
  const headers = { 'Content-Type': 'application/json', Accept: 'text/event-stream' };
  if (sel.apiKey) headers.Authorization = `Bearer ${sel.apiKey}`;
  const res = await doFetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify({ model: sel.model, messages: cleanMessages(messages), stream: true }),
    signal,
  }, sel, fetchImpl);
  if (!res.ok) throw await httpError(res, sel);

  const name = providerLabel(sel);
  let text = '';
  let reasoning = '';
  const addText = (t) => { if (typeof t === 'string' && t) { text += t; onDelta?.(t); } };
  const addReasoning = (t) => { if (typeof t === 'string' && t) { reasoning += t; onReasoning?.(t); } };

  const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    // Some gateways ignore stream:true and return one JSON document.
    const json = await res.json().catch(() => null);
    if (!json) throw new LLMError(`${name} returned an unreadable response.`, { code: 'BAD_RESPONSE' });
    if (json.error) throw new LLMError(`${name} error: ${json.error.message || JSON.stringify(json.error)}`, { code: 'PROVIDER_ERROR' });
    const msg = json.choices?.[0]?.message || {};
    addReasoning(msg.reasoning_content ?? msg.reasoning);
    addText(textFromContent(msg.content));
    if (!text.trim() && reasoning.trim()) addText(reasoning);
    if (!text.trim()) throw new LLMError(`${name} returned an empty reply.`, { code: 'EMPTY_RESPONSE' });
    return { text, reasoning };
  }

  for await (const ev of readSse(res.body)) {
    const data = ev.data.trim();
    if (!data) continue;
    if (data === '[DONE]') break;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    if (json.error) {
      const m = json.error.message || (typeof json.error === 'string' ? json.error : JSON.stringify(json.error));
      throw new LLMError(`${name} error: ${m}`, { code: 'PROVIDER_ERROR' });
    }
    const choice = json.choices?.[0];
    if (!choice) continue;
    const delta = choice.delta || choice.message || {};
    const r = delta.reasoning_content ?? delta.reasoning;
    if (typeof r === 'string') addReasoning(r);
    else if (Array.isArray(r)) addReasoning(textFromContent(r));
    const c = delta.content;
    if (typeof c === 'string') addText(c);
    else if (Array.isArray(c)) addText(textFromContent(c));
  }

  if (!text.trim() && reasoning.trim()) addText(reasoning);
  if (!text.trim()) throw new LLMError(`${name} returned an empty reply.`, { code: 'EMPTY_RESPONSE' });
  return { text, reasoning };
}

/* ------------------------------ Anthropic API ------------------------------ */

function anthropicTurns(messages) {
  const turns = [];
  for (const m of messages || []) {
    if (!m || m.role === 'system') continue;
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    const content = typeof m.content === 'string' ? m.content : textFromContent(m.content);
    if (!content) continue;
    const last = turns[turns.length - 1];
    if (last && last.role === role) last.content += `\n\n${content}`;
    else turns.push({ role, content });
  }
  if (!turns.length || turns[0].role !== 'user') turns.unshift({ role: 'user', content: '(continue)' });
  return turns;
}

async function streamAnthropic(sel, messages, { signal, onDelta, onReasoning, fetchImpl }) {
  const url = `${sel.baseUrl}/messages`;
  const system = cleanMessages(messages)
    .filter((m) => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const body = { model: sel.model, max_tokens: 8192, stream: true, messages: anthropicTurns(messages) };
  if (system) body.system = system;
  const res = await doFetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream',
      'x-api-key': sel.apiKey || '',
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify(body),
    signal,
  }, sel, fetchImpl);
  if (!res.ok) throw await httpError(res, sel);

  const name = providerLabel(sel);
  let text = '';
  let reasoning = '';
  const addText = (t) => { if (typeof t === 'string' && t) { text += t; onDelta?.(t); } };
  const addReasoning = (t) => { if (typeof t === 'string' && t) { reasoning += t; onReasoning?.(t); } };
  const handleBlock = (block) => {
    if (!block) return;
    if (block.type === 'text' && typeof block.text === 'string') addText(block.text);
    else if (block.type === 'thinking' && typeof block.thinking === 'string') addReasoning(block.thinking);
  };

  const ct = (res.headers?.get?.('content-type') || '').toLowerCase();
  if (ct.includes('application/json')) {
    const json = await res.json().catch(() => null);
    if (!json) throw new LLMError(`${name} returned an unreadable response.`, { code: 'BAD_RESPONSE' });
    if (json.type === 'error' || json.error) {
      throw new LLMError(`${name} error: ${json.error?.message || json.error || 'unknown error'}`, { code: 'PROVIDER_ERROR' });
    }
    for (const block of json.content || []) handleBlock(block);
    if (!text.trim() && reasoning.trim()) addText(reasoning);
    if (!text.trim()) throw new LLMError(`${name} returned an empty reply.`, { code: 'EMPTY_RESPONSE' });
    return { text, reasoning };
  }

  for await (const ev of readSse(res.body)) {
    const data = ev.data.trim();
    if (!data) continue;
    let json;
    try { json = JSON.parse(data); } catch { continue; }
    const type = json.type || ev.event;
    if (type === 'error') {
      throw new LLMError(`${name} error: ${json.error?.message || JSON.stringify(json.error || json)}`, { code: 'PROVIDER_ERROR' });
    }
    if (type === 'content_block_start') {
      handleBlock(json.content_block);
    } else if (type === 'content_block_delta') {
      const d = json.delta || {};
      if (d.type === 'text_delta' || typeof d.text === 'string') addText(d.text);
      else if (d.type === 'thinking_delta' || typeof d.thinking === 'string') addReasoning(d.thinking);
    } else if (type === 'message_stop') {
      break;
    }
  }

  if (!text.trim() && reasoning.trim()) addText(reasoning);
  if (!text.trim()) throw new LLMError(`${name} returned an empty reply.`, { code: 'EMPTY_RESPONSE' });
  return { text, reasoning };
}

/* --------------------------------- public --------------------------------- */

/**
 * Stream a chat completion. Calls onDelta(textChunk) / onReasoning(textChunk)
 * as tokens arrive and resolves with the full { text, reasoning }.
 *
 * @param {object} sel resolved credentials (see providers.credentialsFor)
 * @param {{role: string, content: string}[]} messages
 * @param {{signal?: AbortSignal, onDelta?: (t: string) => void, onReasoning?: (t: string) => void, fetchImpl?: typeof fetch}} [opts]
 */
export async function streamChat(sel, messages, { signal, onDelta, onReasoning, fetchImpl = fetch } = {}) {
  validateSelection(sel);
  activeStreams++;
  try {
    if (sel.mode === 'anthropic') {
      return await streamAnthropic(sel, messages, { signal, onDelta, onReasoning, fetchImpl });
    }
    return await streamOpenAI(sel, messages, { signal, onDelta, onReasoning, fetchImpl });
  } catch (err) {
    if (err instanceof LLMError) {
      if (signal?.aborted && err.code !== 'ABORTED') throw new LLMError('Response stopped.', { code: 'ABORTED' });
      throw err;
    }
    if (signal?.aborted || err?.name === 'AbortError') throw new LLMError('Response stopped.', { code: 'ABORTED' });
    const msg = err?.message || String(err);
    throw new LLMError(`${providerLabel(sel)} request failed: ${msg}`, { code: 'STREAM_ERROR' });
  } finally {
    activeStreams--;
  }
}

/** List the model ids available to these credentials. */
export async function fetchModels(sel, { fetchImpl = fetch } = {}) {
  baseRequirements(sel);
  const url = `${sel.baseUrl}/models`;
  const headers = { Accept: 'application/json' };
  if (sel.mode === 'anthropic') {
    headers['x-api-key'] = sel.apiKey || '';
    headers['anthropic-version'] = '2023-06-01';
  } else if (sel.apiKey) {
    headers.Authorization = `Bearer ${sel.apiKey}`;
  }
  const res = await doFetch(url, { method: 'GET', headers }, sel, fetchImpl);
  if (!res.ok) throw await httpError(res, sel);
  const json = await res.json().catch(() => null);
  if (!json) throw new LLMError(`${providerLabel(sel)} returned an unreadable model list.`, { code: 'BAD_RESPONSE' });
  const raw = Array.isArray(json.data) ? json.data
    : Array.isArray(json.models) ? json.models
      : Array.isArray(json) ? json : [];
  const ids = raw.map((m) => {
    if (typeof m === 'string') return m;
    return m?.id || m?.name || m?.model || '';
  }).map((id) => String(id).replace(/^models\//, '')).filter(Boolean);
  if (!ids.length) throw new LLMError(`${providerLabel(sel)} returned no models.`, { code: 'EMPTY_MODELS' });
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b, undefined, { numeric: true, sensitivity: 'base' }));
}

/** Check that the endpoint + key work, without spending many tokens. */
export async function testConnection(sel, { fetchImpl = fetch } = {}) {
  if (sel.mode === 'web') {
    return { ok: true, mode: 'web', models: 0, modelFound: false, detail: 'DeepSeek Web uses the Chrome window — no API key to test.' };
  }
  baseRequirements(sel);
  try {
    const models = await fetchModels(sel, { fetchImpl });
    const modelFound = sel.model ? models.includes(sel.model) : false;
    const count = `${models.length} model${models.length === 1 ? '' : 's'} available`;
    const modelNote = sel.model
      ? (modelFound ? ` · ${sel.model} found` : ` · ${sel.model} not in the list (you can still try it)`)
      : '';
    return { ok: true, models: models.length, modelFound, detail: `${providerLabel(sel)} is reachable · ${count}${modelNote}` };
  } catch (err) {
    // Some OpenAI-compatible servers don't implement GET /models.
    if (err instanceof LLMError && (err.status === 404 || err.status === 405) && sel.mode !== 'anthropic') {
      const testSel = { ...sel, model: sel.model || 'default' };
      await streamChat(testSel, [{ role: 'user', content: 'Reply with the single word: OK' }], { fetchImpl });
      return { ok: true, models: 0, modelFound: true, detail: `${providerLabel(sel)} answered a test prompt.` };
    }
    throw err;
  }
}
