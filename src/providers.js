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

import { PROVIDERS, PROVIDER_MAP } from './providerPresets.js';
export { PROVIDERS, PROVIDER_MAP };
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
