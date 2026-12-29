/**
 * AI provider registry + local settings store.
 *
 * Everything here is local: API keys live only in data/settings.json on this
 * machine (never in the repo, never logged, never sent anywhere except the
 * configured provider endpoint). The legacy "DeepSeek Web" provider drives
 * chat.deepseek.com in Chrome and needs no key at all.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

/**
 * mode:
 *   'web'       -> legacy Chrome/Playwright automation (chat.deepseek.com)
 *   'openai'    -> any OpenAI-compatible /chat/completions endpoint (SSE)
 *   'anthropic' -> Anthropic Messages API (SSE)
 */
export const PROVIDERS = [
  {
    id: 'deepseek-web',
    name: 'DeepSeek Web',
    tagline: 'Your signed-in chat.deepseek.com in Chrome — no API key',
    mode: 'web',
    group: 'Browser automation',
    keyless: true,
    requiresKey: false,
    models: [],
    defaultModel: '',
    keyUrl: '',
    note: 'Uses the DeepSeek Chrome window opened by the IDE. Sign in there once; no API key or billing needed.',
  },
  {
    id: 'deepseek-api',
    name: 'DeepSeek API',
    tagline: 'Official DeepSeek platform API — deepseek-chat, deepseek-reasoner',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.deepseek.com/v1',
    models: ['deepseek-chat', 'deepseek-reasoner'],
    defaultModel: 'deepseek-chat',
    keyUrl: 'https://platform.deepseek.com/api_keys',
    note: 'Pay-as-you-go key from platform.deepseek.com. deepseek-reasoner streams its thinking separately.',
  },
  {
    id: 'openai',
    name: 'OpenAI (GPT)',
    tagline: 'GPT-4.1, GPT-4o, o3, o4-mini and newer models',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.openai.com/v1',
    models: ['gpt-4.1', 'gpt-4.1-mini', 'gpt-4.1-nano', 'gpt-4o', 'gpt-4o-mini', 'o3', 'o4-mini'],
    defaultModel: 'gpt-4.1-mini',
    keyUrl: 'https://platform.openai.com/api-keys',
    note: 'Use Refresh models to load every model your key can access.',
  },
  {
    id: 'anthropic',
    name: 'Anthropic (Claude)',
    tagline: 'Claude Sonnet, Haiku and Opus via the Messages API',
    mode: 'anthropic',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.anthropic.com/v1',
    models: ['claude-sonnet-4-5', 'claude-haiku-4-5', 'claude-opus-4-1', 'claude-sonnet-4-0'],
    defaultModel: 'claude-sonnet-4-5',
    keyUrl: 'https://console.anthropic.com/settings/keys',
    note: 'Streams thinking and text separately. Pick or type any model id your key supports.',
  },
  {
    id: 'google',
    name: 'Google Gemini',
    tagline: 'Gemini 2.5 Pro / Flash through the OpenAI-compatible endpoint',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
    models: ['gemini-2.5-pro', 'gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.0-flash'],
    defaultModel: 'gemini-2.5-flash',
    keyUrl: 'https://aistudio.google.com/apikey',
  },
  {
    id: 'qwen',
    name: 'Qwen (Alibaba)',
    tagline: 'Qwen3 Coder, Qwen Plus / Max via DashScope (international)',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    models: ['qwen3-coder-plus', 'qwen3-coder-flash', 'qwen-plus', 'qwen-max', 'qwen3-235b-a22b'],
    defaultModel: 'qwen3-coder-plus',
    keyUrl: 'https://bailian.console.alibabacloud.com/',
    note: 'International DashScope endpoint. Use a Model Studio API key.',
  },
  {
    id: 'meta',
    name: 'Meta AI',
    tagline: 'Meta Model API (muse-spark) — for Llama see NVIDIA, Groq, Together',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.meta.ai/v1',
    models: ['muse-spark-1.3'],
    defaultModel: 'muse-spark-1.3',
    keyUrl: 'https://developer.meta.com/',
    note: 'The old Llama API sunsets in July 2026; the Meta Model API replaces it. Llama models are also available through NVIDIA NIM, Groq, Together and OpenRouter.',
  },
  {
    id: 'nvidia',
    name: 'NVIDIA NIM',
    tagline: 'DeepSeek, Llama, Qwen, GPT-OSS on build.nvidia.com',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    models: [
      'deepseek-ai/deepseek-v3.1',
      'deepseek-ai/deepseek-r1',
      'meta/llama-3.3-70b-instruct',
      'qwen/qwen2.5-coder-32b-instruct',
      'openai/gpt-oss-120b',
    ],
    defaultModel: 'deepseek-ai/deepseek-v3.1',
    keyUrl: 'https://build.nvidia.com/',
    note: 'Free developer credits are available on build.nvidia.com. Model ids are namespaced (vendor/model).',
  },
  {
    id: 'groq',
    name: 'Groq',
    tagline: 'Very fast Llama, GPT-OSS, Qwen and DeepSeek distillations',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.groq.com/openai/v1',
    models: [
      'llama-3.3-70b-versatile',
      'llama-3.1-8b-instant',
      'openai/gpt-oss-120b',
      'openai/gpt-oss-20b',
      'qwen/qwen3-32b',
      'deepseek-r1-distill-llama-70b',
    ],
    defaultModel: 'llama-3.3-70b-versatile',
    keyUrl: 'https://console.groq.com/keys',
  },
  {
    id: 'mistral',
    name: 'Mistral AI',
    tagline: 'Mistral Large / Medium / Small and Codestral',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.mistral.ai/v1',
    models: ['mistral-large-latest', 'mistral-medium-latest', 'mistral-small-latest', 'codestral-latest'],
    defaultModel: 'mistral-large-latest',
    keyUrl: 'https://console.mistral.ai/api-keys/',
  },
  {
    id: 'openrouter',
    name: 'OpenRouter',
    tagline: 'One key for hundreds of models (DeepSeek, Claude, GPT, Gemini, Llama…)',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://openrouter.ai/api/v1',
    models: [
      'deepseek/deepseek-chat',
      'anthropic/claude-sonnet-4.5',
      'openai/gpt-4.1',
      'google/gemini-2.5-pro',
      'meta-llama/llama-3.3-70b-instruct',
      'qwen/qwen3-coder',
    ],
    defaultModel: 'deepseek/deepseek-chat',
    keyUrl: 'https://openrouter.ai/keys',
    note: 'Model ids look like vendor/model. Refresh models to see the full catalogue.',
  },
  {
    id: 'together',
    name: 'Together AI',
    tagline: 'Open models hosted by Together — DeepSeek, Llama, Qwen, Kimi',
    mode: 'openai',
    group: 'API providers',
    requiresKey: true,
    baseUrl: 'https://api.together.xyz/v1',
    models: [
      'deepseek-ai/DeepSeek-V3',
      'meta-llama/Llama-3.3-70B-Instruct-Turbo',
      'Qwen/Qwen2.5-Coder-32B-Instruct',
      'moonshotai/Kimi-K2-Instruct',
    ],
    defaultModel: 'deepseek-ai/DeepSeek-V3',
    keyUrl: 'https://api.together.xyz/settings/api-keys',
  },
  {
    id: 'custom',
    name: 'Custom server',
    tagline: 'Any OpenAI-compatible endpoint — Ollama, LM Studio, vLLM, a gateway…',
    mode: 'openai',
    group: 'Custom',
    requiresKey: false,
    customBase: true,
    baseUrl: '',
    models: [],
    defaultModel: '',
    keyUrl: '',
    note: 'Enter the OpenAI-compatible base URL (usually ends with /v1). The API key is optional — leave it blank for local servers such as Ollama or LM Studio.',
  },
];

export const PROVIDER_MAP = new Map(PROVIDERS.map((p) => [p.id, p]));
export const DEFAULT_ACTIVE = 'deepseek-web';

const SETTINGS_FILE = path.join(DATA_DIR, 'settings.json');

function normalizeState(raw) {
  const out = { active: DEFAULT_ACTIVE, keys: {}, models: {}, custom: { baseUrl: '' } };
  if (!raw || typeof raw !== 'object') return out;
  if (typeof raw.active === 'string' && PROVIDER_MAP.has(raw.active)) out.active = raw.active;
  if (raw.keys && typeof raw.keys === 'object') {
    for (const [id, v] of Object.entries(raw.keys)) {
      if (PROVIDER_MAP.has(id) && typeof v === 'string' && v.trim()) out.keys[id] = v.trim();
    }
  }
  if (raw.models && typeof raw.models === 'object') {
    for (const [id, v] of Object.entries(raw.models)) {
      if (PROVIDER_MAP.has(id) && typeof v === 'string' && v.trim()) out.models[id] = v.trim();
    }
  }
  if (raw.custom && typeof raw.custom === 'object' && typeof raw.custom.baseUrl === 'string') {
    out.custom.baseUrl = cleanBaseUrl(raw.custom.baseUrl);
  }
  if (out.active === 'custom' && !out.custom.baseUrl) {
    // keep selection; the UI will prompt for a base URL
  }
  return out;
}

function loadState() {
  try {
    return normalizeState(JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')));
  } catch {
    return normalizeState(null);
  }
}

let state = loadState();

function saveState() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  } catch { /* non-critical: keep in-memory settings */ }
}

function cleanBaseUrl(url) {
  return String(url ?? '').trim().replace(/\/+$/, '');
}

function assertProvider(id) {
  const p = PROVIDER_MAP.get(id);
  if (!p) throw new Error(`Unknown provider: ${id}`);
  return p;
}

/** Resolve the active (or given) provider + model + connection credentials. */
export function resolveSelection(input = {}) {
  const requested = input && typeof input === 'object' ? input : {};
  const id = typeof requested.provider === 'string' && PROVIDER_MAP.has(requested.provider)
    ? requested.provider
    : (typeof requested.providerId === 'string' && PROVIDER_MAP.has(requested.providerId)
      ? requested.providerId
      : state.active);
  const provider = PROVIDER_MAP.get(id) || PROVIDER_MAP.get(DEFAULT_ACTIVE);
  let model = typeof requested.model === 'string' && requested.model.trim() ? requested.model.trim() : '';
  if (!model) model = state.models[provider.id] || provider.defaultModel || (provider.models && provider.models[0]) || '';
  if (provider.mode === 'web') model = '';
  const baseUrl = provider.customBase
    ? (typeof requested.baseUrl === 'string' && requested.baseUrl.trim() ? cleanBaseUrl(requested.baseUrl) : state.custom.baseUrl)
    : provider.baseUrl;
  let apiKey = state.keys[provider.id] || '';
  if (typeof requested.apiKey === 'string' && requested.apiKey.trim()) apiKey = requested.apiKey.trim();
  const mode = provider.mode === 'web' ? 'web' : provider.mode === 'anthropic' ? 'anthropic' : 'openai';
  return { provider, id: provider.id, name: provider.name, model, baseUrl, apiKey, mode, keyless: !!provider.keyless };
}

/** Credentials object safe to hand to src/llm.js (never serialized to clients). */
export function credentialsFor(input = {}) {
  const sel = resolveSelection(input);
  return {
    provider: sel.provider,
    providerId: sel.id,
    name: sel.name,
    mode: sel.mode,
    baseUrl: sel.baseUrl,
    apiKey: sel.apiKey,
    model: sel.model,
  };
}

function publicProvider(p) {
  const model = p.mode === 'web' ? '' : (state.models[p.id] || p.defaultModel || '');
  return {
    id: p.id,
    name: p.name,
    tagline: p.tagline || '',
    mode: p.mode,
    group: p.group || 'API providers',
    keyless: !!p.keyless,
    requiresKey: p.requiresKey !== false && !p.keyless,
    hasKey: !!state.keys[p.id],
    model,
    models: Array.isArray(p.models) ? p.models : [],
    defaultModel: p.defaultModel || '',
    baseUrl: p.customBase ? state.custom.baseUrl : (p.baseUrl || ''),
    customBase: !!p.customBase,
    keyUrl: p.keyUrl || '',
    note: p.note || '',
  };
}

export function publicList() {
  return PROVIDERS.map(publicProvider);
}

/** Full client-facing state. API keys are reduced to booleans. */
export function publicState() {
  const sel = resolveSelection();
  const providers = publicList();
  const active = providers.find((p) => p.id === sel.id) || providers[0];
  const ready = sel.mode === 'web'
    ? true
    : (!!sel.baseUrl && (!active.requiresKey || !!sel.apiKey) && !!sel.model);
  return {
    activeId: sel.id,
    provider: sel.id,
    providerName: sel.name,
    mode: sel.mode,
    model: sel.model,
    keyless: sel.keyless,
    hasKey: !!sel.apiKey,
    requiresKey: active.requiresKey,
    ready,
    customBaseUrl: state.custom.baseUrl,
    providers,
  };
}

export function setApiKey(id, key) {
  const p = assertProvider(id);
  if (p.mode === 'web') throw new Error(`${p.name} does not use an API key`);
  const value = String(key ?? '').trim();
  if (!value) {
    delete state.keys[id];
  } else {
    state.keys[id] = value;
  }
  saveState();
  return publicState();
}

export function clearApiKey(id) {
  assertProvider(id);
  delete state.keys[id];
  saveState();
  return publicState();
}

/**
 * Choose the active provider and optionally its model.
 * @param {{provider?: string, providerId?: string, model?: string}} input
 */
export function setActive(input = {}) {
  const id = input.provider || input.providerId;
  const p = assertProvider(id);
  state.active = id;
  if (typeof input.model === 'string') {
    const model = input.model.trim();
    if (model) state.models[id] = model;
  }
  if (p.mode === 'web') delete state.models[id];
  saveState();
  return publicState();
}

/** Update the custom OpenAI-compatible server URL and/or model. */
export function setCustom({ baseUrl, model } = {}) {
  if (baseUrl !== undefined) {
    const url = cleanBaseUrl(baseUrl);
    if (url && !/^https?:\/\//i.test(url)) throw new Error('Base URL must start with http:// or https://');
    state.custom.baseUrl = url;
  }
  if (model !== undefined) {
    const m = String(model ?? '').trim();
    if (m) state.models.custom = m;
  }
  saveState();
  return publicState();
}

/** Reset in-memory state from disk (tests). */
export function reloadSettings() {
  state = loadState();
  return publicState();
}
