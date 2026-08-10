// paths.js — where does the result go, and when do we refuse?

const path = require('node:path');

// Every folder this tool writes into, from any operation.
//
// This list IS the recursion guard, so it must stay complete: a folder that an
// operation writes to but that is missing here would get re-processed on the
// next run over the parent. operations/index.js asserts every registered
// operation's outputFolder appears here, so the two cannot drift.
const OUTPUT_FOLDER_NAMES = ['standard-borders', 'instagram-posts', 'instagram-stories'];

// Guard against re-processing our own output. Checks EVERY path segment, so
// ~/Pictures/standard-borders/2024/a.jpg is caught too. Returns the folder name
// that matched so the caller can say which one, or null.
function outputFolderContaining(filePath) {
  const segments = path.dirname(path.resolve(filePath)).split(path.sep);
  return OUTPUT_FOLDER_NAMES.find((name) => segments.includes(name)) || null;
}

/**
 * destination is one of:
 *   { mode: 'beside-source' }                  <- the default
 *   { mode: 'single-folder', folder: '/...' }
 *   { mode: 'in-place' }                       <- edits the originals
 *
 * 'in-place' exists for metadata operations, which rewrite a file's tags without
 * decoding its pixels. process-batch.js refuses to combine it with a 'pixels'
 * operation; that check lives there because it needs the operation, not the path.
 *
 * takenPaths is a Set shared across one batch. In single-folder mode two source
 * files can share a basename (trip1/a.jpg and trip2/a.jpg); the second gets
 * "a (2).jpg" instead of silently clobbering the first.
 *
 * Note this only handles collisions WITHIN a single run. Re-running over an
 * existing output deliberately overwrites, because the output folder is derived
 * output and retrying at a new percentage should replace, not accumulate.
 *
 * options:
 *   folderName  the operation's own output folder, for 'beside-source'
 *   extension   force this extension instead of keeping the input's
 *
 * The forced extension has to be applied HERE, before collision checking, not
 * bolted on afterwards. An operation that turns everything into JPEG makes
 * a.tif and a.png collide, and they must resolve to a.jpg and "a (2).jpg". Doing
 * it later would produce two files both named a.jpg, one silently overwriting
 * the other.
 */
function resolveOutputPath(inputPath, destination, takenPaths, options = {}) {
  // The fallback only catches metadata operations, which declare no folder
  // because they normally write in place. Every pixel operation sets its own.
  const { folderName = OUTPUT_FOLDER_NAMES[0], extension = null } = options;
  // In place means exactly that: same directory, same name, same inode where the
  // format allows. There is nothing to resolve and no collision to dodge.
  if (destination.mode === 'in-place') {
    const resolved = path.resolve(inputPath);
    if (takenPaths.has(resolved)) {
      // The same file listed twice would be tagged twice. Harmless for a
      // metadata write, but it would double-count in the summary and confuse
      // the rename plan, so treat it as the collection bug it is.
      throw new Error('This file appears twice in the batch.');
    }
    takenPaths.add(resolved);
    return { outputDir: path.dirname(inputPath), outputPath: inputPath };
  }

  const dir =
    destination.mode === 'single-folder'
      ? destination.folder
      : path.join(path.dirname(inputPath), folderName);

  const inputExt = path.extname(inputPath);
  const base = path.basename(inputPath, inputExt);
  const ext = extension || inputExt;

  let candidate = path.join(dir, base + ext);
  let n = 2;
  while (takenPaths.has(candidate)) {
    candidate = path.join(dir, `${base} (${n})${ext}`);
    n++;
  }
  takenPaths.add(candidate);

  // Never let sharp read and write the same file.
  if (path.resolve(candidate) === path.resolve(inputPath)) {
    throw new Error('Output path is the same as the input file.');
  }

  return { outputDir: dir, outputPath: candidate };
}

module.exports = { OUTPUT_FOLDER_NAMES, outputFolderContaining, resolveOutputPath };
