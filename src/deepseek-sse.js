/**
 * Parser for the SSE stream that chat.deepseek.com returns from
 * POST /api/v0/chat/completion.
 *
 * Frame shapes (observed in the wild, see README):
 *   {"v":{"response":{"fragments":[{"type":"THINK","content":"..."}]}}}      snapshot
 *   {"p":"response/fragments","o":"APPEND","v":[{"type":"RESPONSE","content":""}]}
 *   {"p":"response/fragments/-1/content","o":"APPEND","v":"text chunk"}
 *   {"v":"continuation"}                                                      sticky path append
 *   {"p":"response","o":"BATCH","v":[{"p":"fragments/...","o":"APPEND","v":...}]}
 *
 * We only need the final answer text (RESPONSE fragments). THINK fragments
 * are the model's reasoning and are deliberately kept separate.
 */

function normalizeFrag(f) {
  const type = String((f && f.type) || 'RESPONSE').toUpperCase();
  return {
    type,
    content: typeof f?.content === 'string' ? f.content : '',
    thinking_content: typeof f?.thinking_content === 'string' ? f.thinking_content : '',
  };
}

const TOO_LONG_RE = /content is too long|input_exceeds_limit|content_too_long|message you sent is too long|too long to paste/i;

/**
 * Detect an error sent by chat.deepseek.com in its event stream.
 *
 * Observed shape for an over-limit message:
 *   event: hint
 *   data: {"content":"Content is too long. Please shorten it and try again.","type":"error","clear_response":true,"finish_reason":"input_exceeds_limit"}
 *
 * Returns null when the stream has no recognised error.
 * @returns {{finishReason: string, message: string, tooLong: boolean} | null}
 */
export function parseDeepSeekError(raw) {
  const text = String(raw || '');
  let found = null;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;
    const finishReason = String(obj.finish_reason || obj.finishReason || '');
    const message = String(obj.content || obj.message || obj.msg || '').trim();
    const isError = obj.type === 'error' || obj.type === 'warning' || obj.status === 'error' || obj.event === 'error';
    if (/input_exceeds_limit/i.test(finishReason) || TOO_LONG_RE.test(message) || (isError && TOO_LONG_RE.test(`${finishReason} ${message}`))) {
      found = {
        finishReason: finishReason || 'input_exceeds_limit',
        message: message || 'Content is too long. Please shorten it and try again.',
        tooLong: true,
      };
      if (TOO_LONG_RE.test(message)) break;
    }
  }
  if (!found && TOO_LONG_RE.test(text)) {
    found = {
      finishReason: 'input_exceeds_limit',
      message: 'Content is too long. Please shorten it and try again.',
      tooLong: true,
    };
  }
  return found;
}

export function parseDeepSeekSse(raw) {
  const fragments = [];
  let activePath = '';
  let stickyOp = null;

  const ensureIndex = (i) => {
    while (fragments.length <= i) fragments.push({ type: 'RESPONSE', content: '', thinking_content: '' });
  };

  function resolveIndex(s) {
    if (s === '-1') return fragments.length - 1;
    const n = Number(s);
    return Number.isFinite(n) ? n : -1;
  }

  function apply(pathStr, op, v) {
    const fullPath = String(pathStr || '');
    if (op === 'BATCH') {
      if (Array.isArray(v)) {
        for (const sub of v) {
          if (!sub || typeof sub !== 'object') continue;
          const childPath = sub.p !== undefined && sub.p !== '' ? (fullPath ? `${fullPath}/${sub.p}` : sub.p) : (sub.p === '' ? fullPath : fullPath);
          let childOp = sub.o;
          if (!childOp) childOp = typeof sub.v === 'string' ? 'APPEND' : 'SET';
          apply(childPath, childOp, sub.v);
        }
      }
      return;
    }

    let segs = fullPath.split('/').filter(Boolean);
    if (segs[0] === 'response') segs.shift();
    if (!segs.length && typeof v === 'string') {
      // Bare delta with no established path yet: append to the last (or a new) fragment.
      if (!fragments.length) fragments.push({ type: 'RESPONSE', content: '', thinking_content: '' });
      if (op === 'SET') fragments[fragments.length - 1].content = v;
      else fragments[fragments.length - 1].content += v;
      return;
    }
    if (segs[0] !== 'fragments') return;

    const idxStr = segs[1];
    if (idxStr === undefined) {
      const items = Array.isArray(v) ? v : (v && typeof v === 'object' ? [v] : []);
      if (op === 'SET' && Array.isArray(v)) fragments.length = 0;
      for (const item of items) fragments.push(normalizeFrag(item));
      return;
    }

    const i = resolveIndex(idxStr);
    if (i < 0) return;
    ensureIndex(i);
    const field = segs[2];
    if (field === undefined) {
      if (v && typeof v === 'object' && !Array.isArray(v)) fragments[i] = normalizeFrag(v);
      return;
    }
    if (field === 'content' || field === 'thinking_content') {
      if (typeof v !== 'string') return;
      if (op === 'SET') fragments[i][field] = v;
      else fragments[i][field] += v;
    }
  }

  for (const line of String(raw || '').split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const payload = line.slice(5).trim();
    if (!payload || payload === '[DONE]') continue;
    let obj;
    try { obj = JSON.parse(payload); } catch { continue; }
    if (!obj || typeof obj !== 'object') continue;

    const v = obj.v;
    const hasP = typeof obj.p === 'string' && obj.p !== '';
    const hasO = typeof obj.o === 'string' && obj.o !== '';

    // Initial snapshot: full response document.
    if (v && typeof v === 'object' && !Array.isArray(v) && v.response && Array.isArray(v.response.fragments)) {
      fragments.length = 0;
      for (const f of v.response.fragments) fragments.push(normalizeFrag(f));
      activePath = 'response/fragments/-1/content';
      stickyOp = 'APPEND';
      continue;
    }

    if (v === undefined) continue;
    if (hasP) activePath = obj.p;
    if (hasO) stickyOp = obj.o;

    let op;
    if (hasO) op = obj.o;
    else if (typeof v === 'string') op = 'APPEND';
    else if (Array.isArray(v)) op = hasP && obj.p.endsWith('/fragments') ? 'APPEND' : 'SET';
    else op = stickyOp || 'SET';

    apply(hasP ? obj.p : activePath, op, v);
  }

  let respFrags = fragments.filter((f) => f.type === 'RESPONSE');
  if (!respFrags.length) respFrags = fragments.filter((f) => !f.type.includes('THINK'));
  const thinking = fragments.filter((f) => f.type.includes('THINK')).map((f) => f.content).join('');
  const text = respFrags.map((f) => f.content).join('');
  // Some formats put reasoning inside the RESPONSE fragment's thinking_content.
  const inlineThinking = fragments.map((f) => f.thinking_content).join('');
  return { text, thinking: thinking + inlineThinking };
}
