// png.js — read and replace the metadata chunks of a PNG, losslessly.
//
// A PNG is a signature followed by length/type/data/CRC chunks. IDAT holds the
// compressed pixels; we never touch it. Metadata goes in eXIf (raw TIFF
// structure) and an iTXt chunk keyed "XML:com.adobe.xmp".
//
// Older writers put XMP in tEXt or zTXt under the same keyword. Those are
// stripped too — leaving one behind means some readers see the stale copy and
// others see ours, which is worse than either alone.

'use strict';

const zlib = require('node:zlib');

const SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const XMP_KEYWORD = 'XML:com.adobe.xmp';
const EXIF_PREAMBLE = Buffer.from('Exif\0\0', 'latin1');

// ---------------------------------------------------------------------------
// CRC32 (the PNG polynomial, same as zlib's)
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

// ---------------------------------------------------------------------------

function walk(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIGNATURE)) {
    throw new Error('Not a PNG: bad signature.');
  }

  const chunks = [];
  let at = 8;

  while (at + 8 <= buf.length) {
    const length = buf.readUInt32BE(at);
    if (length > 0x7fffffff || at + 12 + length > buf.length) {
      throw new Error(`Corrupt PNG: bad chunk length at byte ${at}.`);
    }
    const type = buf.toString('latin1', at + 4, at + 8);
    chunks.push({
      type,
      start: at,
      end: at + 12 + length,
      data: buf.subarray(at + 8, at + 8 + length)
    });
    at += 12 + length;
    if (type === 'IEND') break;
  }

  if (!chunks.some((c) => c.type === 'IHDR')) throw new Error('Corrupt PNG: no IHDR chunk.');
  if (!chunks.some((c) => c.type === 'IDAT')) throw new Error('Corrupt PNG: no IDAT chunk.');
  return chunks;
}

// Does this text chunk hold XMP? Keyword is NUL-terminated in every variant.
function isXmpText(chunk) {
  if (chunk.type !== 'iTXt' && chunk.type !== 'tEXt' && chunk.type !== 'zTXt') return false;
  const nul = chunk.data.indexOf(0);
  return nul > 0 && chunk.data.toString('latin1', 0, nul) === XMP_KEYWORD;
}

function decodeXmpText(chunk) {
  const nul = chunk.data.indexOf(0);
  const rest = chunk.data.subarray(nul + 1);

  if (chunk.type === 'tEXt') return rest.toString('utf8');
  if (chunk.type === 'zTXt') {
    // one compression-method byte, then a zlib stream
    try {
      return zlib.inflateSync(rest.subarray(1)).toString('utf8');
    } catch {
      return null;
    }
  }

  // iTXt: compressionFlag, compressionMethod, languageTag\0, translatedKeyword\0, text
  const compressed = rest[0] === 1;
  let cursor = 2;
  cursor = rest.indexOf(0, cursor) + 1; // end of language tag
  cursor = rest.indexOf(0, cursor) + 1; // end of translated keyword
  const text = rest.subarray(cursor);
  if (!compressed) return text.toString('utf8');
  try {
    return zlib.inflateSync(text).toString('utf8');
  } catch {
    return null;
  }
}

function readMetadata(buf) {
  const chunks = walk(buf);

  const exifChunk = chunks.find((c) => c.type === 'eXIf');
  const xmpChunk = chunks.find(isXmpText);

  let exif = exifChunk ? exifChunk.data : null;
  // The spec says eXIf holds the TIFF structure with no "Exif\0\0" preamble,
  // but some writers include it anyway. Accept both.
  if (exif && exif.length > 6 && exif.subarray(0, 6).equals(EXIF_PREAMBLE)) {
    exif = exif.subarray(6);
  }

  return { exif, xmp: xmpChunk ? decodeXmpText(xmpChunk) : null, warnings: [] };
}

function makeChunk(type, data) {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 'latin1');
  data.copy(out, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

function makeXmpChunk(xmp) {
  // Uncompressed iTXt: keyword\0 compressionFlag compressionMethod language\0
  // translatedKeyword\0 text. Uncompressed so the packet stays greppable and
  // readable by tools that skip compressed text chunks.
  return makeChunk(
    'iTXt',
    Buffer.concat([
      Buffer.from(XMP_KEYWORD, 'latin1'),
      Buffer.from([0, 0, 0, 0, 0]),
      Buffer.from(xmp, 'utf8')
    ])
  );
}

function writeMetadata(buf, { exif, xmp }) {
  const chunks = walk(buf);
  const out = [SIGNATURE];

  let inserted = false;
  for (const chunk of chunks) {
    if (chunk.type === 'eXIf' || isXmpText(chunk)) continue;

    // Both eXIf and iTXt must appear before the image data.
    if (chunk.type === 'IDAT' && !inserted) {
      if (exif) out.push(makeChunk('eXIf', exif));
      if (xmp) out.push(makeXmpChunk(xmp));
      inserted = true;
    }
    out.push(buf.subarray(chunk.start, chunk.end));
  }

  return Buffer.concat(out);
}

// The concatenated IDAT payloads — the pixels — for verification.
function pixelBytes(buf) {
  return Buffer.concat(walk(buf).filter((c) => c.type === 'IDAT').map((c) => c.data));
}

module.exports = { walk, readMetadata, writeMetadata, pixelBytes, crc32 };
