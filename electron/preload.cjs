/* Exposes only a few safe desktop helpers to the IDE page. */
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('deepseekDesktop', {
  isDesktop: true,
  platform: process.platform,
  pickFolder: () => ipcRenderer.invoke('pick-folder'),
});
