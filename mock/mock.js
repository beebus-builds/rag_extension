/* Local mock of the DeepSeek Chat page, used to test the Playwright bridge end-to-end. */
import { parseDeepSeekSse } from '../src/deepseek-sse.js';

const messagesEl = document.getElementById('messages');
const inputEl = document.getElementById('chat-input');
const sendBtn = document.getElementById('send-btn');
const stopBtn = document.getElementById('stop-btn');

let streaming = false;

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function inline(s) {
  return escapeHtml(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');
}

function renderMarkdown(md) {
  const lines = String(md || '').split('\n');
  let html = '';
  let para = [];
  const flush = () => {
    if (para.length) {
      html += '<p>' + inline(para.join('\n')).replace(/\n/g, '<br>') + '</p>';
      para = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const fence = lines[i].match(/^```(.*)$/);
    if (fence) {
      flush();
      const info = fence[1].trim();
      const code = [];
      i++;
      while (i < lines.length && !/^```\s*$/.test(lines[i])) { code.push(lines[i]); i++; }
      const lang = info.split(/\s+/)[0] || '';
      html += '<div class="md-code-block">'
        + '<div class="md-code-block-banner-wrap"><span class="md-code-block-banner">' + escapeHtml(info) + '</span></div>'
        + '<pre><code class="language-' + escapeHtml(lang) + '">' + escapeHtml(code.join('\n')) + '</code></pre>'
        + '</div>';
      continue;
    }
    para.push(lines[i]);
  }
  flush();
  return html;
}

function setStreaming(on) {
  streaming = on;
  stopBtn.hidden = !on;
  sendBtn.setAttribute('aria-disabled', on ? 'true' : 'false');
  sendBtn.style.display = on ? 'none' : '';
}

function addUserMessage(text) {
  const div = document.createElement('div');
  div.className = 'user-bubble';
  div.textContent = text;
  messagesEl.appendChild(div);
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addAssistantTurn() {
  const turn = document.createElement('div');
  turn.className = 'assistant-turn';
  const think = document.createElement('div');
  think.className = 'ds-think-content';
  think.hidden = true;
  const answer = document.createElement('div');
  answer.className = 'ds-markdown ds-markdown--block';
  const actions = document.createElement('div');
  actions.className = 'actions';
  const copy = document.createElement('button');
  copy.className = 'ds-icon-button';
  copy.setAttribute('aria-label', 'Copy');
  copy.setAttribute('title', 'Copy');
  copy.textContent = 'Copy';
  let raw = '';
  copy.addEventListener('click', async () => {
    try { await navigator.clipboard.writeText(raw); } catch { /* clipboard may be blocked */ }
  });
  actions.appendChild(copy);
  turn.append(think, answer, actions);
  messagesEl.appendChild(turn);
  messagesEl.scrollTop = messagesEl.scrollHeight;
  return { turn, think, answer, setRaw: (t) => { raw = t; } };
}

async function send() {
  const prompt = inputEl.value.trim();
  if (!prompt || streaming) return;
  inputEl.value = '';
  addUserMessage(prompt);
  const ui = addAssistantTurn();
  setStreaming(true);
  let buffer = '';
  let lastText = '';
  try {
    const resp = await fetch('/api/v0/chat/completion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prompt }),
    });
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += dec.decode(value, { stream: true });
      const parsed = parseDeepSeekSse(buffer);
      lastText = parsed.text;
      ui.think.hidden = !parsed.thinking;
      ui.think.textContent = parsed.thinking ? '💭 ' + parsed.thinking : '';
      ui.answer.innerHTML = renderMarkdown(parsed.text);
      ui.setRaw(parsed.text);
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  } catch (e) {
    ui.answer.textContent = 'Mock error: ' + e.message;
  } finally {
    ui.setRaw(lastText);
    setStreaming(false);
  }
}

sendBtn.addEventListener('click', send);
inputEl.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    send();
  }
});
