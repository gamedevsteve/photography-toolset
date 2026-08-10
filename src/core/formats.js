// formats.js — which files we accept, and how we re-encode them.

const path = require('node:path');

// Extension -> sharp format id.
//
// Output format follows the input BY DEFAULT. An operation may override it with
// `outputFormat` — see run-operation.js. Only the Instagram operations do, and
// only because they exist to produce an upload rather than a master: Instagram
// will not take a TIFF.
const EXTENSION_TO_FORMAT = {
  '.jpg': 'jpeg',
  '.jpeg': 'jpeg',
  '.png': 'png',
  '.tif': 'tiff',
  '.tiff': 'tiff'
};

const SUPPORTED_EXTENSIONS = Object.keys(EXTENSION_TO_FORMAT);

function formatFromPath(filePath) {
  return EXTENSION_TO_FORMAT[path.extname(filePath).toLowerCase()] || null;
}

function isSupported(filePath) {
  return formatFromPath(filePath) !== null;
}

// The canonical extension for a format, for when an operation forces its output
// format and the input's own extension would be a lie.
//
// Derived from the table above rather than written out a second time, so the two
// cannot drift apart. Several extensions map to one format, and the FIRST wins:
// .jpg over .jpeg, .tif over .tiff.
const FORMAT_TO_EXTENSION = {};
for (const [ext, format] of Object.entries(EXTENSION_TO_FORMAT)) {
  if (!(format in FORMAT_TO_EXTENSION)) FORMAT_TO_EXTENSION[format] = ext;
}

function extensionForFormat(format) {
  return FORMAT_TO_EXTENSION[format] || null;
}

// Identify a file by its leading bytes rather than its name.
//
// The pixel path can rely on sharp to reject anything it cannot decode. The
// metadata path never decodes the image, so this magic-byte check is the ONLY
// thing standing between a mislabelled file and a byte-level writer editing it
// as though it were a JPEG. Returns 'bigtiff' distinctly so callers can refuse
// it with a useful message instead of a generic parse error.
function sniffFormat(head) {
  if (!head || head.length < 8) return null;

  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return 'jpeg';

  const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  if (PNG.every((b, i) => head[i] === b)) return 'png';

  const order = head.toString('latin1', 0, 2);
  if (order === 'II' || order === 'MM') {
    const magic = order === 'II' ? head.readUInt16LE(2) : head.readUInt16BE(2);
    if (magic === 42) return 'tiff';
    if (magic === 43) return 'bigtiff';
  }

  return null;
}

// High-quality settings. Adding a border means the file MUST be re-encoded, so
// the goal here is "visually indistinguishable from the original", not "small".
function encoderOptionsFor(format) {
  switch (format) {
    case 'jpeg':
      return {
        quality: 95, // visually lossless for photographic content
        chromaSubsampling: '4:4:4', // sharp defaults to 4:2:0, which loses colour detail
        progressive: false,
        mozjpeg: false // smaller but slower; not worth it here
      };

    case 'png':
      return {
        compressionLevel: 9, // lossless: only affects file size and time
        adaptiveFiltering: true,
        palette: false // never quantise a photo down to 256 colours
      };

    case 'tiff':
      // IMPORTANT: sharp's TIFF default is compression:'jpeg', which is LOSSY.
      // LZW with a horizontal predictor is lossless and widely readable.
      return {
        compression: 'lzw',
        predictor: 'horizontal'
      };

    default:
      return {};
  }
}

module.exports = {
  SUPPORTED_EXTENSIONS,
  formatFromPath,
  extensionForFormat,
  isSupported,
  sniffFormat,
  encoderOptionsFor
};
