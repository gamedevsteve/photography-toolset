// preload.js — the entire renderer <-> main contract.
//
// Runs sandboxed: require('electron') is allowed here, nothing else is. The
// renderer gets exactly the functions below on window.api and nothing more.

const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('api', {
  // --- request / response ---------------------------------------------------
  listOperations: () => ipcRenderer.invoke('list-operations'),
  chooseFiles: () => ipcRenderer.invoke('choose-files'),
  chooseFolder: () => ipcRenderer.invoke('choose-folder'),
  chooseOutputFolder: () => ipcRenderer.invoke('choose-output-folder'),
  expandPaths: (paths) => ipcRenderer.invoke('expand-paths', paths),
  describeImage: (filePath) => ipcRenderer.invoke('describe-image', filePath),
  planBatch: (request) => ipcRenderer.invoke('plan-batch', request),
  runBatch: (request) => ipcRenderer.invoke('run-batch', request),
  cancelBatch: () => ipcRenderer.invoke('cancel-batch'),
  listRenames: () => ipcRenderer.invoke('list-renames'),
  undoRename: (manifestPath) => ipcRenderer.invoke('undo-rename', manifestPath),
  revealInFinder: (target) => ipcRenderer.invoke('reveal-in-finder', target),

  // Electron 32 removed File.path, so this is now the only supported way to get
  // a real filesystem path out of a drag-and-drop event.
  getPathForFile: (file) => webUtils.getPathForFile(file),

  // --- main -> renderer stream ---------------------------------------------
  onProgress: (callback) => {
    const handler = (_event, payload) => callback(payload);
    ipcRenderer.on('batch-progress', handler);
    return () => ipcRenderer.off('batch-progress', handler); // unsubscribe
  }
});
