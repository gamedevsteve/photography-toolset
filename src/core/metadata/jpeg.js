// jpeg.js — read and replace the metadata segments of a JPEG, losslessly.
//
// A JPEG is SOI, then a run of marker segments, then SOS followed by the
// entropy-coded scan data and EOI. Metadata lives entirely in the segments, so
// swapping them out and copying everything from SOS onward verbatim leaves the
// compressed pixels bit-for-bit untouched. Re-encoding through an image library
// would not: measured drift over three metadata-only passes was worst-pixel
// 7 -> 8 -> 10, and this file is meant to be the master that goes to Lightroom.

'use strict';

const SOI = 0xd8;
const SOS = 0xda;
const EOI = 0xd9;
const APP0 = 0xe0;
const APP1 = 0xe1;
const APP2 = 0xe2;
const APP13 = 0xed;

const EXIF_PREAMBLE = Buffer.from('Exif\0\0', 'latin1');
const XMP_PREAMBLE = Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1');
const XMP_EXT_PREAMBLE = Buffer.from('http://ns.adobe.com/xmp/extension/\0', 'latin1');

// A segment's length field is 16 bits and counts itself, so a payload can never
// exceed 65533 bytes. There is no "continue in the next segment" for Exif.
const MAX_PAYLOAD = 0xffff - 2;

const startsWith = (buf, prefix) =>
  buf.length >= prefix.length && buf.subarray(0, prefix.length).equals(prefix);

function isExifSegment(segment) {
  return segment.marker === APP1 && startsWith(segment.payload, EXIF_PREAMBLE);
}

function isXmpSegment(segment) {
  return (
    segment.marker === APP1 &&
    (startsWith(segment.payload, XMP_PREAMBLE) || startsWith(segment.payload, XMP_EXT_PREAMBLE))
  );
}

/**
 * Walk the marker segments up to (not including) the first SOS.
 * @returns { segments, tailOffset } where tailOffset is the first byte of SOS.
 */
function walk(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== SOI) {
    throw new Error('Not a JPEG: missing start-of-image marker.');
  }

  const segments = [];
  let at = 2;

  while (at < buf.length) {
    if (buf[at] !== 0xff) throw new Error(`Corrupt JPEG: expected a marker at byte ${at}.`);

    // Markers may be preceded by any number of 0xFF fill bytes.
    let markerAt = at;
    while (markerAt < buf.length && buf[markerAt] === 0xff) markerAt++;
    if (markerAt >= buf.length) throw new Error('Corrupt JPEG: truncated marker.');

    const marker = buf[markerAt];

    if (marker === SOS || marker === EOI) return { segments, tailOffset: at };

    // Standalone markers carry no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      at = markerAt + 1;
      continue;
    }

    const lengthAt = markerAt + 1;
    if (lengthAt + 2 > buf.length) throw new Error('Corrupt JPEG: truncated segment length.');
    const length = buf.readUInt16BE(lengthAt);
    if (length < 2 || lengthAt + length > buf.length) {
      throw new Error(`Corrupt JPEG: bad segment length at byte ${lengthAt}.`);
    }

    segments.push({
      marker,
      start: at,
      end: lengthAt + length,
      payload: buf.subarray(lengthAt + 2, lengthAt + length)
    });
    at = lengthAt + length;
  }

  throw new Error('Corrupt JPEG: no start-of-scan marker found.');
}

function readMetadata(buf) {
  const { segments } = walk(buf);

  const exifSegment = segments.find(isExifSegment);
  const xmpSegment = segments.find(
    (s) => s.marker === APP1 && startsWith(s.payload, XMP_PREAMBLE)
  );

  const warnings = [];
  if (segments.some((s) => s.marker === APP2 && startsWith(s.payload, Buffer.from('MPF\0', 'latin1')))) {
    warnings.push(
      'Contains an MPF (multi-picture) segment holding absolute file offsets; it is left as-is and may no longer resolve.'
    );
  }
  if (
    segments.some(
      (s) => s.marker === APP13 && startsWith(s.payload, Buffer.from('Photoshop 3.0\0', 'latin1'))
    )
  ) {
    warnings.push(
      'Contains legacy IPTC-IIM metadata that this tool does not update; Adobe Bridge may show the older values.'
    );
  }
  if (segments.some((s) => s.marker === APP1 && startsWith(s.payload, XMP_EXT_PREAMBLE))) {
    warnings.push('Extended XMP was present and has been replaced by a single standard XMP packet.');
  }

  return {
    exif: exifSegment ? exifSegment.payload.subarray(EXIF_PREAMBLE.length) : null,
    xmp: xmpSegment ? xmpSegment.payload.subarray(XMP_PREAMBLE.length).toString('utf8') : null,
    warnings
  };
}

function makeSegment(marker, payload) {
  if (payload.length > MAX_PAYLOAD) {
    throw new Error(
      `Metadata is ${payload.length} bytes, over JPEG's ${MAX_PAYLOAD}-byte per-segment limit. ` +
        'Shorten the text fields, or the file would have to be truncated silently.'
    );
  }
  const header = Buffer.alloc(4);
  header[0] = 0xff;
  header[1] = marker;
  header.writeUInt16BE(payload.length + 2, 2);
  return Buffer.concat([header, payload]);
}

/**
 * Return a new JPEG with our Exif and XMP segments in place of any existing ones.
 * Every other segment, and all scan data, is copied byte-for-byte.
 */
function writeMetadata(buf, { exif, xmp }) {
  const { segments, tailOffset } = walk(buf);
  const kept = segments.filter((s) => !isExifSegment(s) && !isXmpSegment(s));

  const out = [Buffer.from([0xff, SOI])];

  // JFIF (APP0), if present, must stay first — some readers require it there.
  let i = 0;
  while (i < kept.length && kept[i].marker === APP0) {
    out.push(buf.subarray(kept[i].start, kept[i].end));
    i++;
  }

  if (exif) out.push(makeSegment(APP1, Buffer.concat([EXIF_PREAMBLE, exif])));
  if (xmp) out.push(makeSegment(APP1, Buffer.concat([XMP_PREAMBLE, Buffer.from(xmp, 'utf8')])));

  for (; i < kept.length; i++) out.push(buf.subarray(kept[i].start, kept[i].end));

  // SOS, the entropy-coded data and EOI, verbatim. This is the whole point.
  out.push(buf.subarray(tailOffset));

  return Buffer.concat(out);
}

// The byte range that must be identical before and after a write, for verification.
function scanRange(buf) {
  return walk(buf).tailOffset;
}

module.exports = { walk, readMetadata, writeMetadata, scanRange, MAX_PAYLOAD };
