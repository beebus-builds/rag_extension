import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

export const APP_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PORT = Number(process.env.PORT || 4173);

/** Runtime state (last project, backups, ...). Never inside the user's project. */
export const DATA_DIR = process.env.APP_DATA_DIR || path.join(APP_DIR, 'data');

/** The chat page the IDE drives. Overridable for the mock page used by tests. */
export const CHAT_URL = process.env.DEEPSEEK_URL || 'https://chat.deepseek.com/';

export const CDP_PORT = Number(process.env.DEEPSEEK_CDP_PORT || 9333);

/**
 * If set, the IDE attaches to a Chrome you started yourself with
 * --remote-debugging-port (e.g. your normal profile that is already signed in).
 */
export const EXTERNAL_CDP_URL = process.env.DEEPSEEK_CDP_URL || '';
export const CDP_URL = EXTERNAL_CDP_URL || `http://127.0.0.1:${CDP_PORT}`;

export const CHROME_HEADLESS = !!process.env.CHROME_HEADLESS;

export const CHAT_TIMEOUT_MS = Number(process.env.CHAT_TIMEOUT_MS || 10 * 60 * 1000);

export function defaultProfileDir() {
  if (process.platform === 'win32') {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    return path.join(base, 'deepseek-ide', 'chrome-profile');
  }
  return path.join(os.homedir(), '.deepseek-ide', 'chrome-profile');
}

/** Dedicated Chrome profile. Kept outside OneDrive so Chrome's many files don't sync. */
export const PROFILE_DIR = process.env.CHROME_PROFILE_DIR || defaultProfileDir();
