// instagram.js — export a bordered photo onto a fixed Instagram canvas.
//
// Two operations that differ only in name, folder and target size, so they are
// built by one factory. See border.js for what the operation contract means.
//
// The order of operations the user asked for is:
//
//   1. pick a border width
//   2. add the border
//   3. expand the canvas to 4:5 / 9:16
//   4. resize to 1080x1350 / 1080x1920
//
// Those four steps CANNOT be four pipeline calls, because sharp ignores JS call
// order: it always resizes before it extends. Writing .extend().resize() would
// shrink the image and then paint a full-size border around it. So steps 2-4 are
// worked out on paper by geometry.planFrame() and emitted as one resize plus one
// extend — arithmetically identical to doing them in order, and the only version
// sharp will actually execute correctly.

const { planFrame, WHITE } = require('../geometry');

function instagramOperation({ id, label, runLabel, outputFolder, width, height }) {
  return {
    id,
    label,
    description: `Adds a white border, then fits the photo to a ${width}×${height} canvas.`,
    runLabel,

    // Decodes and re-encodes, so it must never be pointed at the originals.
    mode: 'pixels',

    // Must also appear in paths.js OUTPUT_FOLDER_NAMES. index.js asserts it.
    outputFolder,

    // Always JPEG, whatever came in. These operations produce an upload, not a
    // master: Instagram will not accept a TIFF. This is the one place the
    // "output format follows input" rule in formats.js is broken, deliberately.
    outputFormat: 'jpeg',

    // Bake in the EXIF rotation before planning. Unlike a uniform border, a
    // fixed-aspect canvas is not rotation-invariant, and a surviving Orientation
    // tag would make an exactly-1080x1350 file display as 1350x1080. The long
    // comment in run-operation.js explains why this is opt-in per operation.
    autoOrient: true,

    // The output canvas. The renderer reads this to shape the live preview, so
    // 4:5 and 9:16 need no special-casing there.
    frame: { width, height },

    params: [
      {
        name: 'percent',
        label: 'Border width (% of shorter side)',
        type: 'number',
        default: 7,
        min: 0,
        max: 25,
        step: 0.1,
        cliFlag: '-p, --percent <number>',
        cliHelp: 'border width as a percentage of the shorter side'
      }
    ],

    plan(size, params) {
      return planFrame(size, { percent: params.percent, width, height });
    },

    apply(pipeline, plan) {
      return (
        pipeline
          // The dimensions already preserve the source aspect ratio, so 'fill'
          // cannot distort anything — it just means "these exact numbers, no
          // crop, no letterbox of sharp's own". Letterboxing is ours to do,
          // below, because only we know the border has to merge into it.
          .resize(plan.imageWidth, plan.imageHeight, {
            fit: 'fill',
            kernel: 'lanczos3'
          })
          // One extend for the border AND the letterbox bands. They are the same
          // white, and planFrame guarantees every side is at least the scaled
          // border, so drawing them separately would only add a seam.
          .extend({
            top: plan.pad.top,
            bottom: plan.pad.bottom,
            left: plan.pad.left,
            right: plan.pad.right,
            extendWith: 'background',
            background: WHITE
          })
      );
    },

    describeResult(result) {
      return `${result.outputWidth}×${result.outputHeight} (border ${result.border}px)`;
    }
  };
}

module.exports = {
  post: instagramOperation({
    id: 'ig-post',
    label: 'IG Post (4:5)',
    runLabel: 'Make IG Posts',
    outputFolder: 'instagram-posts',
    width: 1080,
    height: 1350
  }),

  story: instagramOperation({
    id: 'ig-story',
    label: 'IG Story (9:16)',
    runLabel: 'Make IG Stories',
    outputFolder: 'instagram-stories',
    width: 1080,
    height: 1920
  })
};
