// tiff.js — tag a TIFF in place, without rewriting the file.
//
// A TIFF scan is often hundreds of megabytes, and the interesting bytes are the
// handful in the header and the IFD entries. So we open the file 'r+', append
// the new directory at the end, and patch four bytes in the header. Nothing is
// copied, nothing is re-encoded, and the file keeps its inode — which means its
// creation date and macOS extended attributes (Finder tags, colour labels)
// survive, unlike the temp-file-and-replace path JPEG and PNG must use.
//
// This also gives TIFFs EXIF that sharp cannot: libvips neither reads nor writes
// EXIF in TIFF, and a TIFF pushed through sharp comes out with its EXIF
// destroyed (verified against `sips`: make becomes <nil>).
//
// WRITE ORDER IS A CRASH-SAFETY PROPERTY, NOT A STYLE CHOICE:
//
//   append -> fsync -> patch header -> fsync
//
// Until the header patch lands, the appended bytes are unreferenced garbage past
// the last IFD and the file reads exactly as it did before. Do it the other way
// round and a crash in between leaves IFD0 pointing past EOF: a dead file.

'use strict';

const fs = require('node:fs/promises');
const { fileSource, planAppend, readTextTags, readIfd0Tag, TAG } = require('./ifd');

// XMLPacket. TIFF has no APP1 segment, so XMP lives in an IFD0 tag.
const XMP_TAG = 0x02bc;

async function withHandle(filePath, mode, fn) {
  const handle = await fs.open(filePath, mode);
  try {
    return await fn(handle);
  } finally {
    await handle.close();
  }
}

async function readMetadata(filePath) {
  return withHandle(filePath, 'r', async (handle) => {
    const { size } = await handle.stat();
    const src = fileSource(handle, size);

    const xmpValue = await readIfd0Tag(src, XMP_TAG);
    return {
      text: await readTextTags(src),
      xmp: xmpValue ? xmpValue.toString('utf8').replace(/\0+$/, '') : null,
      warnings: []
    };
  });
}

/**
 * Append the new IFDs and repoint the header. Returns false if nothing changed.
 */
async function writeMetadata(filePath, wanted) {
  return withHandle(filePath, 'r+', async (handle) => {
    const { size } = await handle.stat();
    const plan = await planAppend(fileSource(handle, size), wanted);
    if (!plan) return false;

    await handle.write(plan.append, 0, plan.append.length, plan.appendOffset);
    await handle.sync();

    const header = Buffer.alloc(4);
    if (plan.littleEndian) header.writeUInt32LE(plan.newIfd0Offset, 0);
    else header.writeUInt32BE(plan.newIfd0Offset, 0);

    await handle.write(header, 0, 4, 4);
    await handle.sync();

    return true;
  });
}

module.exports = { readMetadata, writeMetadata, XMP_TAG, TAG };
