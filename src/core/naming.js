// naming.js — decide what every file in a batch should be called.
//
// Pure: no filesystem access, no I/O, no clock. Give it the same list twice and
// you get the same answer twice. That matters because the preview the user
// approves and the rename that actually runs are produced by two separate calls,
// and they must agree exactly.
//
// The rules, all confirmed with the user:
//
//   * numbering RESTARTS in each folder — three rolls processed together give
//     three independent 001.. sequences, not one running total
//   * the pad width fits that folder's own file count (12 files -> 01..12,
//     120 files -> 001..120), so a folder never gets wider numbers than it needs
//   * the extension is copied VERBATIM from the source
//
// Index assignment happens once, up front, over EVERY file in the batch —
// including ones that later fail to tag. A failure therefore leaves a GAP in the
// numbering rather than shifting every subsequent file up by one. A gap is
// obvious and harmless; a silent shift would mean the preview the user approved
// described a different result than the one they got.

'use strict';

const path = require('node:path');

// Minimum pad width. A five-file folder still gets 01..05 rather than 1..5,
// because two digits sort correctly in Finder and in every dialog that lists
// files alphabetically, and costs nothing.
const MIN_PAD = 2;

// The longest a single filename may be on APFS/HFS+.
const MAX_NAME_BYTES = 255;

// Numeric collation, so "img2" sorts before "img10" the way a person expects
// rather than after it the way a plain string comparison would have it.
const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'variant' });

// macOS stores filenames as NFD and hands them back that way from readdir, while
// anything typed into a text field arrives as NFC. "José.jpg" is therefore two
// different strings depending on where it came from. Normalise once, here, so
// sorting and comparison are done on one representation.
const nfc = (value) => value.normalize('NFC');

/**
 * Validate the user's base name. Throws with a specific reason rather than
 * quietly sanitising, because a name silently different from what was typed is
 * worse than being told to fix it.
 */
function checkBaseName(raw) {
  const base = nfc(typeof raw === 'string' ? raw : '').trim();

  if (!base) throw new Error('Enter a name for the renamed files.');

  // A separator would make the "name" a path, writing files somewhere the user
  // never chose.
  if (base.includes('/') || base.includes(path.sep)) {
    throw new Error('The name cannot contain a slash.');
  }
  // Finder displays ':' as '/', so a colon produces a name that reads as a path
  // in the UI even though it is not one.
  if (base.includes(':')) {
    throw new Error('The name cannot contain a colon.');
  }
  if (base.includes('\0')) {
    throw new Error('The name contains an invalid character.');
  }
  // A leading dot hides every renamed file from Finder.
  if (base.startsWith('.')) {
    throw new Error('The name cannot start with a dot.');
  }
  // A trailing dot is legal but invisible, and confuses anything that later
  // compares names. (Trailing spaces are gone already, trimmed above.)
  if (base.endsWith('.')) {
    throw new Error('The name cannot end with a dot.');
  }

  return base;
}

/** Group files by the folder they live in, preserving first-seen folder order. */
function byFolder(files) {
  const groups = new Map();
  for (const file of files) {
    const folder = path.dirname(path.resolve(file));
    if (!groups.has(folder)) groups.set(folder, []);
    groups.get(folder).push(file);
  }
  return groups;
}

/**
 * Work out the final name for every file in a batch.
 *
 * @param files   absolute paths, in whatever order they were collected
 * @param naming  { base: 'rally-shoot', start?: 1 }
 * @returns [{ from, to, toName, index, changed }] in the batch's original order
 *
 * `changed: false` means the file is already called what we would name it —
 * re-running the same batch is a no-op rather than a shuffle.
 */
function planNames({ files, naming }) {
  const base = checkBaseName(naming.base);
  const start = Number.isInteger(naming.start) ? naming.start : 1;
  if (start < 0) throw new Error('The starting number cannot be negative.');

  const plan = new Map();

  for (const group of byFolder(files).values()) {
    // Sort a COPY: the caller's array order is the batch's reporting order and
    // must not be disturbed.
    const ordered = [...group].sort((a, b) => {
      const byName = collator.compare(nfc(path.basename(a)), nfc(path.basename(b)));
      // Two files in one folder cannot share a basename, so this tie-break only
      // fires for names that differ solely in normalisation form. Comparing the
      // raw strings then guarantees a total order, which is what makes the plan
      // reproducible.
      return byName !== 0 ? byName : (a < b ? -1 : a > b ? 1 : 0);
    });

    // Width fits the highest number this folder will actually reach, which is
    // not the file count when `start` is not 1.
    const highest = start + ordered.length - 1;
    const pad = Math.max(MIN_PAD, String(highest).length);

    ordered.forEach((file, offset) => {
      const index = start + offset;
      const ext = path.extname(file);
      const toName = `${base}-${String(index).padStart(pad, '0')}${ext}`;

      if (Buffer.byteLength(toName, 'utf8') > MAX_NAME_BYTES) {
        throw new Error(`"${toName}" is too long for a filename. Use a shorter name.`);
      }

      const to = path.join(path.dirname(path.resolve(file)), toName);
      plan.set(path.resolve(file), {
        from: file,
        to,
        toName,
        index,
        changed: nfc(path.basename(file)) !== nfc(toName)
      });
    });
  }

  return files.map((file) => plan.get(path.resolve(file)));
}

module.exports = { planNames, checkBaseName, MIN_PAD };
