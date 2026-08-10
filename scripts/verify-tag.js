#!/usr/bin/env node
// verify-tag.js — prove that tagging a file does not touch its pixels.
//
//   node scripts/verify-tag.js <image> [<image> ...]
//
// For each file it copies it to a scratch directory, decodes the pixels, tags
// the copy, decodes again, and asserts the two pixel buffers are byte-identical.
// It then re-tags with the same values and asserts the FILE is byte-identical,
// which is the idempotency guarantee.
//
// This is the test that catches the failure mode that matters: a tagger that
// quietly re-encodes, degrading the master a little on every pass.
//
// Files the tool is REQUIRED to reject (BigTIFF, and anything whose extension
// disagrees with its magic bytes) are recognised as such and checked the other
// way round: the write must be refused and the file must be untouched. Without
// that, pointing this script at a whole fixture directory reports the guards
// working correctly as two failures.

'use strict';

const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const sharp = require('sharp');

const { writeTags } = require('../src/core/metadata/write-tags');
const { readKeywords, readSimple, readPrivate, NS } = require('../src/core/metadata/xmp');
const jpeg = require('../src/core/metadata/jpeg');
const png = require('../src/core/metadata/png');
const tiffMeta = require('../src/core/metadata/tiff');
const { sniffFormat, formatFromPath } = require('../src/core/formats');
const {
  bufferSource,
  readTextTags,
  readHeader,
  readIfd,
  readValue,
  TAG
} = require('../src/core/metadata/ifd');

const TAGS = {
  photographer: 'Steve Smith & Sons',
  copyright: '(c) 2026 José Smith',
  cameraMake: 'Leica',
  cameraModel: 'M6',
  lens: '50mm Summicron',
  filmStock: 'Kodak Portra 400',
  location: 'Louisville, KY',
  shootDate: '2024-05-01',
  software: 'Photo Toolset test'
};

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

let failures = 0;

function check(label, condition, detail = '') {
  const mark = condition ? 'ok  ' : 'FAIL';
  if (!condition) failures += 1;
  console.log(`  ${mark} ${label}${detail ? `  ${detail}` : ''}`);
}

async function decode(file, page = 0) {
  const image = sharp(file, { page, limitInputPixels: false });
  const meta = await image.metadata();
  const pixels = await image.raw().toBuffer();
  return { meta, hash: sha(pixels) };
}

async function readBack(file) {
  const head = await fs.readFile(file);
  const format = sniffFormat(head.subarray(0, 16));

  if (format === 'tiff') {
    const m = await tiffMeta.readMetadata(file);
    return { text: m.text, xmp: m.xmp || '' };
  }

  const m = (format === 'jpeg' ? jpeg : png).readMetadata(head);
  return {
    text: m.exif ? await readTextTags(bufferSource(m.exif)) : {},
    xmp: m.xmp || ''
  };
}

const rd32 = (buf, off, le) => (le ? buf.readUInt32LE(off) : buf.readUInt32BE(off));

/**
 * The MakerNote's raw bytes and the offset it sits at, or null if there is none.
 *
 * Both halves matter. A MakerNote is an undocumented private blob that contains
 * offsets into the enclosing EXIF block's coordinate space — "the lens serial is
 * at byte 4812". Moving the note therefore breaks it exactly as thoroughly as
 * editing it would, and neither failure makes the file unreadable: it opens
 * fine, the photo looks fine, and the camera's data is quietly wrong.
 *
 * That silence is the entire reason the writer appends rather than
 * re-serialising, so it is the one invariant most worth asserting.
 */
async function readMakerNote(file) {
  const head = await fs.readFile(file);
  const format = sniffFormat(head.subarray(0, 16));

  let block;
  if (format === 'tiff') {
    block = head; // a TIFF file *is* the EXIF structure
  } else {
    const meta = (format === 'jpeg' ? jpeg : png).readMetadata(head);
    if (!meta.exif) return null;
    block = meta.exif;
  }

  const src = bufferSource(block);
  const { littleEndian, ifd0Offset } = await readHeader(src);
  const ifd0 = await readIfd(src, littleEndian, ifd0Offset, 'IFD0');

  const pointer = ifd0.entries.find((entry) => entry.tag === TAG.ExifIFD);
  if (!pointer) return null;

  const exif = await readIfd(src, littleEndian, rd32(pointer.raw, 8, littleEndian), 'Exif');
  const note = exif.entries.find((entry) => entry.tag === TAG.MakerNote);
  if (!note) return null;

  return { at: rd32(note.raw, 8, littleEndian), bytes: await readValue(src, littleEndian, note) };
}

async function readHead(file) {
  const handle = await fs.open(file, 'r');
  try {
    const buf = Buffer.alloc(16);
    const { bytesRead } = await handle.read(buf, 0, 16, 0);
    return buf.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Decide from the bytes and the filename alone whether this is a file the tool
 * must refuse, and say why. Returns null for a file that should tag normally.
 *
 * This deliberately re-derives the answer instead of asking writeTags, because
 * a test that lets the code under test decide what the correct behaviour is
 * passes no matter what that code does.
 */
function refusalReason(file, head) {
  const format = sniffFormat(head);

  // 8-byte offsets: repointing IFD0 with a 4-byte write would corrupt it.
  if (format === 'bigtiff') return 'BigTIFF';
  if (!format) return 'not a JPEG, PNG or TIFF';

  // A renamed file. A byte-level writer must not guess which parser to use.
  const claimed = formatFromPath(file);
  if (claimed && claimed !== format) return `.${claimed} extension over ${format} bytes`;

  return null;
}

/**
 * The inverse test. A refused file must come back untouched: a guard that
 * throws only after it has already written half a header is not a guard.
 */
async function verifyRefusal(copy, reason) {
  const before = await fs.readFile(copy);

  let message = null;
  try {
    await writeTags(copy, TAGS);
  } catch (error) {
    message = error.message;
  }

  console.log(`  must be refused: ${reason}`);
  check('refused', message !== null, message || 'IT WAS ACCEPTED');
  check('left byte-identical', (await fs.readFile(copy)).equals(before));
}

async function verify(source) {
  const name = path.basename(source);
  console.log(`\n${name}`);

  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'pt-verify-'));
  const copy = path.join(scratch, name);

  try {
    await fs.copyFile(source, copy);

    // Checked before anything decodes. sharp cannot open a BigTIFF at all, so
    // decoding first would abort with sharp's error and never reach our own
    // refusal — the guard would look tested while being entirely bypassed.
    const reason = refusalReason(copy, await readHead(copy));
    if (reason) {
      await verifyRefusal(copy, reason);
      return;
    }

    const before = await decode(copy);
    const beforeBytes = await fs.readFile(copy);
    const noteBefore = await readMakerNote(copy);

    const result = await writeTags(copy, TAGS);
    console.log(`  format ${result.format}, ${beforeBytes.length} -> ${(await fs.stat(copy)).size} bytes`);
    for (const warning of result.warnings) console.log(`  warn ${warning}`);

    // --- the core claim -----------------------------------------------------
    const after = await decode(copy);
    check('pixels byte-identical', before.hash === after.hash);
    check(
      'dimensions unchanged',
      before.meta.width === after.meta.width && before.meta.height === after.meta.height,
      `${after.meta.width}x${after.meta.height}`
    );
    check('colour space unchanged', before.meta.space === after.meta.space, after.meta.space);
    check('bit depth unchanged', before.meta.depth === after.meta.depth, String(after.meta.depth));
    check(
      'ICC profile unchanged',
      Boolean(before.meta.icc) === Boolean(after.meta.icc) &&
        (!before.meta.icc || before.meta.icc.equals(after.meta.icc))
    );

    // --- tags actually landed ----------------------------------------------
    const back = await readBack(copy);
    check('Artist', back.text[TAG.Artist] === TAGS.photographer, back.text[TAG.Artist]);
    check('Copyright', back.text[TAG.Copyright] === TAGS.copyright, back.text[TAG.Copyright]);
    check('Make', back.text[TAG.Make] === TAGS.cameraMake, back.text[TAG.Make]);
    check('Model', back.text[TAG.Model] === TAGS.cameraModel, back.text[TAG.Model]);
    check('LensModel', back.text[TAG.LensModel] === TAGS.lens, back.text[TAG.LensModel]);
    check(
      'DateTimeOriginal',
      back.text[TAG.DateTimeOriginal] === '2024:05:01 00:00:00',
      back.text[TAG.DateTimeOriginal]
    );
    check(
      'UserComment (charset prefix stripped cleanly)',
      back.text[TAG.UserComment] === `Film: ${TAGS.filmStock}`,
      back.text[TAG.UserComment]
    );
    check('film stock keyword', readKeywords(back.xmp).includes(TAGS.filmStock));
    check('location', readSimple(back.xmp, NS.Iptc4xmpCore, 'Location') === TAGS.location);
    check('XMP is well-formed XML', isWellFormed(back.xmp));

    // --- the camera's private block must not have been touched OR moved ----
    if (noteBefore) {
      const noteAfter = await readMakerNote(copy);
      check('MakerNote survived', noteAfter !== null);
      if (noteAfter) {
        check(
          'MakerNote bytes identical',
          noteBefore.bytes.equals(noteAfter.bytes),
          `${noteBefore.bytes.length}B`
        );
        // Identical bytes at an identical offset is what makes the offsets
        // *inside* the note still correct. Checking the content alone would
        // pass for a note that had been relocated wholesale and thereby broken.
        check(
          'MakerNote at the same offset',
          noteBefore.at === noteAfter.at,
          `${noteBefore.at} -> ${noteAfter.at}`
        );
      }
    }

    // --- multi-page TIFFs must keep their later pages -----------------------
    if (result.format === 'tiff' && before.meta.pages > 1) {
      const pageBefore = await decode(source, 1);
      const pageAfter = await decode(copy, 1);
      check(`page 2 of ${after.meta.pages} still readable`, pageBefore.hash === pageAfter.hash);
    }

    // --- idempotency --------------------------------------------------------
    const once = await fs.readFile(copy);
    await writeTags(copy, TAGS);
    const twice = await fs.readFile(copy);
    check('re-tagging is byte-identical', once.equals(twice), `${once.length} vs ${twice.length}`);

    // --- the stash preserved the ORIGINAL camera values --------------------
    const stash = readPrivate(back.xmp).original;
    if (Object.keys(stash).length) {
      console.log(`  stashed originals: ${JSON.stringify(stash)}`);
    }

    // --- re-tagging with a different film stock swaps the keyword ----------
    await writeTags(copy, { ...TAGS, filmStock: 'Cinestill 800T' });
    const retagged = await readBack(copy);
    const keywords = readKeywords(retagged.xmp);
    check('new keyword present', keywords.includes('Cinestill 800T'));
    check('old keyword gone', !keywords.includes(TAGS.filmStock));
    check('pixels still identical after re-tag', (await decode(copy)).hash === before.hash);
    check(
      'stash still holds the ORIGINAL camera values',
      JSON.stringify(readPrivate(retagged.xmp).original) === JSON.stringify(stash)
    );
  } finally {
    await fs.rm(scratch, { recursive: true, force: true });
  }
}

function isWellFormed(xml) {
  // No XML dependency: check that every start tag has a matching end tag by
  // walking the string. Good enough to catch unescaped user text, which is the
  // failure this guards against.
  const stack = [];
  const re = /<(\/?)([A-Za-z_][\w:.-]*)([^>]*?)(\/?)>/g;
  let m;
  while ((m = re.exec(xml)) !== null) {
    if (m[1]) {
      if (stack.pop() !== m[2]) return false;
    } else if (!m[4]) {
      stack.push(m[2]);
    }
  }
  return stack.length === 0;
}

(async () => {
  const files = process.argv.slice(2);
  if (files.length === 0) {
    console.error('usage: node scripts/verify-tag.js <image> [<image> ...]');
    process.exit(2);
  }

  for (const file of files) {
    try {
      await verify(path.resolve(file));
    } catch (error) {
      failures += 1;
      console.log(`  FAIL ${error.message}`);
    }
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
})();
