// main.js — the Electron main process.
//
// Every IPC handler here is a thin wrapper over src/core. No image logic lives
// in this file, so the app and the CLI can never drift apart.

const path = require('node:path');
const { app, BrowserWindow, dialog, ipcMain, shell, Notification } = require('electron');

const { describeImage } = require('../core/inspect');
const { processBatch } = require('../core/process-batch');
const { collectImageFiles } = require('../core/collect');
const { SUPPORTED_EXTENSIONS } = require('../core/formats');
const operations = require('../core/operations');
const { listManifests, describeManifest, undoManifest } = require('../core/rename-transaction');

let mainWindow = null;
let cancelRequested = false;

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 940,
    minHeight: 660,
    title: 'Photo Toolset',
    backgroundColor: '#1e1e1e',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true, // these are Electron 43 defaults; stated for clarity
      nodeIntegration: false,
      sandbox: true
    }
  });

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
}

app.whenReady().then(createWindow);

app.on('activate', () => {
  if (BrowserWindow.getAllWindows().length === 0) createWindow();
});

app.on('window-all-closed', () => app.quit());

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------

// `mode` is not decoration: the renderer uses it to decide whether to offer the
// in-place destination and whether the live preview means anything. Omitting it
// would leave the UI offering a border operation the core will refuse.
ipcMain.handle('list-operations', () =>
  operations.list().map((op) => ({
    id: op.id,
    label: op.label,
    description: op.description,
    runLabel: op.runLabel,
    mode: op.mode,
    // The renderer names this in the destination hint, so it cannot hardcode one
    // operation's folder. undefined for metadata operations, which write in place.
    outputFolder: op.outputFolder,
    // Present only on fixed-canvas operations. Its presence is what tells the
    // preview to draw a fixed frame rather than a plain border.
    frame: op.frame,
    params: op.params
  }))
);

ipcMain.handle('choose-files', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose images',
    buttonLabel: 'Add images',
    properties: ['openFile', 'multiSelections'],
    filters: [
      {
        name: 'Images',
        extensions: SUPPORTED_EXTENSIONS.map((ext) => ext.slice(1)) // 'jpg','jpeg',...
      }
    ]
  });
  return canceled ? [] : filePaths;
});

ipcMain.handle('choose-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose a folder of images',
    buttonLabel: 'Add folder',
    properties: ['openDirectory']
  });
  if (canceled) return [];
  // Expand to the supported images directly inside it (non-recursive).
  return collectImageFiles(filePaths);
});

ipcMain.handle('choose-output-folder', async () => {
  const { canceled, filePaths } = await dialog.showOpenDialog(mainWindow, {
    title: 'Choose an output folder',
    properties: ['openDirectory', 'createDirectory']
  });
  return canceled ? null : filePaths[0];
});

// Used by drag-and-drop, which may hand us folders as well as files.
ipcMain.handle('expand-paths', (_event, paths) => collectImageFiles(paths));

// Returns dimensions + a small preview. Errors are RETURNED, not thrown, so one
// unreadable file doesn't blow up the renderer.
ipcMain.handle('describe-image', async (_event, filePath) => {
  try {
    return { ok: true, image: await describeImage(filePath) };
  } catch (err) {
    return { ok: false, path: filePath, message: err.message };
  }
});

ipcMain.handle('cancel-batch', () => {
  cancelRequested = true;
});

/**
 * Plan a batch without touching anything. This is what backs the confirmation
 * panel: the user sees the real rename map and the real skip reasons, produced
 * by the same code that will do the work, not by a renderer-side guess.
 */
ipcMain.handle('plan-batch', async (_event, request) => {
  const operation = operations.get(request.operationId);
  if (!operation) throw new Error(`Unknown operation: ${request.operationId}`);

  return processBatch({
    operation,
    params: request.params,
    files: request.files,
    destination: request.destination,
    naming: request.naming || null,
    dryRun: true
  });
});

ipcMain.handle('run-batch', async (event, request) => {
  cancelRequested = false;

  const operation = operations.get(request.operationId);
  if (!operation) throw new Error(`Unknown operation: ${request.operationId}`);

  const summary = await processBatch({
    operation,
    params: request.params,
    files: request.files,
    destination: request.destination,
    naming: request.naming || null,
    overwrite: request.overwrite !== false,
    concurrency: 2,
    shouldCancel: () => cancelRequested,
    // Streamed per file. invoke() only resolves once, at the very end.
    onProgress: (update) => event.sender.send('batch-progress', update)
  });

  // Only interrupt with a system notification if the user has looked away.
  if (mainWindow && !mainWindow.isFocused() && Notification.isSupported()) {
    new Notification({
      title: 'Photo Toolset',
      body: `${summary.succeeded} saved, ${summary.skipped} skipped, ${summary.failed} failed.`
    }).show();
  }

  return summary;
});

// --- undo -------------------------------------------------------------------
// Renaming is the only thing this app does that it cannot simply be run again to
// fix, so the undo record is exposed to the UI rather than being CLI-only.

ipcMain.handle('list-renames', async () => {
  const manifests = await listManifests();
  const described = [];
  for (const manifestPath of manifests) {
    // A manifest we cannot parse is not a reason to show the user nothing.
    try {
      described.push(await describeManifest(manifestPath));
    } catch {
      /* skip */
    }
  }
  return described.reverse(); // newest first, which is what the UI offers
});

ipcMain.handle('undo-rename', (_event, manifestPath) => undoManifest(manifestPath));

ipcMain.handle('reveal-in-finder', (_event, target) => shell.showItemInFolder(target));
