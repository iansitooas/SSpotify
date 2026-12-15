const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('soundVault', {
  getLibrary: () => ipcRenderer.invoke('library:get'),
  setTitleBarOverlay: (opts) => ipcRenderer.invoke('window:setTitleBarOverlay', opts),
  analyzeSource: (queryOrUrl) => ipcRenderer.invoke('source:analyze', queryOrUrl),
  startDownload: (payload) => ipcRenderer.invoke('download:start', payload),
  cancelDownload: () => ipcRenderer.invoke('download:cancel'),
  createPlaylist: (data) => ipcRenderer.invoke('playlist:create', data),
  setPlaylistCover: (data) => ipcRenderer.invoke('playlist:setCover', data),
  exportPlaylistCode: (playlistId) => ipcRenderer.invoke('playlist:exportCode', playlistId),
  deletePlaylist: (playlistId) => ipcRenderer.invoke('playlist:delete', playlistId),
  toggleTrackInPlaylist: (data) => ipcRenderer.invoke('playlist:toggleTrack', data),
  deleteTrack: (data) => ipcRenderer.invoke('track:delete', data),
  reorderPlaylistTracks: (data) => ipcRenderer.invoke('playlist:reorderTracks', data),
  reorderLibraryTracks: (data) => ipcRenderer.invoke('library:reorderTracks', data),
  pickImageFile: (prefix) => ipcRenderer.invoke('image:pickFile', prefix),
  updateProfile: (data) => ipcRenderer.invoke('profile:update', data),
  publishJamEvent: (data) => ipcRenderer.invoke('jam:publish', data),
  getUpdaterInfo: () => ipcRenderer.invoke('updater:getInfo'),
  saveUpdaterConfig: (data) => ipcRenderer.invoke('updater:saveConfig', data),
  checkForUpdates: () => ipcRenderer.invoke('updater:check'),
  applyUpdate: () => ipcRenderer.invoke('updater:apply'),
  restartApp: () => ipcRenderer.invoke('updater:restartApp'),
  pushUpdateToGithub: (data) => ipcRenderer.invoke('updater:pushToGithub', data),
  openDownloadsFolder: () => ipcRenderer.invoke('folder:openDownloads'),
  showInExplorer: (filePath) => ipcRenderer.invoke('folder:showInExplorer', filePath),
  importLocalMp3s: () => ipcRenderer.invoke('folder:importLocalMp3s'),
  resolveStreamUrl: (track, opts) => ipcRenderer.invoke('stream:resolve', track, opts),
  getCacheStats: () => ipcRenderer.invoke('cache:getStats'),
  setCacheLimit: (limitMb) => ipcRenderer.invoke('cache:setLimit', limitMb),
  clearStreamCache: () => ipcRenderer.invoke('cache:clear'),
  addStreamTrackToPlaylist: (data) => ipcRenderer.invoke('playlist:addStreamTrack', data),
  getRecommendations: (data) => ipcRenderer.invoke('recommend:get', data),
  fetchLyrics: (data) => ipcRenderer.invoke('lyrics:fetch', data),
  onDownloadProgress: (callback) => {
    const handler = (_event, data) => callback(data);
    ipcRenderer.on('download:progress', handler);
    return () => ipcRenderer.removeListener('download:progress', handler);
  },
  onMediaKey: (callback) => {
    const handler = (_event, action) => callback(action);
    ipcRenderer.on('media:key', handler);
    return () => ipcRenderer.removeListener('media:key', handler);
  },
  getMobileInfo: () => ipcRenderer.invoke('mobile:getInfo'),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  updatePresence: (data) => ipcRenderer.invoke('presence:update', data)
});
