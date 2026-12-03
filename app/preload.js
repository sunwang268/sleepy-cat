// Narrow bridge between the sandboxed renderer and the main process.
const { contextBridge, ipcRenderer } = require('electron');

function listen(channel, fn) { ipcRenderer.on(channel, (_event, value) => fn(value)); }

contextBridge.exposeInMainWorld('catAPI', {
  getInit: () => ipcRenderer.invoke('init'),
  sendRect: (rect) => ipcRenderer.send('cat-rect', rect),
  setDragging: (held) => ipcRenderer.send('dragging', held),
  onEnv: (fn) => listen('env', fn),
  onSettings: (fn) => listen('settings', fn),
  onCursor: (fn) => listen('cursor', fn),
  onCommand: (fn) => listen('command', fn)
});
