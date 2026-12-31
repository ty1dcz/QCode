// Preload script for Electron BrowserWindow.
// Exposes only a minimal, whitelisted IPC bridge to renderer pages.
'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function onChannel(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('desktopAPI', Object.freeze({
  getInfo: () => ipcRenderer.invoke('desktop:get-info'),
  getServerUrl: () => ipcRenderer.invoke('desktop:get-server-url'),
  openExternal: (url) => ipcRenderer.invoke('desktop:open-external', String(url ?? '')),
  revealLocalFile: (filePath) => ipcRenderer.invoke('desktop:reveal-local-file', String(filePath ?? '')),
  openSessionsFolder: () => ipcRenderer.invoke('desktop:open-sessions-folder'),
  selectWorkspace: () => ipcRenderer.invoke('desktop:select-workspace'),
  pickFolder: (options) => ipcRenderer.invoke('desktop:pick-folder', options),
  restartServer: () => ipcRenderer.invoke('desktop:restart-server'),
  getLogs: () => ipcRenderer.invoke('desktop:get-logs'),

  // Desktop UX helpers (Tray, global shortcut, native notifications)
  notify: (payload) => ipcRenderer.invoke('desktop:notify', payload),
  getDesktopPrefs: () => ipcRenderer.invoke('desktop:get-prefs'),
  setDesktopPrefs: (patch) => ipcRenderer.invoke('desktop:set-prefs', patch),

  // In-app updater IPC bridge (GitHub Releases / Generic feed).
  getUpdaterState: () => ipcRenderer.invoke('desktop:updater-get-state'),
  saveUpdaterConfig: (patch) => ipcRenderer.invoke('desktop:updater-save-config', patch),
  checkForUpdates: () => ipcRenderer.invoke('desktop:updater-check'),
  downloadUpdate: () => ipcRenderer.invoke('desktop:updater-download'),
  installUpdate: () => ipcRenderer.invoke('desktop:updater-install'),

  // Push events emitted by main process while launcher.html waits for backend boot.
  onStatus: (callback) => onChannel('desktop:status', callback),
  onLog: (callback) => onChannel('desktop:log', callback),
  onServerError: (callback) => onChannel('desktop:server-error', callback),
  onServerReady: (callback) => onChannel('desktop:server-ready', callback),
  onUpdaterState: (callback) => onChannel('desktop:updater-state', callback),
  onWorkspaceOpened: (callback) => onChannel('desktop:workspace-opened', callback)
}));
