// rename-transaction.js — rename a whole batch, or none of it.
//
// This is the most dangerous file in the project. Tagging is per-file and
// recoverable; renaming is batch-global and, done carelessly, silently
// destructive. Three rules make it safe, and all three are load-bearing.
//
// ---------------------------------------------------------------------------
// 1. Never overwrite. link() + unlink() where that is possible, and a checked
//    rename() only where it is not.
//
// rename(2) silently replaces an existing destination. If the user already has a
// rally-shoot-003.jpg that is not part of this batch, a bare rename would delete
// it with no error and no trace. link(2) fails with EEXIST instead, which is
// exactly the behaviour we want: refuse, and lose nothing.
//
// link() also preserves the inode, so extended attributes, Finder tags, the
// creation date and any hard links to the file all survive the rename. That is
// a genuine benefit, but it is NOT the reason link() is here. Refusing to
// clobber is. Keep the two straight: the second is a bonus available on APFS
// and HFS+, and the fallback below gives it up. The first is the guarantee, and
// nothing may give that up.
//
// The fallback exists because hard links are not universal. exFAT, FAT32 and
// most SMB mounts have no concept of them, and link() there fails outright —
// which is to say the tool could not rename a single file on the external drive
// most people keep their scans on. On those filesystems rename(2) is the only
// way to move a file at all, so we check the destination is free and then use
// it.
//
// That check is not atomic, and the difference matters enough to write down: a
// file created at the destination between the check and the rename is
// destroyed. Locally that window is one syscall wide. Over SMB it is as wide as
// the client caches a negative lookup, which can be seconds. Nothing cheap
// closes it — reserving the name with O_CREAT|O_EXCL first only trades it for a
// zero-byte file left behind if the process dies mid-move, which recovery would
// then happily restore over the real photo. So the window is accepted, and
// narrowed by checkTargets() refusing the whole batch up front and by phase 1
// having already vacated every name phase 2 needs.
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
// undoManifest() is bound by this too. An undo is the inverse permutation, and
// inverses of cycles are cycles, so it stages through temporary names exactly
// the same way. It is not a "just move everything back" loop, and turning it
// into one silently moves files onto each other.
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
 * Stricter than exists(): "I could not tell" is not the same as "nothing is
 * there". Only used on the rename() path below, where getting this wrong means
 * overwriting a file rather than merely misreporting one — under link() the
 * kernel answered the question for us and an unreadable destination could never
 * be mistaken for a free name. A transient EIO or ESTALE on a removable or
 * network volume is exactly the case this catches, and those are the volumes
 * the rename() path exists for.
 *
 * lstat, not stat, and it must stay lstat: a dangling symlink still occupies the
 * name, and treating it as absent would silently delete it.
 */
const nameIsFree = async (filePath) => {
  try {
    await fs.lstat(filePath);
    return false;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return true;
    throw error;
  }
};

/**
 * Does this link() failure mean the filesystem has no hard links, as opposed to
 * something being wrong with these particular files?
 *
 * Linux's VFS returns EPERM rather than ENOTSUP for a filesystem with no ->link
 * operation, so EPERM has to count or the fallback would never fire on FAT
 * there. But link() also returns EPERM for a DIRECTORY on every POSIX system,
 * and rename() moves a directory quite happily — so that case is excluded
 * explicitly, or the fallback would start doing something the old code refused.
 *
 * The other EPERM causes (sandbox denial, an immutable flag, a sticky parent)
 * all block rename() just as thoroughly, so falling through on those costs a
 * clearer error message and nothing else.
 *
 * EOPNOTSUPP is deliberately absent: libuv has no mapping for it, so on macOS it
 * would arrive as code 'UNKNOWN' and never match, and on Linux it is the same
 * errno as ENOTSUP and is already covered. EXDEV is absent too — rename() fails
 * with it just the same, so treating it as a fallback case would buy nothing and
 * only bury the real diagnosis.
 */
async function noHardLinks(error, from) {
  if (error.code === 'ENOTSUP' || error.code === 'ENOSYS') return true;
  if (error.code !== 'EPERM') return false;
  return !(await fs.lstat(from)).isDirectory();
}

/**
 * Move a file without ever overwriting what is already at the destination.
 * Throws EEXIST rather than clobbering — see rule 1.
 *
 * Prefers link() + unlink(), and falls back to a checked rename() on
 * filesystems that have no hard links. Both paths are all-or-nothing: they
 * either move the file or leave everything exactly as they found it.
 */
async function moveNoClobber(from, to) {
  let linkFailure = null;
  try {
    await fs.link(from, to);
  } catch (error) {
    if (!(await noHardLinks(error, from))) throw error;
    linkFailure = error;
  }

  if (!linkFailure) {
    try {
      await fs.unlink(from);
    } catch (error) {
      // The link succeeded, so the file is under two names right now. Drop the
      // one we added: throwing with it still in place would strand a hidden
      // duplicate that nothing ever cleans up, because the caller only records
      // this entry as staged once this function RETURNS.
      await fs.unlink(to).catch(() => {});
      throw error;
    }
    return;
  }

  // No hard links here — exFAT, FAT32, most SMB. rename(2) is the only way to
  // move a file on these, and rename silently clobbers, so the check below is
  // the entire guarantee. See rule 1 for why the gap between the two is
  // tolerable and why closing it is not worth what it would cost.
  if (!(await nameIsFree(to))) {
    throw Object.assign(new Error(`EEXIST: file already exists, rename '${from}' -> '${to}'`), {
      code: 'EEXIST',
      // Keep the link() failure attached. If it was a genuine permission error
      // rather than a missing feature, this is the only trace of the real cause.
      cause: linkFailure
    });
  }
  await fs.rename(from, to);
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
    try {
      await rollback(staged, landed);
    } catch (rollbackError) {
      // Both halves matter here. The first says why the rename stopped, the
      // second says why the files could not be put back — and without the
      // instruction at the end the user is left with photos under hidden
      // temporary names and no idea that a command exists to retrieve them.
      //
      // The manifest is deliberately NOT removed: throwing from here skips the
      // rm below, which is what leaves undo-rename something to work with.
      throw new Error(
        `Rename failed (${error.message}), and putting the files back also failed ` +
          `(${rollbackError.message}). Some files are still under temporary names. ` +
          `Run "photo-toolset undo-rename" to finish restoring them.`,
        { cause: error }
      );
    }
    // The rollback succeeded, so the manifest has nothing left to recover.
    await fs.rm(manifestPath, { force: true });
    throw new Error(`Rename failed and every file was put back: ${error.message}`);
  }

  // Make the new directory entries durable before we record the rename as done.
  //
  // Best effort only, and on exFAT effectively a no-op — fsyncDirectory
  // swallows the failure, which costs durability rather than correctness. Rule
  // 3 still holds on those volumes because what recovery actually needs is the
  // MANIFEST, and that lives on the internal disk where fsync means something.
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
 * Two phases, for the reason given in rule 2: an undo is the inverse
 * permutation, so it has cycles too, and moving files straight back one at a
 * time collides with whatever has not moved yet.
 *
 * Files are staged through `entry.temp` — the temporary name the manifest
 * ALREADY records — rather than a freshly minted one. That is what makes an
 * interrupted undo resumable: at every instant each file sits at one of the
 * three names written in the manifest, so running undo again picks up exactly
 * where it stopped. Staging through fresh names would strand files under names
 * no record mentions.
 */
async function undoManifest(manifestPath) {
  const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
  const entries = manifest.entries;
  const restored = [];
  const failures = [];
  const staged = [];

  if (!entries.length) {
    await fs.rm(manifestPath, { force: true });
    return { restored, failures, manifestPath };
  }

  // Where a file actually is cannot be decided by looking at one name in
  // isolation, because the batch's `from` and `to` names overlap. Renumbering
  // a-01,02,03 down to a-00,01,02 leaves a file at every name in both sets, so
  // an occupied `from` may hold this entry's file or a DIFFERENT entry's.
  // Guessing wrong does not throw: it skips a file that needed restoring,
  // reports success, and takes the manifest with it.
  //
  // What resolves it is that phase 1 of a rename always finishes before phase 2
  // starts, so the batch is in exactly one of two states, and the LAST entry's
  // temp name tells them apart. Temp names carry a pid and a counter, so unlike
  // `from` and `to` they are never ambiguous about whose file they hold.
  //
  //   vacated — phase 1 got all the way through. Every file has left its
  //             original name and is at `temp`, or at `to` if phase 2 reached
  //             it. No `from` name holds a file from this batch.
  //   not     — phase 1 is still part-way. No file has reached a `to` name yet,
  //             so a `to` that looks occupied is really some other entry's
  //             original sitting exactly where it always was, and must not be
  //             touched.
  const vacated = manifest.completed || (await exists(entries[entries.length - 1].temp));

  // Phase 1: get every file that still needs restoring onto its temp name, so
  // that every `from` name is free before any of them is claimed.
  for (const entry of entries) {
    try {
      if (await exists(entry.temp)) {
        staged.push(entry); // interrupted rename, or an interrupted undo
      } else if (vacated && (await exists(entry.to))) {
        await moveNoClobber(entry.to, entry.temp);
        staged.push(entry);
      } else if (!(await exists(entry.from))) {
        // Not at any of its three names. Reported rather than skipped, which
        // also keeps the manifest alive for another attempt.
        failures.push(`${path.basename(entry.from)} could not be found`);
      }
      // else: still at `from`, never moved. Nothing to do.
    } catch (error) {
      failures.push(`${path.basename(entry.from)}: ${error.message}`);
    }
  }

  // Phase 2: every original name is free now, so the files can go home.
  for (const entry of staged) {
    try {
      await moveNoClobber(entry.temp, entry.from);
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
