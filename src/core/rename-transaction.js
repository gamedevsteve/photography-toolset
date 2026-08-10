// rename-transaction.js — rename a whole batch, or none of it.
//
// This is the most dangerous file in the project. Tagging is per-file and
// recoverable; renaming is batch-global and, done carelessly, silently
// destructive. Three rules make it safe, and all three are load-bearing.
//
// ---------------------------------------------------------------------------
// 1. link() + unlink(), NEVER rename()
//
// rename(2) silently replaces an existing destination. If the user already has a
// rally-shoot-003.jpg that is not part of this batch, a bare rename would delete
// it with no error and no trace. link(2) fails with EEXIST instead, which is
// exactly the behaviour we want: refuse, and lose nothing.
//
// link() also preserves the inode, so extended attributes, Finder tags, the
// creation date and any hard links to the file all survive the rename.
//
// ---------------------------------------------------------------------------
// 2. Two phases, via temporary names
//
// A batch rename is a permutation, and permutations contain cycles. Renaming
//
//     b.jpg -> roll-01.jpg
//     a.jpg -> roll-02.jpg
//
// in one pass is fine, but
//
//     roll-02.jpg -> roll-01.jpg
//     roll-01.jpg -> roll-02.jpg
//
// is not: whichever moves first collides with a file that has not moved yet.
// So every file goes to a unique temporary name first (phase 1), and only then
// to its final name (phase 2). By the time phase 2 starts, every final name is
// guaranteed free.
//
// ---------------------------------------------------------------------------
// 3. A manifest, fsynced BEFORE the first move
//
// Power loss halfway through leaves files scattered across three possible names.
// The manifest is what makes that recoverable: it is on disk, durably, before
// anything moves. `photo-toolset undo-rename` reads it and puts everything back.
//
// Writing the manifest after the moves, or not fsyncing it, would make it a
// log rather than a recovery record — useless in the one case it exists for.
//
// A completed rename KEEPS its manifest, marked done. Renaming 120 files to the
// wrong name is a much more likely mistake than losing power mid-batch, and
// undo is worth just as much in that case. Only the most recent
// KEEP_MANIFESTS are retained, so this does not grow without bound.

'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const { fsyncDirectory } = require('./atomic-write');

const APP_DIR_NAME = 'Photo Toolset';

// How many completed renames stay undoable. Each manifest is a few KB, and
// nobody remembers a rename they did twenty batches ago well enough to want it
// back.
const KEEP_MANIFESTS = 20;

/** Where renames leave the record that makes them undoable. */
function manifestDir() {
  const base =
    process.platform === 'darwin'
      ? path.join(os.homedir(), 'Library', 'Application Support', APP_DIR_NAME)
      : path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'), APP_DIR_NAME);
  return path.join(base, 'renames');
}

// Hidden, and namespaced well enough that a leftover is obviously ours.
let tempCounter = 0;
function tempPathFor(finalPath) {
  tempCounter += 1;
  const name = `.photo-toolset-rename-${process.pid}-${tempCounter}-${path.basename(finalPath)}`;
  return path.join(path.dirname(finalPath), name);
}

const exists = async (filePath) => {
  try {
    // lstat, not stat: a dangling symlink still occupies the name, and link()
    // would fail on it. We want to report the collision, not be surprised by it.
    await fs.lstat(filePath);
    return true;
  } catch {
    return false;
  }
};

/**
 * Move a file by creating a second name for it and dropping the first.
 * Throws EEXIST rather than overwriting — see rule 1.
 */
async function moveNoClobber(from, to) {
  await fs.link(from, to);
  await fs.unlink(from);
}

// ---------------------------------------------------------------------------
// Pre-flight
// ---------------------------------------------------------------------------

/**
 * Refuse the whole batch before touching anything if any final name is already
 * taken by a file we are not ourselves moving out of the way.
 *
 * Doing this up front is what turns "half the roll renamed, then it stopped" into
 * "nothing happened, here is why".
 */
async function checkTargets(moves) {
  const sources = new Set(moves.map((move) => path.resolve(move.from)));
  const claimed = new Map();
  const problems = [];

  for (const move of moves) {
    const to = path.resolve(move.to);

    // Two files in the batch wanting the same name is a bug in the plan, not a
    // user error, but it would corrupt the batch so it is checked anyway.
    if (claimed.has(to)) {
      problems.push(`${path.basename(move.from)} and ${path.basename(claimed.get(to))} both want ${path.basename(move.to)}`);
      continue;
    }
    claimed.set(to, move.from);

    // A name occupied by another file IN this batch is fine: phase 1 vacates it.
    if (sources.has(to)) continue;

    if (await exists(move.to)) {
      problems.push(`${path.basename(move.to)} already exists`);
    }
  }

  if (problems.length) {
    throw new Error(
      `Renaming would overwrite existing files, so nothing was renamed: ${problems.join('; ')}.`
    );
  }
}

// ---------------------------------------------------------------------------
// Manifest
// ---------------------------------------------------------------------------

async function writeManifest(manifestPath, manifest) {
  const dir = path.dirname(manifestPath);
  await fs.mkdir(dir, { recursive: true });

  // Write and fsync the FILE, then fsync the DIRECTORY. Without the second
  // fsync the file's contents are durable but its name may not be, and a
  // manifest we cannot find is a manifest we do not have.
  const handle = await fs.open(manifestPath, 'w');
  try {
    await handle.writeFile(JSON.stringify(manifest, null, 2), 'utf8');
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fsyncDirectory(dir);
}

function newManifestPath() {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return path.join(manifestDir(), `${stamp}.json`);
}

/** Drop the oldest completed manifests. Never touches an incomplete one. */
async function pruneManifests() {
  const all = await listManifests();
  const surplus = all.length - KEEP_MANIFESTS;
  if (surplus <= 0) return;

  for (const manifestPath of all.slice(0, surplus)) {
    try {
      const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
      // An incomplete manifest is a rename that was interrupted and never put
      // back. Deleting it would strand those files under temporary names.
      if (manifest.completed) await fs.rm(manifestPath, { force: true });
    } catch {
      /* unreadable manifest: leave it alone rather than guess */
    }
  }
}

// ---------------------------------------------------------------------------
// The transaction
// ---------------------------------------------------------------------------

/**
 * Rename a batch atomically-enough: either every file ends up at its new name,
 * or every file is back at its old one.
 *
 * @param moves [{ from, to }] — absolute paths. Entries where from === to are
 *              ignored by the caller, not here.
 * @returns { renamed, manifestPath: null } on success
 */
async function runRenameTransaction(moves) {
  if (!moves.length) return { renamed: [] };

  await checkTargets(moves);

  const entries = moves.map((move) => ({
    from: path.resolve(move.from),
    to: path.resolve(move.to),
    temp: tempPathFor(move.to)
  }));

  const manifestPath = newManifestPath();
  await writeManifest(manifestPath, {
    version: 1,
    createdAt: new Date().toISOString(),
    completed: false,
    entries
  });

  // Track exactly how far we got, so a rollback knows where each file is
  // without having to guess.
  const staged = [];
  const landed = [];

  try {
    for (const entry of entries) {
      await moveNoClobber(entry.from, entry.temp);
      staged.push(entry);
    }
    for (const entry of entries) {
      await moveNoClobber(entry.temp, entry.to);
      landed.push(entry);
    }
  } catch (error) {
    await rollback(staged, landed);
    // The rollback succeeded, so the manifest has nothing left to recover.
    await fs.rm(manifestPath, { force: true });
    throw new Error(`Rename failed and every file was put back: ${error.message}`);
  }

  // Make the new directory entries durable before we record the rename as done.
  for (const dir of new Set(entries.map((entry) => path.dirname(entry.to)))) {
    await fsyncDirectory(dir);
  }

  // Kept, not deleted: this is what `undo-rename` reads to put a completed
  // rename back. `completed` is what tells recovery the files are all at their
  // final names rather than scattered mid-transaction.
  await writeManifest(manifestPath, {
    version: 1,
    createdAt: new Date().toISOString(),
    completed: true,
    entries
  });
  await pruneManifests();

  return { renamed: entries.map(({ from, to }) => ({ from, to })), manifestPath };
}

/**
 * Put back what we moved. Called only from the catch above, where we know
 * precisely which files reached which stage.
 *
 * If this itself fails we deliberately do NOT swallow the error — but we also
 * leave the manifest in place, so `undo-rename` can finish the job.
 */
async function rollback(staged, landed) {
  const landedSet = new Set(landed);
  for (const entry of landed) {
    await moveNoClobber(entry.to, entry.from);
  }
  for (const entry of staged) {
    if (landedSet.has(entry)) continue; // already home
    await moveNoClobber(entry.temp, entry.from);
  }
}

// ---------------------------------------------------------------------------
// Recovery
// ---------------------------------------------------------------------------

/** Undoable renames, newest LAST. Filenames are ISO timestamps, so they sort. */
async function listManifests() {
  let names;
  try {
    names = await fs.readdir(manifestDir());
  } catch {
    return [];
  }
  return names
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => path.join(manifestDir(), name));
}

/** Enough to show the user which rename they are about to undo. */
async function describeManifest(manifestPath) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  return {
    path: manifestPath,
    name: path.basename(manifestPath, '.json'),
    createdAt: manifest.createdAt,
    completed: Boolean(manifest.completed),
    count: manifest.entries.length,
    entries: manifest.entries.map(({ from, to }) => ({
      from: path.basename(from),
      to: path.basename(to)
    }))
  };
}

/**
 * Undo one rename, whether it completed or was interrupted.
 *
 * A file may be at any of three names depending on where the interruption
 * landed, so each is checked in the order it would have been reached. `from`
 * already existing means that file never moved, which is not an error.
 */
async function undoManifest(manifestPath) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const restored = [];
  const failures = [];

  for (const entry of manifest.entries) {
    try {
      if (await exists(entry.from)) continue; // never moved, or already restored
      const current = (await exists(entry.to)) ? entry.to : (await exists(entry.temp)) ? entry.temp : null;
      if (!current) {
        failures.push(`${path.basename(entry.from)} could not be found`);
        continue;
      }
      await moveNoClobber(current, entry.from);
      restored.push(entry.from);
    } catch (error) {
      failures.push(`${path.basename(entry.from)}: ${error.message}`);
    }
  }

  // Only discard the record once there is nothing left it could recover.
  if (!failures.length) await fs.rm(manifestPath, { force: true });

  return { restored, failures, manifestPath };
}

module.exports = {
  runRenameTransaction,
  listManifests,
  describeManifest,
  undoManifest,
  manifestDir,
  checkTargets
};
