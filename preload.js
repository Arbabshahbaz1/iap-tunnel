'use strict';
const { contextBridge, ipcRenderer } = require('electron');
const call = (ch) => (...a) => ipcRenderer.invoke(ch, ...a);
contextBridge.exposeInMainWorld('api', {
  init: call('init'),
  saveTunnel: call('tunnel:save'),
  deleteTunnel: call('tunnel:delete'),
  start: call('tunnel:start'),
  stop: call('tunnel:stop'),
  startGroup: call('group:start'),
  stopGroup: call('group:stop'),
  stopAll: call('all:stop'),
  log: call('tunnel:log'),
  strings: call('tunnel:strings'),
  copy: call('clipboard'),
  saveSettings: call('settings:save'),
  openLogs: call('logs:open'),
  exportConfig: call('config:export'),
  importConfig: call('config:import'),
  preflight: call('preflight'),
  login: call('login'),
  projects: call('gcp:projects'),
  instances: call('gcp:instances'),
  openClient: call('tunnel:openClient'),
  audit: call('audit:tail'),
  openAudit: call('audit:open'),
  exportAudit: call('audit:export'),
  onState: (cb) => ipcRenderer.on('state', (_e, s) => cb(s)),
});
