// electron/preload.cjs
const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('api', {
  getScript: (name) => ipcRenderer.invoke('script:get', name),

  secretStatus: () => ipcRenderer.invoke('secret:status'),
  secretSet: (v) => ipcRenderer.invoke('secret:set', v),
  chat: (messages, model) => ipcRenderer.invoke('zhihu:chat', { messages, model }),
  globalSearch: (query, count) => ipcRenderer.invoke('zhihu:globalSearch', { query, count }),

  cacheGet: (id) => ipcRenderer.invoke('cache:get', id),
  cacheSet: (id, data) => ipcRenderer.invoke('cache:set', { id, data }),

  historyAdd: (item) => ipcRenderer.invoke('history:add', item),
  historyList: () => ipcRenderer.invoke('history:list'),

  likesAdd: (item) => ipcRenderer.invoke('likes:add', item),
  likesList: () => ipcRenderer.invoke('likes:list'),
});
