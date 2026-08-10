// inspect.js — everything the renderer needs to know about one image.
//
// Chromium cannot display TIFFs at all, and decoding a 50MP JPEG in the
// renderer would jank the UI. So sharp produces a small preview here, in the
// main process, and we ship it over IPC as a data URL.
//
// sharp's decode/resize runs on libvips' own thread pool, so this does not
// block the Electron main thread, and the renderer is a separate process
// anyway — the UI stays responsive throughout.

const sharp = require('sharp');
const path = require('node:path');

const PREVIEW_MAX_EDGE = 1400; // plenty for a preview pane on a Retina display

async function describeImage(filePath) {
  const meta = await sharp(filePath, { failOn: 'error' }).metadata();

  // meta.width/height are PRE-rotation (what sharp will extend).
  // meta.autoOrient.* is what a human actually SEES. The preview needs the
  // latter, so a portrait photo doesn't preview as a landscape.
  const displayed = meta.autoOrient || { width: meta.width, height: meta.height };

  const preview = sharp(filePath, { failOn: 'error' })
    .autoOrient() // preview ONLY: bake in the rotation so the <img> looks right
    .resize({
      width: PREVIEW_MAX_EDGE,
      height: PREVIEW_MAX_EDGE,
      fit: 'inside',
      withoutEnlargement: true
    });

  // Keep alpha in the preview so transparent areas show the white frame behind
  // them — which is exactly what the real output does.
  const buffer = meta.hasAlpha
    ? await preview.png({ compressionLevel: 6 }).toBuffer()
    : await preview.jpeg({ quality: 82 }).toBuffer();

  const mime = meta.hasAlpha ? 'image/png' : 'image/jpeg';

  return {
    path: filePath,
    name: path.basename(filePath),
    format: meta.format,
    orientation: meta.orientation || 1,
    hasAlpha: !!meta.hasAlpha,

    pixelWidth: meta.width, // stored, pre-rotation
    pixelHeight: meta.height,
    displayWidth: displayed.width, // orientation-corrected — use this for layout
    displayHeight: displayed.height,

    previewDataUrl: `data:${mime};base64,${buffer.toString('base64')}`
  };
}

module.exports = { describeImage, PREVIEW_MAX_EDGE };
