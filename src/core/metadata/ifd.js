// ifd.js — the shared EXIF/TIFF writer. Everything metadata-related routes here.
//
// An EXIF block IS a TIFF structure: an 8-byte header, then a chain of IFDs
// (directories), each a list of 12-byte entries whose values are either stored
// inline (<= 4 bytes) or at an absolute byte offset elsewhere in the structure.
// Because the shape is identical, one writer serves JPEG's APP1 block, PNG's
// eXIf chunk, and an entire TIFF file.
//
// ---------------------------------------------------------------------------
// THE ALGORITHM: append-and-repoint. Read this before changing anything.
// ---------------------------------------------------------------------------
// We never re-serialize the structure from scratch. Two reasons, both of which
// cause silent, invisible data loss:
//
//   1. MakerNote (0x927C) is an opaque blob that, for most manufacturers,
//      contains ABSOLUTE offsets in this block's coordinate space. Move the
//      blob and those offsets point at garbage. The file still opens fine, so
//      nobody notices until they look for the lens data years later.
//
//   2. In a TIFF, StripOffsets/StripByteCounts/TileOffsets point at the actual
//      pixel data. Rewriting the value area would relocate them.
//
// So instead:
//
//   1. The original header and the ENTIRE original value area stay byte-
//      identical, at their original offsets. Nothing existing ever moves.
//   2. Original 12-byte entries are copied verbatim. Their out-of-line values
//      still point at unmoved bytes, so they remain correct for free.
//   3. New values, then new IFDs, are appended at the end.
//   4. The 4-byte IFD0 offset in the header is patched to the new IFD0.
//
// The old IFD is left orphaned. It costs a few hundred bytes and no reader
// will ever find it.
//
// Invariants that are each a data-loss bug if broken:
//   - NextIFD is carried forward. Zeroing it makes pages 2..N of a multi-page
//     TIFF unreachable: the bytes survive, but no reader can find them.
//   - The Exif sub-IFD (pointer 0x8769) is preserved. LensModel, UserComment
//     and DateTimeOriginal live in there, not in IFD0. Dropping that one
//     pointer entry deletes the camera's ISO, aperture and shutter with it.
//   - Byte order (II/MM) is honoured on read AND write. Scanners write both.
//   - Appended values and IFDs are 4-byte aligned, and entries within an IFD
//     are sorted ascending by tag. Some readers assume both.
//   - BigTIFF is refused. Its offsets are 8 bytes; a 4-byte repoint corrupts it.

'use strict';

const TYPE = {
  BYTE: 1,
  ASCII: 2,
  SHORT: 3,
  LONG: 4,
  RATIONAL: 5,
  UNDEFINED: 7
};

// Bytes per component, indexed by TIFF type id.
const TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

const TAG = {
  ImageDescription: 0x010e,
  Make: 0x010f,
  Model: 0x0110,
  Orientation: 0x0112,
  Software: 0x0131,
  DateTime: 0x0132,
  Artist: 0x013b,
  Copyright: 0x8298,
  ExifIFD: 0x8769,
  GPSIFD: 0x8825,
  DateTimeOriginal: 0x9003,
  MakerNote: 0x927c,
  UserComment: 0x9286,
  LensModel: 0xa434
};

// A corrupt or hostile file can claim an IFD has 4 billion entries. Cap it.
const MAX_ENTRIES = 8192;

// ---------------------------------------------------------------------------
// Endian-aware primitives
// ---------------------------------------------------------------------------

const rd16 = (b, o, le) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o));
const rd32 = (b, o, le) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
const wr16 = (b, o, v, le) => (le ? b.writeUInt16LE(v, o) : b.writeUInt16BE(v, o));
const wr32 = (b, o, v, le) => (le ? b.writeUInt32LE(v, o) : b.writeUInt32BE(v, o));

const align4 = (n) => n + ((4 - (n % 4)) % 4);

// ---------------------------------------------------------------------------
// Sources — random access over either a Buffer or an open file
// ---------------------------------------------------------------------------
//
// The file-backed source is why tagging a 300MB TIFF is instant: we only ever
// read the header and the 12-byte entries, never the pixel data.

function bufferSource(buf) {
  return {
    size: buf.length,
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > buf.length) {
        throw new Error('Corrupt metadata: read past the end of the EXIF block.');
      }
      return buf.subarray(offset, offset + length);
    }
  };
}

function fileSource(handle, size) {
  return {
    size,
    async read(offset, length) {
      if (offset < 0 || length < 0 || offset + length > size) {
        throw new Error('Corrupt metadata: read past the end of the file.');
      }
      const out = Buffer.allocUnsafe(length);
      let got = 0;
      while (got < length) {
        const { bytesRead } = await handle.read(out, got, length - got, offset + got);
        if (bytesRead === 0) throw new Error('Unexpected end of file while reading metadata.');
        got += bytesRead;
      }
      return out;
    }
  };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function readHeader(src) {
  if (src.size < 8) throw new Error('Not a valid TIFF/EXIF structure: too short.');

  const head = await src.read(0, 8);
  const order = head.toString('ascii', 0, 2);

  let littleEndian;
  if (order === 'II') littleEndian = true;
  else if (order === 'MM') littleEndian = false;
  else throw new Error('Not a valid TIFF/EXIF structure: bad byte-order mark.');

  const magic = rd16(head, 2, littleEndian);
  if (magic === 43) {
    throw new Error('BigTIFF is not supported — its 8-byte offsets cannot be safely patched.');
  }
  if (magic !== 42) {
    throw new Error(`Not a valid TIFF/EXIF structure: magic number ${magic}, expected 42.`);
  }

  const ifd0Offset = rd32(head, 4, littleEndian);
  return { littleEndian, ifd0Offset };
}

async function readIfd(src, littleEndian, offset, label) {
  if (offset < 8 || offset + 6 > src.size) {
    throw new Error(`Corrupt metadata: ${label} offset ${offset} is out of range.`);
  }

  const countBuf = await src.read(offset, 2);
  const count = rd16(countBuf, 0, littleEndian);
  if (count > MAX_ENTRIES) {
    throw new Error(`Corrupt metadata: ${label} claims ${count} entries.`);
  }
  if (offset + 2 + count * 12 + 4 > src.size) {
    throw new Error(`Corrupt metadata: ${label} extends past the end of the data.`);
  }

  const body = await src.read(offset + 2, count * 12);
  const tail = await src.read(offset + 2 + count * 12, 4);

  const entries = [];
  for (let i = 0; i < count; i++) {
    const raw = body.subarray(i * 12, i * 12 + 12);
    entries.push({
      tag: rd16(raw, 0, littleEndian),
      type: rd16(raw, 2, littleEndian),
      count: rd32(raw, 4, littleEndian),
      raw
    });
  }

  return { entries, next: rd32(tail, 0, littleEndian) };
}

// Returns the raw value bytes for an entry, or null if the pointer is bogus.
async function readValue(src, littleEndian, entry) {
  const size = (TYPE_SIZE[entry.type] || 1) * entry.count;
  if (size <= 4) return entry.raw.subarray(8, 8 + size);

  const at = rd32(entry.raw, 8, littleEndian);
  if (at < 8 || at + size > src.size) return null;
  return src.read(at, size);
}

// Decode a text-ish value. EXIF ASCII fields are NUL-terminated; UserComment
// carries an 8-byte charset prefix that is not part of the text.
function decodeText(buf, type) {
  if (!buf) return null;
  let bytes = buf;
  if (type === TYPE.UNDEFINED && bytes.length >= 8) bytes = bytes.subarray(8);
  return bytes.toString('utf8').replace(/\0+$/, '');
}

// ---------------------------------------------------------------------------
// Value encoders
// ---------------------------------------------------------------------------

function ascii(value) {
  // EXIF nominally specifies 7-bit ASCII, but every real tool (exiftool
  // included) writes UTF-8 here for accented names. XMP is our source of truth
  // for those; this is the best-effort EXIF mirror.
  return Buffer.concat([Buffer.from(String(value), 'utf8'), Buffer.from([0])]);
}

function userComment(value) {
  // The mandatory 8-byte character-set prefix. Omit it and every reader shows
  // mojibake or drops the field — the single most-botched tag in EXIF.
  const prefix = Buffer.from([0x41, 0x53, 0x43, 0x49, 0x49, 0, 0, 0]); // "ASCII\0\0\0"
  return Buffer.concat([prefix, Buffer.from(String(value), 'utf8')]);
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

function makeEntry(littleEndian, tag, type, data, dataOffset) {
  const unit = TYPE_SIZE[type] || 1;
  if (data.length % unit !== 0) {
    throw new Error(`Value for tag 0x${tag.toString(16)} is not a whole number of components.`);
  }

  const entry = Buffer.alloc(12);
  wr16(entry, 0, tag, littleEndian);
  wr16(entry, 2, type, littleEndian);
  wr32(entry, 4, data.length / unit, littleEndian);

  if (data.length <= 4) {
    // Inline values are left-justified in the 4-byte field, in both byte orders.
    data.copy(entry, 8);
  } else {
    wr32(entry, 8, dataOffset, littleEndian);
  }
  return entry;
}

function serializeIfd(entryBuffers, nextOffset, littleEndian) {
  const n = entryBuffers.length;
  const out = Buffer.alloc(2 + n * 12 + 4);
  wr16(out, 0, n, littleEndian);
  entryBuffers.forEach((e, i) => e.copy(out, 2 + i * 12));
  wr32(out, 2 + n * 12, nextOffset, littleEndian);
  return out;
}

/**
 * Work out the bytes to append and the new IFD0 offset, without mutating anything.
 *
 * @param src    a bufferSource or fileSource over the TIFF structure
 * @param wanted { ifd0: { [tag]: {type, data} }, exif: { [tag]: {type, data} } }
 * @returns null if there is nothing to write, otherwise
 *          { littleEndian, appendOffset, append, newIfd0Offset, displaced }
 */
async function planAppend(src, wanted) {
  if (!Object.keys(wanted.ifd0 || {}).length && !Object.keys(wanted.exif || {}).length) return null;

  const { littleEndian, ifd0Offset } = await readHeader(src);
  const ifd0 = await readIfd(src, littleEndian, ifd0Offset, 'IFD0');

  // Only touch the Exif sub-IFD if we actually have something to put in it.
  // Otherwise its pointer entry is copied verbatim and keeps working.
  const exifPtr = ifd0.entries.find((e) => e.tag === TAG.ExifIFD);
  let exifSub = null;
  if (Object.keys(wanted.exif || {}).length && exifPtr) {
    exifSub = await readIfd(src, littleEndian, rd32(exifPtr.raw, 8, littleEndian), 'Exif sub-IFD');
  }

  // Idempotency. Appending is additive, so re-tagging a file would grow it a
  // little every pass. Dropping tags that already hold exactly the requested
  // bytes makes a no-op re-tag produce a byte-identical file instead.
  const prune = async (dir, incoming) => {
    const kept = { ...incoming };
    if (!dir) return kept;
    for (const entry of dir.entries) {
      const request = kept[entry.tag];
      if (!request || entry.type !== request.type) continue;
      const current = await readValue(src, littleEndian, entry);
      if (current && current.equals(request.data)) delete kept[entry.tag];
    }
    return kept;
  };

  const ifd0New = await prune(ifd0, wanted.ifd0 || {});
  const exifNew = await prune(exifSub, wanted.exif || {});
  const hasIfd0New = Object.keys(ifd0New).length > 0;
  const hasExifNew = Object.keys(exifNew).length > 0;
  if (!hasIfd0New && !hasExifNew) return null;
  if (!hasExifNew) exifSub = null;

  // --- lay out the appended region -----------------------------------------
  const appendOffset = align4(src.size);
  const parts = [];
  let cursor = appendOffset;

  const emit = (buf) => {
    const at = cursor;
    parts.push(buf);
    cursor += buf.length;
    const pad = (4 - (cursor % 4)) % 4;
    if (pad > 0) {
      parts.push(Buffer.alloc(pad));
      cursor += pad;
    }
    return at;
  };

  const byTag = (a, b) => rd16(a, 0, littleEndian) - rd16(b, 0, littleEndian);

  const buildEntries = (incoming, existing) => {
    const offsets = {};
    for (const [tag, v] of Object.entries(incoming)) {
      if (v.data.length > 4) offsets[tag] = emit(v.data);
    }
    const kept = existing.filter((e) => !(e.tag in incoming)).map((e) => e.raw);
    const added = Object.entries(incoming).map(([tag, v]) =>
      makeEntry(littleEndian, Number(tag), v.type, v.data, offsets[tag])
    );
    return [...kept, ...added].sort(byTag);
  };

  let newExifOffset = null;
  if (hasExifNew) {
    const entries = buildEntries(exifNew, exifSub ? exifSub.entries : []);
    newExifOffset = emit(serializeIfd(entries, exifSub ? exifSub.next : 0, littleEndian));
  }

  // Drop the old Exif pointer only when we are replacing it; everything else in
  // IFD0 that we are not overwriting is copied byte-for-byte.
  const keptIfd0 = ifd0.entries.filter(
    (e) => !(e.tag in ifd0New) && !(hasExifNew && e.tag === TAG.ExifIFD)
  );
  const ifd0Entries = buildEntries(ifd0New, keptIfd0);

  if (hasExifNew) {
    const ptr = Buffer.alloc(4);
    wr32(ptr, 0, newExifOffset, littleEndian);
    ifd0Entries.push(makeEntry(littleEndian, TAG.ExifIFD, TYPE.LONG, ptr));
    ifd0Entries.sort(byTag);
  }

  // ifd0.next carried forward: this is what keeps pages 2..N of a multi-page
  // TIFF reachable.
  const newIfd0Offset = emit(serializeIfd(ifd0Entries, ifd0.next, littleEndian));

  return { littleEndian, appendOffset, append: Buffer.concat(parts), newIfd0Offset };
}

// A minimal, valid, empty EXIF block: header plus an IFD0 with zero entries.
// Feeding this to planAppend is how we tag a file that had no EXIF at all,
// with no special-casing anywhere.
function emptyExifBlock(littleEndian = true) {
  const b = Buffer.alloc(14);
  b.write(littleEndian ? 'II' : 'MM', 0, 'ascii');
  wr16(b, 2, 42, littleEndian);
  wr32(b, 4, 8, littleEndian);
  wr16(b, 8, 0, littleEndian);
  wr32(b, 10, 0, littleEndian);
  return b;
}

/**
 * Apply tags to a standalone EXIF block (JPEG APP1 payload, PNG eXIf chunk).
 * Returns a new block; the input is not modified.
 */
async function applyToBlock(block, wanted) {
  const source = block && block.length >= 8 ? block : emptyExifBlock();
  const plan = await planAppend(bufferSource(source), wanted);
  if (!plan) return source;

  const out = Buffer.concat([source, Buffer.alloc(plan.appendOffset - source.length), plan.append]);
  wr32(out, 4, plan.newIfd0Offset, plan.littleEndian);
  return out;
}

// Read one IFD0 tag's raw value. Used for the XMP packet TIFF stores in 0x02BC.
async function readIfd0Tag(src, tag) {
  const { littleEndian, ifd0Offset } = await readHeader(src);
  const ifd0 = await readIfd(src, littleEndian, ifd0Offset, 'IFD0');
  const entry = ifd0.entries.find((e) => e.tag === tag);
  return entry ? readValue(src, littleEndian, entry) : null;
}

/**
 * Read back the text values we care about, for verify-after-write.
 * Returns { [tag]: string } merging IFD0 and the Exif sub-IFD.
 */
async function readTextTags(src) {
  const { littleEndian, ifd0Offset } = await readHeader(src);
  const ifd0 = await readIfd(src, littleEndian, ifd0Offset, 'IFD0');

  const out = {};
  const harvest = async (dir) => {
    for (const entry of dir.entries) {
      if (entry.type !== TYPE.ASCII && entry.type !== TYPE.UNDEFINED) continue;
      if (entry.tag === TAG.MakerNote) continue; // opaque binary, not text
      const text = decodeText(await readValue(src, littleEndian, entry), entry.type);
      if (text !== null) out[entry.tag] = text;
    }
  };

  await harvest(ifd0);

  const exifPtr = ifd0.entries.find((e) => e.tag === TAG.ExifIFD);
  if (exifPtr) {
    const at = rd32(exifPtr.raw, 8, littleEndian);
    if (at >= 8 && at + 6 <= src.size) {
      await harvest(await readIfd(src, littleEndian, at, 'Exif sub-IFD'));
    }
  }
  return out;
}

module.exports = {
  TYPE,
  TYPE_SIZE,
  TAG,
  bufferSource,
  fileSource,
  readHeader,
  readIfd,
  readValue,
  readIfd0Tag,
  readTextTags,
  decodeText,
  ascii,
  userComment,
  planAppend,
  applyToBlock,
  emptyExifBlock,
  align4
};
