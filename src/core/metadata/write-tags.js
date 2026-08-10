// write-tags.js — the one entry point for tagging a file.
//
// Sniffs the format, turns the user's fields into EXIF entries and an XMP
// packet, dispatches to the right byte-level writer, then reads the result back
// to prove it worked. No image decoding happens anywhere in here.

'use strict';

const fs = require('node:fs/promises');

const { sniffFormat, formatFromPath } = require('../formats');
const { replaceFile } = require('../atomic-write');
const { buildXmp, readKeywords, readSimple, NS } = require('./xmp');
const ifd = require('./ifd');
const jpeg = require('./jpeg');
const png = require('./png');
const tiff = require('./tiff');

const { TAG, TYPE, ascii, userComment, bufferSource, applyToBlock, readTextTags } = ifd;

// Which EXIF tag each field lands in, and what a displaced value is called when
// we stash it in XMP.
const TAG_NAMES = {
  [TAG.Make]: 'Make',
  [TAG.Model]: 'Model',
  [TAG.Artist]: 'Artist',
  [TAG.Copyright]: 'Copyright',
  [TAG.Software]: 'Software',
  [TAG.DateTimeOriginal]: 'DateTimeOriginal',
  [TAG.LensModel]: 'LensModel',
  [TAG.UserComment]: 'UserComment'
};

// ---------------------------------------------------------------------------
// Field normalisation
// ---------------------------------------------------------------------------

const clean = (value) => (typeof value === 'string' ? value.trim() : '');

/**
 * EXIF wants "YYYY:MM:DD HH:MM:SS", XMP wants "YYYY-MM-DD". Both are produced
 * by rearranging the characters of the input string.
 *
 * We never call `new Date()` here. `new Date('2024-05-01')` is parsed as UTC
 * midnight, which prints as 2024-04-30 in every US timezone — a silent one-day
 * error on every photo, and the user typed the date themselves so there is no
 * timezone question to answer in the first place.
 */
function parseShootDate(value) {
  const text = clean(value);
  if (!text) return { xmp: '', exif: '' };

  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (!m) throw new Error(`Shoot date must be YYYY-MM-DD, got "${text}".`);

  const [, year, month, day] = m;
  if (Number(month) < 1 || Number(month) > 12 || Number(day) < 1 || Number(day) > 31) {
    throw new Error(`Shoot date "${text}" is not a real date.`);
  }
  return { xmp: `${year}-${month}-${day}`, exif: `${year}:${month}:${day} 00:00:00` };
}

function normaliseTags(input) {
  const date = parseShootDate(input.shootDate);
  return {
    photographer: clean(input.photographer),
    copyright: clean(input.copyright),
    cameraMake: clean(input.cameraMake),
    cameraModel: clean(input.cameraModel),
    lens: clean(input.lens),
    filmStock: clean(input.filmStock),
    location: clean(input.location),
    shootDate: date.xmp,
    exifDate: date.exif,
    software: clean(input.software) || 'Photo Toolset'
  };
}

function hasAnyValue(tags) {
  return ['photographer', 'copyright', 'cameraMake', 'cameraModel', 'lens', 'filmStock', 'location', 'shootDate']
    .some((key) => tags[key]);
}

// ---------------------------------------------------------------------------
// Building the EXIF write request
// ---------------------------------------------------------------------------

function buildRequest(tags, { xmpPacket = null } = {}) {
  const ifd0 = {};
  const exif = {};

  const put = (target, tag, value) => {
    if (value) target[tag] = { type: TYPE.ASCII, data: ascii(value) };
  };

  put(ifd0, TAG.Make, tags.cameraMake);
  put(ifd0, TAG.Model, tags.cameraModel);
  put(ifd0, TAG.Artist, tags.photographer);
  put(ifd0, TAG.Copyright, tags.copyright);
  put(ifd0, TAG.Software, tags.software);

  put(exif, TAG.DateTimeOriginal, tags.exifDate);
  put(exif, TAG.LensModel, tags.lens);
  if (tags.filmStock) {
    exif[TAG.UserComment] = { type: TYPE.UNDEFINED, data: userComment(`Film: ${tags.filmStock}`) };
  }

  // TIFF has no APP1 segment, so its XMP packet is an IFD0 tag.
  if (xmpPacket) {
    ifd0[tiff.XMP_TAG] = { type: TYPE.BYTE, data: Buffer.from(xmpPacket, 'utf8') };
  }

  return { ifd0, exif };
}

// The exact text each EXIF tag should hold after a successful write. Drives
// both the displacement stash and verification, so the two cannot drift apart.
function expectedExifText(tags) {
  const expected = {};
  if (tags.cameraMake) expected[TAG.Make] = tags.cameraMake;
  if (tags.cameraModel) expected[TAG.Model] = tags.cameraModel;
  if (tags.photographer) expected[TAG.Artist] = tags.photographer;
  if (tags.copyright) expected[TAG.Copyright] = tags.copyright;
  if (tags.software) expected[TAG.Software] = tags.software;
  if (tags.exifDate) expected[TAG.DateTimeOriginal] = tags.exifDate;
  if (tags.lens) expected[TAG.LensModel] = tags.lens;
  if (tags.filmStock) expected[TAG.UserComment] = `Film: ${tags.filmStock}`;
  return expected;
}

// What this write is about to overwrite. Stashing these in XMP is what makes an
// in-place overwrite recoverable without keeping a copy of every file.
//
// A value that already matches what we are writing is not displaced — nothing
// is being lost — so it is not worth recording.
function displacedFrom(existingText, tags) {
  const out = {};
  for (const [tag, value] of Object.entries(expectedExifText(tags))) {
    const current = existingText[tag];
    if (TAG_NAMES[tag] && current && current !== value) out[TAG_NAMES[tag]] = current;
  }
  return out;
}

function checkTags(actual, tags, xmpPacket) {
  for (const [tag, value] of Object.entries(expectedExifText(tags))) {
    if (actual[tag] !== value) {
      throw new Error(
        `Verification failed: EXIF tag 0x${Number(tag).toString(16)} reads ` +
          `"${actual[tag] ?? '(missing)'}" but should be "${value}".`
      );
    }
  }

  if (tags.filmStock && !readKeywords(xmpPacket).includes(tags.filmStock)) {
    throw new Error('Verification failed: the film stock keyword is missing from the XMP packet.');
  }
  if (tags.location && readSimple(xmpPacket, NS.Iptc4xmpCore, 'Location') !== tags.location) {
    throw new Error('Verification failed: the location is missing from the XMP packet.');
  }
}

// ---------------------------------------------------------------------------
// Per-format paths
// ---------------------------------------------------------------------------

async function tagBuffered(filePath, format, tags) {
  const codec = format === 'jpeg' ? jpeg : png;
  const before = await fs.readFile(filePath);
  const current = codec.readMetadata(before);

  const existingText = current.exif ? await readTextTags(bufferSource(current.exif)) : {};
  const request = buildRequest(tags);
  const xmpPacket = buildXmp({
    existingXmp: current.xmp,
    tags,
    displaced: displacedFrom(existingText, tags)
  });

  const exifBlock = await applyToBlock(current.exif, request);
  const after = codec.writeMetadata(before, { exif: exifBlock, xmp: xmpPacket });

  // Re-tagging with the same values produces the same bytes; skip the write so
  // mtime and the on-disk inode stay untouched.
  if (after.equals(before)) {
    return { changed: false, warnings: current.warnings, xmpPacket, exifBlock };
  }

  // The bytes that must not have moved: the entropy-coded scan (JPEG) or the
  // IDAT payloads (PNG). Compare them before anything reaches the disk.
  if (format === 'jpeg') {
    if (!after.subarray(jpeg.scanRange(after)).equals(before.subarray(jpeg.scanRange(before)))) {
      throw new Error('Refusing to write: the JPEG scan data changed.');
    }
  } else if (!png.pixelBytes(after).equals(png.pixelBytes(before))) {
    throw new Error('Refusing to write: the PNG image data changed.');
  }

  await replaceFile(filePath, after);
  return { changed: true, warnings: current.warnings, xmpPacket, exifBlock };
}

async function tagTiff(filePath, tags) {
  const current = await tiff.readMetadata(filePath);
  const xmpPacket = buildXmp({
    existingXmp: current.xmp,
    tags,
    displaced: displacedFrom(current.text, tags)
  });

  const stat = await fs.stat(filePath);
  const changed = await tiff.writeMetadata(filePath, buildRequest(tags, { xmpPacket }));
  if (changed) await fs.utimes(filePath, stat.atime, stat.mtime);

  return { changed, warnings: current.warnings, xmpPacket };
}

// ---------------------------------------------------------------------------

/**
 * Write film metadata into an image, in place, without touching its pixels.
 *
 * @param filePath absolute path to a JPEG, PNG or TIFF
 * @param rawTags  { photographer, copyright, cameraMake, cameraModel, lens,
 *                   filmStock, location, shootDate, software }
 * @returns { format, changed, warnings }
 */
async function writeTags(filePath, rawTags) {
  const tags = normaliseTags(rawTags);
  if (!hasAnyValue(tags)) throw new Error('No metadata fields were filled in.');

  const handle = await fs.open(filePath, 'r');
  let head;
  try {
    head = Buffer.alloc(16);
    const { bytesRead } = await handle.read(head, 0, 16, 0);
    head = head.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }

  const format = sniffFormat(head);
  if (format === 'bigtiff') {
    throw new Error('BigTIFF is not supported: its 8-byte offsets cannot be safely repointed.');
  }
  if (!format) throw new Error('Unrecognised image format (not a JPEG, PNG or TIFF).');

  // A .jpg that is really a PNG means someone renamed it, and a byte-level
  // writer must not guess. This is the only format check in the metadata path.
  const claimed = formatFromPath(filePath);
  if (claimed && claimed !== format) {
    throw new Error(`File claims to be ${claimed} but its contents are ${format}.`);
  }

  const result =
    format === 'tiff' ? await tagTiff(filePath, tags) : await tagBuffered(filePath, format, tags);

  // Verify against what is actually on disk, not against what we intended to
  // write. This turns silent corruption into a loud per-file failure.
  if (format === 'tiff') {
    const back = await tiff.readMetadata(filePath);
    checkTags(back.text, tags, back.xmp || '');
  } else {
    const back = (format === 'jpeg' ? jpeg : png).readMetadata(await fs.readFile(filePath));
    const text = back.exif ? await readTextTags(bufferSource(back.exif)) : {};
    checkTags(text, tags, back.xmp || '');
  }

  return { format, changed: result.changed, warnings: result.warnings };
}

module.exports = { writeTags, normaliseTags, parseShootDate, buildRequest, hasAnyValue };
