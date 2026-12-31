/**
 * BeeAgent app-level settings (desktop): agent name, custom persona,
 * command permission mode and the agent's long-term memory.
 *
 * Stored locally in data/app-settings.json next to the provider keys —
 * never sent anywhere except the AI provider you configure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './config.js';

const FILE = path.join(DATA_DIR, 'app-settings.json');

export const PERMISSION_MODES = ['ask', 'safe', 'auto'];

const DEFAULTS = {
  appName: 'BeeAgent',
  persona: '',
  permissionMode: 'ask',
  memory: '',
};

let cache = null;

export function getSettings() {
  if (!cache) {
    try {
      cache = { ...DEFAULTS, ...JSON.parse(fs.readFileSync(FILE, 'utf8')) };
    } catch {
      cache = { ...DEFAULTS };
    }
  }
  return { ...cache };
}

/** Merge a patch, sanitize it and persist. Returns the new settings. */
export function updateSettings(patch = {}) {
  const next = { ...getSettings() };
  for (const key of Object.keys(DEFAULTS)) {
    if (patch[key] !== undefined) next[key] = patch[key];
  }
  if (!PERMISSION_MODES.includes(next.permissionMode)) next.permissionMode = DEFAULTS.permissionMode;
  next.appName = String(next.appName || '').trim().slice(0, 40) || DEFAULTS.appName;
  next.persona = String(next.persona || '').slice(0, 8000);
  next.memory = String(next.memory || '').slice(0, 20000);
  cache = next;
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(FILE, JSON.stringify(next, null, 2));
  } catch { /* non-critical: settings stay in memory for this run */ }
  return { ...next };
}

/** Append a fact to the agent memory (used by the `remember` tool). */
export function appendMemory(text, { maxChars = 20000 } = {}) {
  const t = String(text || '').trim();
  if (!t) return getSettings().memory;
  const current = getSettings().memory;
  const next = current ? `${current}\n- ${t}` : `- ${t}`;
  return updateSettings({ memory: next.slice(-maxChars) }).memory;
}