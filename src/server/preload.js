'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('server', {
  state: () => ipcRenderer.invoke('server:state'),
  pick: current => ipcRenderer.invoke('server:pick', current),
  setRoot: root => ipcRenderer.invoke('server:root', root),
  onChanged: cb => ipcRenderer.on('server:changed', (_e, state) => cb(state)),
});
