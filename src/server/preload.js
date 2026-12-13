'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('server', {
  state: () => ipcRenderer.invoke('server:state'),
  pick: current => ipcRenderer.invoke('server:pick', current),
  setRoot: root => ipcRenderer.invoke('server:root', root),
  setTray: on => ipcRenderer.invoke('server:tray', on),
  quit: () => ipcRenderer.invoke('server:quit'),
  onChanged: cb => ipcRenderer.on('server:changed', (_e, state) => cb(state)),
});
