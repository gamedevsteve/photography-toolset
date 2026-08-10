// atomic-write.js — replace a file's contents without ever leaving it truncated.
//
// Used by the JPEG and PNG tag paths, which must rewrite the whole file because
// their metadata sits before the pixel data. TIFF does not need this: it is
// edited in place (see metadata/tiff.js).

'use strict';

const fs = require('node:fs/promises');
const path = require('node:path');

let counter = 0;

function tempPathFor(filePath) {
  // Same directory, deliberately. A temp in /tmp fails with EXDEV the moment
  // someone tags photos on an external drive, which is most of the time.
  // Leading dot keeps it out of Finder if we somehow leak one.
  counter += 1;
  return path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.phototoolset-${process.pid}-${counter}.tmp`
  );
}

async function fsyncDirectory(directory) {
  // Makes the rename itself durable, not just the file contents. Not supported
  // everywhere, and a failure here costs durability rather than correctness.
  let handle;
  try {
    handle = await fs.open(directory, 'r');
    await handle.sync();
  } catch {
    /* ignore */
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * Atomically replace filePath with data, preserving permissions and timestamps.
 *
 * NOTE ON rename(2): elsewhere in this tool (the batch rename) we deliberately
 * use link+unlink because rename would silently clobber an unrelated file that
 * happened to share the target name. Here the opposite is true — the target IS
 * the file we were asked to rewrite, and rename's atomic replace is exactly
 * what we want. link+unlink would mean unlinking the original first, opening a
 * window where the photo does not exist at all.
 */
async function replaceFile(filePath, data) {
  const original = await fs.stat(filePath);
  const temp = tempPathFor(filePath);

  let handle;
  try {
    handle = await fs.open(temp, 'wx');
    await handle.write(data, 0, data.length, 0);
    await handle.sync();
    await handle.close();
    handle = null;

    await fs.chmod(temp, original.mode & 0o7777);
    await fs.utimes(temp, original.atime, original.mtime);

    await fs.rename(temp, filePath);
    await fsyncDirectory(path.dirname(filePath));
  } catch (error) {
    if (handle) await handle.close().catch(() => {});
    await fs.unlink(temp).catch(() => {});
    throw error;
  }
}

module.exports = { replaceFile, tempPathFor, fsyncDirectory };
