// collect.js — turn whatever the user threw at us into a list of image files.
//
// The app (file picker, folder picker, drag-and-drop) and the CLI (shell globs,
// or a folder argument) all funnel through here so they behave identically.

const fs = require('node:fs/promises');
const path = require('node:path');

const { isSupported } = require('./formats');

// Numbering is assigned by position in this list, so the order has to be the
// same every time or the preview the user approved would not match the run.
// readdir returns directory order, which is neither sorted nor stable.
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'variant' });

// Apple's photo libraries are opaque bundles: a folder full of originals plus a
// SQLite database that indexes them. Editing the files behind Photos' back
// corrupts the library. It looks like an ordinary folder in every file dialog,
// which is exactly why this has to be refused rather than trusted to the user.
function isInsidePhotoLibrary(filePath) {
  return path
    .resolve(filePath)
    .split(path.sep)
    .some((segment) => segment.endsWith('.photoslibrary') || segment.endsWith('.photolibrary'));
}

/**
 * Expand a mixed list of file and folder paths into a de-duplicated list of
 * image files.
 *
 * Folders are read NON-recursively, and a folder's own standard-borders/
 * subfolder is never descended into. Individual files are passed through even
 * if unsupported, so the batch can report them as skipped by name rather than
 * silently dropping them.
 */
async function collectImageFiles(inputPaths) {
  const found = [];

  for (const inputPath of inputPaths) {
    if (isInsidePhotoLibrary(inputPath)) {
      throw new Error(
        `${path.basename(inputPath)} is inside a Photos library. Export the photos first — ` +
          'editing files inside the library corrupts it.'
      );
    }

    let stats;
    try {
      stats = await fs.stat(inputPath);
    } catch {
      // Report unreadable paths downstream instead of throwing here.
      found.push(inputPath);
      continue;
    }

    if (!stats.isDirectory()) {
      found.push(inputPath);
      continue;
    }

    // A folder: take the supported images directly inside it.
    //
    // We do NOT filter out a standard-borders folder here. Reading folders
    // non-recursively already stops us wandering into one by accident, and if
    // the user deliberately points at one, it is far clearer to list its files
    // as "skipped — already inside a standard-borders folder" than to report
    // that nothing was found. processBatch applies that guard.
    const entries = await fs.readdir(inputPath, { withFileTypes: true });
    const names = [];
    for (const entry of entries) {
      if (entry.isDirectory()) continue;
      // Dotfiles covers our own atomic-write and rename temp files, which would
      // otherwise be picked up mid-run by a second batch.
      if (entry.name.startsWith('.')) continue;
      if (!isSupported(entry.name)) continue;
      names.push(entry.name);
    }
    names.sort((a, b) => collator.compare(a.normalize('NFC'), b.normalize('NFC')));
    for (const name of names) found.push(path.join(inputPath, name));
  }

  // De-duplicate while preserving order (a file may be listed and also live in
  // a folder that was dropped alongside it).
  //
  // Normalise before comparing: macOS hands back NFD from readdir but NFC from
  // a drag-and-drop payload, so "José.jpg" arrives as two different strings for
  // one file. Without this it would be tagged twice and counted twice.
  const seen = new Set();
  return found.filter((file) => {
    const key = path.resolve(file).normalize('NFC');
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

module.exports = { collectImageFiles, isInsidePhotoLibrary };
