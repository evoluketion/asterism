'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const on = channel => cb => {
  const listener = (_e, ...args) => cb(...args);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};

contextBridge.exposeInMainWorld('asterism', {
  platform: process.platform,
  init: () => ipcRenderer.invoke('app:init'),
  createPane: opts => ipcRenderer.invoke('pane:create', opts),
  write: (id, data) => ipcRenderer.send('pane:write', id, data),
  resize: (id, cols, rows) => ipcRenderer.send('pane:resize', id, cols, rows),
  kill: id => ipcRenderer.send('pane:kill', id),
  rename: (id, name) => ipcRenderer.send('pane:rename', id, name),
  relaunchClaude: id => ipcRenderer.invoke('pane:claude', id),
  diff: id => ipcRenderer.invoke('pane:diff', id),
  prs: (id, scope) => ipcRenderer.invoke('pane:prs', id, scope),
  prDiff: (id, number) => ipcRenderer.invoke('pane:prdiff', id, number),
  landPr: (id, number, headOid) => ipcRenderer.invoke('pane:land', id, number, headOid),
  setOrder: ids => ipcRenderer.send('layout:order', ids),
  setWaiting: (count, title, flash) => ipcRenderer.send('app:waiting', count, title, flash),
  notify: (paneId, title, body) => ipcRenderer.send('app:notify', paneId, title, body),
  pickDir: start => ipcRenderer.invoke('dialog:dir', start),
  saveSettings: patch => ipcRenderer.invoke('settings:save', patch),
  saveProject: p => ipcRenderer.invoke('project:save', p),
  deleteProject: id => ipcRenderer.invoke('project:delete', id),
  saveSession: (ws, projectId) => ipcRenderer.send('session:save', ws, projectId),
  completePane: (id, projectId) => ipcRenderer.invoke('archive:complete', id, projectId),
  parkPane: (id, projectId) => ipcRenderer.invoke('archive:park', id, projectId),
  removeArchived: entryId => ipcRenderer.invoke('archive:remove', entryId),
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  clipboardWrite: text => ipcRenderer.send('clipboard:write', text),
  openExternal: url => ipcRenderer.send('open:external', url),
  browserLoad: (guestId, url) => ipcRenderer.invoke('browser:load', guestId, url),
  openDir: id => ipcRenderer.send('open:dir', id),
  screenReply: (reqId, text) => ipcRenderer.send('screen:reply', reqId, text),
  sync: {
    ...Object.fromEntries(['state', 'machines', 'connect', 'projects', 'enable', 'disable', 'now', 'resolve', 'resolveNote', 'history', 'restore']
      .map(name => [name, (...args) => ipcRenderer.invoke(`sync:${name}`, ...args)])),
    activate: projectId => ipcRenderer.send('sync:activate', projectId),
    closed: (projectId, sessionId) => ipcRenderer.send('sync:closed', projectId, sessionId),
    onState: on('sync:state'),
  },
  onData: on('pane:data'),
  onStatus: on('pane:status'),
  onExit: on('pane:exit'),
  onScreenRequest: on('screen:request'),
  onFocusPane: on('pane:focus'),
  onArchiveChanged: on('archive:changed'),
  onHotkey: on('app:hotkey'),
});
