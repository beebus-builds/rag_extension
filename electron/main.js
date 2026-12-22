/**
 * Electron desktop app for DeepSeek IDE.
 *
 * Starts the existing Express IDE server in-process on a random local port,
 * then shows the IDE UI in a native window. DeepSeek Chat itself is still driven
 * in a separate real Chrome window (launched and remembered by src/deepseek.js).
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, shell } from 'electron';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_ROOT = path.resolve(__dirname, '..');

// Must be set before the server modules are imported (src/config.js reads them).
if (process.env.DEEPSEEK_IDE_USER_DATA) app.setPath('userData', process.env.DEEPSEEK_IDE_USER_DATA);
process.env.APP_DATA_DIR = process.env.APP_DATA_DIR || path.join(app.getPath('userData'), 'data');
process.env.DEEPSEEK_IDE_DESKTOP = '1';

const gotLock = app.requestSingleInstanceLock();
let win = null;
let server = null;
let ds = null;
let cleaned = false;

function resolveIcon() {
  for (const name of ['icon.ico', 'icon.png']) {
    const p = path.join(APP_ROOT, 'electron', name);
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  });

  ipcMain.handle('pick-folder', async () => {
    const res = await dialog.showOpenDialog(win, {
      title: 'Choose a project folder',
      properties: ['openDirectory', 'createDirectory'],
      buttonLabel: 'Open project',
    });
    if (res.canceled || !res.filePaths.length) return null;
    return res.filePaths[0];
  });

  async function boot() {
    Menu.setApplicationMenu(null);

    const appMod = await import('../src/app.js');
    ds = await import('../src/deepseek.js');
    const started = await appMod.startServer({ port: Number(process.env.PORT || 0) });
    server = started.server;

    win = new BrowserWindow({
      width: 1520,
      height: 960,
      minWidth: 1080,
      minHeight: 640,
      show: false,
      title: 'DeepSeek IDE',
      backgroundColor: '#1e1f22',
      icon: resolveIcon(),
      autoHideMenuBar: true,
      webPreferences: {
        preload: path.join(__dirname, 'preload.cjs'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    win.once('ready-to-show', () => win.show());

    win.webContents.setWindowOpenHandler(({ url }) => {
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
      return { action: 'deny' };
    });
    win.webContents.on('will-navigate', (event, url) => {
      if (url.startsWith(started.url)) return;
      event.preventDefault();
      if (/^https?:\/\//i.test(url)) shell.openExternal(url).catch(() => {});
    });

    await win.loadURL(started.url);
  }

  app.whenReady().then(boot).catch((err) => {
    dialog.showErrorBox('DeepSeek IDE failed to start', String(err?.stack || err));
    app.quit();
  });

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0 && !cleaned) boot().catch(() => {});
    else if (win) win.show();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', (event) => {
    if (cleaned) return;
    event.preventDefault();
    cleaned = true;
    (async () => {
      try { await ds?.closeBrowser(); } catch { /* ignore */ }
      try { server?.close(); } catch { /* ignore */ }
      app.quit();
    })();
  });
}
