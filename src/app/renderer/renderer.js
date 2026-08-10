// renderer.js — all the UI.
//
// Two things here are load-bearing:
//
// 1. Dragging the border slider does NOT talk to sharp or send any IPC. It is
//    pure CSS arithmetic via the shared geometry module, so the preview updates
//    instantly and always agrees with the real output.
//
// 2. Nothing in this file decides whether an operation is safe. The controls are
//    generated from the operation schema and the `in place` option is hidden for
//    operations that re-encode, but core refuses that combination independently.
//    A renderer-only check is not a check — the CLI calls the same core directly.

const geometry = window.PhotoToolsetGeometry;

const state = {
  operations: [],
  operationId: null,
  params: {}, // e.g. { percent: 7 } or { photographer: 'Steve Smith', … }
  images: new Map(), // path -> describeImage() result
  order: [], // paths, in the order they were added
  failed: new Map(), // path -> message, for files we couldn't read
  selectedPath: null, // which image the preview is showing

  // Destination is kept as its parts, not as the object core wants, so that
  // switching radios back and forth doesn't lose an already-chosen folder.
  destinationMode: 'beside-source',
  outputFolder: null,

  renameEnabled: false,
  renameBase: '',
  renameStart: 1,

  running: false,
  // The dry run the user is currently being asked to approve.
  pendingPlan: null
};

const el = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// Startup
// ---------------------------------------------------------------------------

async function init() {
  state.operations = await window.api.listOperations();
  state.operationId = state.operations[0].id;

  const select = el('operation');
  for (const op of state.operations) {
    const option = document.createElement('option');
    option.value = op.id;
    option.textContent = op.label;
    select.appendChild(option);
  }
  select.value = state.operationId;
  select.addEventListener('change', () => {
    state.operationId = select.value;
    buildParamControls();
    applyOperationToUi();
    redrawPreview();
  });

  buildParamControls();
  applyOperationToUi();
  wireButtons();
  wireDragAndDrop();

  window.api.onProgress(handleProgress);
  window.addEventListener('resize', redrawPreview);

  refreshUndoList();
}

function currentOperation() {
  return state.operations.find((op) => op.id === state.operationId);
}

/** The destination in the shape core expects. */
function destination() {
  if (state.destinationMode === 'single-folder') {
    return { mode: 'single-folder', folder: state.outputFolder };
  }
  return { mode: state.destinationMode };
}

/** The naming request, or null. Core validates the base name; this only asks. */
function naming() {
  if (state.destinationMode !== 'in-place') return null;
  if (!state.renameEnabled || !state.renameBase.trim()) return null;
  return { base: state.renameBase, start: state.renameStart };
}

/**
 * Show only what the selected operation can actually do.
 *
 * Writing over the originals is offered for metadata operations alone. Leaving
 * it selected while switching to a pixel operation would hand core a request it
 * is bound to refuse, so the selection is reset rather than merely hidden.
 */
function applyOperationToUi() {
  const operation = currentOperation();
  const allowsInPlace = operation.mode === 'metadata';

  el('run').textContent = operation.runLabel || `Run ${operation.label}`;
  el('in-place-choice').hidden = !allowsInPlace;

  // Name the folder this operation actually writes to. A metadata operation has
  // none, and normally writes in place, so fall back to the shared default that
  // paths.js would use.
  el('output-folder-name').textContent = operation.outputFolder || 'standard-borders';

  if (!allowsInPlace && state.destinationMode === 'in-place') {
    state.destinationMode = 'beside-source';
    document.querySelector('input[name="destination"][value="beside-source"]').checked = true;
  }

  applyDestinationToUi();
}

function applyDestinationToUi() {
  const inPlace = state.destinationMode === 'in-place';
  el('folder-row').hidden = state.destinationMode !== 'single-folder';
  el('rename-group').hidden = !inPlace;
  el('rename-fields').hidden = !state.renameEnabled;
  hideConfirm();
  updateRunButton();
}

// ---------------------------------------------------------------------------
// Controls generated from the operation's `params` schema
// ---------------------------------------------------------------------------

/**
 * One control per declared param, chosen by the param's TYPE.
 *
 * Building a slider for everything — which is what this did when 'border' was
 * the only operation and its one param was numeric — turns each of the eight
 * text fields on the tag operation into a numeric control that stores NaN, and
 * NaN is then written into the file. Same class of bug the CLI had with Number
 * coercion; same fix.
 */
function buildParamControls() {
  const operation = currentOperation();
  el('operation-hint').textContent = operation.description;

  const container = el('params');
  container.innerHTML = '';
  state.params = {};

  for (const param of operation.params) {
    state.params[param.name] = param.default;

    const label = document.createElement('label');
    label.textContent = param.label;
    label.htmlFor = `param-${param.name}`;
    container.appendChild(label);

    container.appendChild(
      param.type === 'number' ? buildNumberControl(param) : buildTextControl(param)
    );
  }
}

function buildNumberControl(param) {
  const row = document.createElement('div');
  row.className = 'slider-row';

  const slider = document.createElement('input');
  slider.type = 'range';
  slider.id = `param-${param.name}`;
  Object.assign(slider, {
    min: param.min,
    max: param.max,
    step: param.step,
    value: param.default
  });

  const number = document.createElement('input');
  number.type = 'number';
  Object.assign(number, {
    min: param.min,
    max: param.max,
    step: param.step,
    value: param.default
  });

  // Keep the two inputs in sync; both redraw immediately.
  const apply = (raw) => {
    const value = clamp(Number(raw), param.min, param.max);
    state.params[param.name] = value;
    slider.value = value;
    number.value = value;
    redrawPreview();
  };

  slider.addEventListener('input', (e) => apply(e.target.value));
  number.addEventListener('input', (e) => apply(e.target.value));

  row.append(slider, number);
  return row;
}

function buildTextControl(param) {
  const input = document.createElement('input');
  // A date param gets a real date picker, which hands back YYYY-MM-DD — exactly
  // the string format core wants. It is never turned into a Date object: doing
  // so reinterprets it as UTC midnight and shifts the day backwards in any
  // timezone west of Greenwich.
  input.type = param.type === 'date' ? 'date' : 'text';
  input.id = `param-${param.name}`;
  input.className = 'text-input';
  input.placeholder = param.placeholder || '';
  input.spellcheck = false;
  input.value = param.default;

  input.addEventListener('input', (e) => {
    state.params[param.name] = e.target.value;
    hideConfirm(); // the plan the user was shown is now out of date
    redrawPreview();
  });

  return input;
}

function clamp(value, min, max) {
  if (Number.isNaN(value)) return min;
  return Math.min(max, Math.max(min, value));
}

// ---------------------------------------------------------------------------
// Buttons
// ---------------------------------------------------------------------------

function wireButtons() {
  el('choose-files').addEventListener('click', async () => {
    addPaths(await window.api.chooseFiles());
  });

  el('choose-folder').addEventListener('click', async () => {
    addPaths(await window.api.chooseFolder());
  });

  el('clear-files').addEventListener('click', clearFiles);

  for (const radio of document.querySelectorAll('input[name="destination"]')) {
    radio.addEventListener('change', () => {
      if (!radio.checked) return;
      state.destinationMode = radio.value;
      applyDestinationToUi();
    });
  }

  el('choose-output').addEventListener('click', async () => {
    const folder = await window.api.chooseOutputFolder();
    if (!folder) return;
    state.outputFolder = folder;
    el('output-folder').textContent = folder;
    updateRunButton();
  });

  el('rename-enabled').addEventListener('change', (e) => {
    state.renameEnabled = e.target.checked;
    el('rename-fields').hidden = !state.renameEnabled;
    hideConfirm();
    redrawPreview();
    updateRunButton();
  });

  el('rename-base').addEventListener('input', (e) => {
    state.renameBase = e.target.value;
    hideConfirm();
    redrawPreview();
    updateRunButton();
  });

  el('rename-start').addEventListener('input', (e) => {
    const value = Math.floor(Number(e.target.value));
    state.renameStart = Number.isFinite(value) && value > 0 ? value : 1;
    hideConfirm();
    redrawPreview();
  });

  el('run').addEventListener('click', startRun);
  el('cancel').addEventListener('click', () => window.api.cancelBatch());
  el('confirm-cancel').addEventListener('click', hideConfirm);
  el('confirm-go').addEventListener('click', () => {
    hideConfirm();
    doRun();
  });
}

function clearFiles() {
  state.images.clear();
  state.failed.clear();
  state.order = [];
  state.selectedPath = null;
  renderFileList();
  redrawPreview();
}

// ---------------------------------------------------------------------------
// Adding images
// ---------------------------------------------------------------------------

async function addPaths(paths) {
  if (!paths || paths.length === 0) return;

  for (const filePath of paths) {
    if (state.images.has(filePath) || state.failed.has(filePath)) continue;

    const result = await window.api.describeImage(filePath);
    if (result.ok) {
      state.images.set(filePath, result.image);
      state.order.push(filePath);
      if (!state.selectedPath) state.selectedPath = filePath;
    } else {
      state.failed.set(filePath, result.message);
      state.order.push(filePath);
    }
    renderFileList();
    redrawPreview();
  }
}

function renderFileList() {
  const list = el('file-list');
  list.innerHTML = '';

  for (const filePath of state.order) {
    const image = state.images.get(filePath);
    const item = document.createElement('li');
    item.textContent = image ? image.name : basename(filePath);
    item.title = state.failed.get(filePath) || filePath;
    if (!image) item.classList.add('failed');
    if (filePath === state.selectedPath) item.classList.add('selected');

    item.addEventListener('click', () => {
      if (!state.images.has(filePath)) return;
      state.selectedPath = filePath;
      renderFileList();
      redrawPreview();
    });

    list.appendChild(item);
  }

  const usable = state.images.size;
  const broken = state.failed.size;
  el('file-count').textContent =
    usable === 0 && broken === 0
      ? 'Nothing selected'
      : `${usable} image${usable === 1 ? '' : 's'}` +
        (broken ? ` · ${broken} unreadable` : '');
  el('clear-files').hidden = state.order.length === 0;

  updateRunButton();
}

function updateRunButton() {
  const needsFolder = state.destinationMode === 'single-folder' && !state.outputFolder;
  const needsName =
    state.destinationMode === 'in-place' && state.renameEnabled && !state.renameBase.trim();
  el('run').disabled =
    state.running || state.images.size === 0 || needsFolder || needsName;
}

// ---------------------------------------------------------------------------
// Live preview — pure arithmetic, no IPC
// ---------------------------------------------------------------------------

function redrawPreview() {
  const image = state.images.get(state.selectedPath);
  const frame = el('frame');
  const emptyState = el('empty-state');

  if (!image) {
    frame.style.display = 'none';
    emptyState.style.display = 'block';
    el('preview-caption').textContent = '';
    return;
  }

  frame.style.display = 'block';
  emptyState.style.display = 'none';

  const pane = el('preview-pane');
  const PADDING = 28; // breathing room so the frame never touches the pane edge

  // A metadata operation changes no pixels, so there is nothing to preview but
  // the photo itself. Feeding it the border geometry would draw a frame that
  // will never exist. percent 0 lays the image out with no padding at all.
  const operation = currentOperation();
  const changesPixels = operation.mode === 'pixels';

  const common = {
    paneWidth: pane.clientWidth - PADDING * 2,
    paneHeight: pane.clientHeight - PADDING * 2,
    // DISPLAY dimensions, so a rotated photo previews the right way up. For the
    // fixed-canvas operations this is also what the real run plans against,
    // because they auto-orient first.
    displayWidth: image.displayWidth,
    displayHeight: image.displayHeight,
    percent: changesPixels ? state.params.percent : 0
  };

  // Dispatch on the operation's own shape rather than on its id, so a third
  // fixed-canvas size would need no change here.
  const layout = operation.frame
    ? geometry.layoutFramePreview({ ...common, frame: operation.frame })
    : geometry.layoutPreview(common);

  frame.style.width = `${layout.frameWidth}px`;
  frame.style.height = `${layout.frameHeight}px`;
  // Per-side: a fixed canvas pads unevenly, with the letterbox falling on
  // whichever axis has room to spare.
  frame.style.padding =
    `${layout.pad.top}px ${layout.pad.right}px ${layout.pad.bottom}px ${layout.pad.left}px`;

  const img = el('preview-img');
  if (img.src !== image.previewDataUrl) img.src = image.previewDataUrl;
  img.style.width = `${layout.imageWidth}px`;
  img.style.height = `${layout.imageHeight}px`;

  const size = `${image.displayWidth}\u00d7${image.displayHeight}`;
  el('preview-caption').textContent = changesPixels
    ? `${image.name} — ${size} → ${layout.outputWidth}\u00d7${layout.outputHeight}px, ` +
      `border ${layout.borderPx}px`
    : `${image.name} — ${size}, pixels unchanged`;
}

// ---------------------------------------------------------------------------
// Running the batch
// ---------------------------------------------------------------------------

/**
 * Writing to the originals is not undoable by re-running the tool, so it never
 * happens straight off the button. Core produces a real dry run, the user reads
 * it, and only then does anything move.
 */
async function startRun() {
  if (state.destinationMode !== 'in-place') {
    doRun();
    return;
  }

  el('summary').hidden = true;
  try {
    const plan = await window.api.planBatch({
      operationId: state.operationId,
      params: state.params,
      files: [...state.images.keys()],
      destination: destination(),
      naming: naming()
    });
    showConfirm(plan);
  } catch (err) {
    showError(err.message);
  }
}

async function doRun() {
  const wasInPlace = state.destinationMode === 'in-place';

  state.running = true;
  updateRunButton();

  el('summary').hidden = true;
  el('progress').hidden = false;
  el('cancel').hidden = false;
  el('progress-fill').style.width = '0%';
  el('progress-text').textContent = 'Starting…';

  try {
    const summary = await window.api.runBatch({
      operationId: state.operationId,
      params: state.params,
      files: [...state.images.keys()],
      destination: destination(),
      naming: naming(),
      overwrite: true
    });
    showSummary(summary, wasInPlace);
  } catch (err) {
    showError(err.message);
  } finally {
    state.running = false;
    el('cancel').hidden = true;
    el('progress').hidden = true;
    updateRunButton();
    refreshUndoList();
  }
}

function handleProgress(update) {
  const percent = Math.round((update.completed / update.total) * 100);
  el('progress-fill').style.width = `${percent}%`;
  el('progress-text').textContent = `${update.completed} of ${update.total} — ${basename(
    update.inputPath
  )}`;
}

// ---------------------------------------------------------------------------
// Confirmation
// ---------------------------------------------------------------------------

function hideConfirm() {
  state.pendingPlan = null;
  el('confirm-panel').hidden = true;
}

function showConfirm(plan) {
  state.pendingPlan = plan;

  const body = el('confirm-body');
  body.innerHTML = '';

  // The rename map, straight from core's plan rather than recomputed here.
  const renames = plan.jobs.filter((job) => job.status === 'planned' && job.willRename);

  el('confirm-title').textContent =
    `Write to ${plan.planned} original file${plan.planned === 1 ? '' : 's'}?`;
  el('confirm-go').textContent = renames.length ? 'Write and rename' : 'Write to originals';

  body.appendChild(
    note('These files are edited where they sit. There is no copy to fall back on.')
  );

  // What is actually going into the files.
  const fields = currentOperation()
    .params.filter((param) => String(state.params[param.name] ?? '').trim() !== '')
    .map((param) => `${param.label}: ${state.params[param.name]}`);
  if (fields.length) body.appendChild(bulletList(fields));

  if (renames.length) {
    body.appendChild(heading('Renaming'));
    body.appendChild(
      bulletList(renames.map((job) => `${basename(job.inputPath)} → ${job.plannedName}`))
    );
  }

  const problems = plan.jobs.filter((job) => job.status !== 'planned');
  if (problems.length) {
    body.appendChild(heading('Left alone'));
    body.appendChild(
      bulletList(problems.map((job) => `${basename(job.inputPath)} — ${job.message}`), 'warn')
    );
  }

  el('confirm-panel').hidden = false;
  el('confirm-panel').scrollIntoView({ block: 'nearest' });
}

// ---------------------------------------------------------------------------
// Results
// ---------------------------------------------------------------------------

function showError(message) {
  const box = el('summary');
  box.hidden = false;
  box.innerHTML = '';
  const line = document.createElement('p');
  line.className = 'counts err';
  line.textContent = `Failed: ${message}`;
  box.appendChild(line);
}

function showSummary(summary, wasInPlace) {
  const box = el('summary');
  box.hidden = false;
  box.innerHTML = '';

  const cls = summary.failed > 0 ? 'err' : summary.skipped > 0 ? 'warn' : 'ok';
  const counts = document.createElement('p');
  counts.className = `counts ${cls}`;
  counts.textContent =
    `${summary.succeeded} saved · ${summary.skipped} skipped · ${summary.failed} failed`;
  box.appendChild(counts);

  if (summary.renamed && summary.renamed.length) {
    box.appendChild(note(`Renamed ${summary.renamed.length} file(s).`));
  }
  // A rename failure is reported separately from the per-file counts: the tags
  // were written even though the names were not changed.
  if (summary.renameError) {
    const line = document.createElement('p');
    line.className = 'counts err';
    line.textContent = `Rename failed: ${summary.renameError}`;
    box.appendChild(line);
  }

  const problems = summary.jobs.filter((job) => job.status !== 'ok');
  if (problems.length > 0) {
    const list = document.createElement('ul');
    for (const job of problems) {
      const item = document.createElement('li');
      item.className = job.status === 'error' ? 'err' : 'warn';
      item.textContent = `${basename(job.inputPath)} — ${job.message}`;
      item.title = item.textContent;
      list.appendChild(item);
    }
    box.appendChild(list);
  }

  // Offer a shortcut to the results. finalPath, not outputPath: after a rename
  // the file is no longer at the path it was written to, and revealing a name
  // that no longer exists just opens the folder with nothing selected.
  const firstSaved = summary.jobs.find((job) => job.status === 'ok');
  if (firstSaved) {
    const button = document.createElement('button');
    button.textContent = 'Reveal in Finder';
    const target = firstSaved.finalPath || firstSaved.outputPath;
    button.addEventListener('click', () => window.api.revealInFinder(target));
    box.appendChild(button);
  }

  // The cached dimensions and previews describe files that have just been
  // rewritten, and after a rename the paths themselves are stale. Keeping them
  // on screen would invite a second run against names that no longer exist.
  if (wasInPlace && summary.succeeded > 0) {
    clearFiles();
    box.appendChild(note('The list was cleared — those files have been edited.'));
  }
}

// ---------------------------------------------------------------------------
// Undo
// ---------------------------------------------------------------------------

async function refreshUndoList() {
  let renames = [];
  try {
    renames = await window.api.listRenames();
  } catch {
    /* nothing undoable is not an error worth showing */
  }

  const list = el('undo-list');
  list.innerHTML = '';
  el('undo-group').hidden = renames.length === 0;

  for (const rename of renames.slice(0, 5)) {
    const item = document.createElement('li');

    const text = document.createElement('span');
    const sample = rename.entries[0];
    text.textContent =
      `${rename.count} file${rename.count === 1 ? '' : 's'}` +
      (rename.completed ? '' : ' (interrupted)') +
      (sample ? ` · ${sample.from} → ${sample.to}` : '');
    text.title = rename.name;
    item.appendChild(text);

    const button = document.createElement('button');
    button.className = 'link';
    button.textContent = 'Put back';
    button.addEventListener('click', async () => {
      button.disabled = true;
      const result = await window.api.undoRename(rename.path);
      const box = el('summary');
      box.hidden = false;
      box.innerHTML = '';
      const line = document.createElement('p');
      line.className = `counts ${result.failures.length ? 'err' : 'ok'}`;
      line.textContent = `Restored ${result.restored.length} file(s).`;
      box.appendChild(line);
      if (result.failures.length) box.appendChild(bulletList(result.failures, 'err'));
      refreshUndoList();
    });
    item.appendChild(button);

    list.appendChild(item);
  }
}

// ---------------------------------------------------------------------------
// Small DOM helpers. textContent throughout, so user-supplied names and
// metadata values can never be interpreted as markup.
// ---------------------------------------------------------------------------

function note(text) {
  const p = document.createElement('p');
  p.className = 'hint';
  p.textContent = text;
  return p;
}

function heading(text) {
  const h = document.createElement('p');
  h.className = 'sub';
  h.textContent = text;
  return h;
}

function bulletList(lines, className) {
  const list = document.createElement('ul');
  for (const line of lines) {
    const item = document.createElement('li');
    if (className) item.className = className;
    item.textContent = line;
    item.title = line;
    list.appendChild(item);
  }
  return list;
}

// ---------------------------------------------------------------------------
// Drag & drop
// ---------------------------------------------------------------------------

function wireDragAndDrop() {
  let depth = 0;

  window.addEventListener('dragenter', (e) => {
    e.preventDefault();
    depth++;
    document.body.classList.add('dragging');
  });

  window.addEventListener('dragover', (e) => e.preventDefault());

  window.addEventListener('dragleave', (e) => {
    e.preventDefault();
    if (--depth <= 0) {
      depth = 0;
      document.body.classList.remove('dragging');
    }
  });

  window.addEventListener('drop', async (e) => {
    e.preventDefault();
    depth = 0;
    document.body.classList.remove('dragging');

    // Electron 32 removed File.path; getPathForFile is the supported route.
    const paths = [...e.dataTransfer.files].map((file) => window.api.getPathForFile(file));

    // Folders arrive as paths too, so expand them in the main process.
    addPaths(await window.api.expandPaths(paths));
  });
}

// ---------------------------------------------------------------------------

function basename(filePath) {
  return filePath ? filePath.split('/').pop() : '';
}

init();
