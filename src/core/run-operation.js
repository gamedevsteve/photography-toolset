// run-operation.js — process exactly one file.
//
// This is the most important file in the project. The commented decisions below
// are load-bearing; changing them silently degrades people's photos.
//
// There are two kinds of operation, distinguished by `operation.mode`:
//
//   'pixels'   — decode, transform, re-encode. Writes a new file. (border)
//   'metadata' — edit the file's bytes in place. Never decodes. (tag)
//
// The split exists because re-encoding to change a text field is unacceptable
// when the file is a master headed for Lightroom.

const sharp = require('sharp');
const { formatFromPath, encoderOptionsFor } = require('./formats');
const { WHITE } = require('./geometry');

// 50MP TIFFs are normal here. sharp's own guard is ~268MP; we raise it a little
// and state it explicitly so nobody has to wonder where a limit came from.
const MAX_INPUT_PIXELS = 500_000_000;

async function runOperation({ operation, params, inputPath, outputPath }) {
  // Metadata operations bail out here, before sharp is ever constructed. This
  // is the whole point of the mode flag: no decode, no re-encode, no drift.
  if (operation.mode === 'metadata') {
    return operation.run({ inputPath, params });
  }

  const image = sharp(inputPath, {
    limitInputPixels: MAX_INPUT_PIXELS,
    // Default is 'warning', which throws on slightly-imperfect-but-readable
    // files. 'error' is more forgiving and still refuses genuinely broken ones.
    failOn: 'error'
  });

  const meta = await image.metadata();

  // White is not reliably white in a CMYK pipeline, so refuse rather than
  // produce a subtly wrong border.
  if (meta.space === 'cmyk') {
    throw new Error('CMYK images are not supported.');
  }

  // The format we will WRITE. Normally the input's own, but an operation may
  // force one — see formats.js.
  const format = operation.outputFormat || formatFromPath(inputPath);

  // ---------------------------------------------------------------------------
  // ORIENTATION — read this before changing anything.
  //
  // By default we deliberately do NOT call .rotate() or .autoOrient(). Three
  // reasons, all specific to a uniform border:
  //
  //  1. A uniform border is rotation-invariant. Adding N pixels to all four
  //     edges looks the same whether the pixels are stored upright or sideways.
  //  2. .autoOrient() physically rotates the pixels and DELETES the EXIF
  //     Orientation tag — metadata we were specifically asked to preserve.
  //  3. Rotating a 50MP image is a full pixel transpose. Pure waste.
  //
  // keepMetadata() below copies the Orientation tag through unchanged, so
  // Preview/Photos/Lightroom display the output exactly like the input, plus a
  // border. meta.width/height are PRE-rotation, which is precisely what
  // extend() operates on — so they are the right numbers to plan with.
  //
  // NONE of that holds for an operation targeting a fixed aspect ratio, which
  // opts in with `autoOrient: true`. There it fails twice over:
  //
  //  1. A portrait photo stored as landscape pixels with Orientation=6 would be
  //     letterboxed against the wrong axis — bands on the sides instead of top
  //     and bottom.
  //  2. Worse, the file really is 1080x1350, but a surviving Orientation=6 makes
  //     every viewer display it as 1350x1080. The output looks right on disk and
  //     wrong the moment it is posted.
  //
  // So those operations bake the rotation into the pixels and plan against the
  // DISPLAY dimensions. Losing the Orientation tag is the point: the pixels no
  // longer need correcting, and a stale tag would re-rotate them.
  // ---------------------------------------------------------------------------
  let pipeline = image;
  let size = { width: meta.width, height: meta.height };

  if (operation.autoOrient) {
    pipeline = pipeline.autoOrient();
    // meta.autoOrient is the post-rotation size; it equals meta.width/height
    // when there is no Orientation tag, so this needs no fallback branch.
    size = { width: meta.autoOrient.width, height: meta.autoOrient.height };
  }

  // A JPEG has no alpha channel. Encoding a transparent PNG straight to JPEG
  // drops the channel and leaves whatever was underneath — normally BLACK — so
  // composite onto white first. sharp runs flatten before resize regardless of
  // call order, which is exactly where it belongs.
  if (format === 'jpeg' && meta.hasAlpha) {
    pipeline = pipeline.flatten({ background: WHITE });
  }

  const plan = operation.plan(size, params);

  if (plan.tooLarge) {
    throw new Error(
      "The border would exceed sharp's 10000px per-edge limit. Reduce the percentage."
    );
  }

  pipeline = operation.apply(pipeline, plan, params);

  // Preserve 16-bit sources rather than silently flattening them to 8-bit.
  // (Only relevant for 16-bit TIFF/PNG; a harmless no-op otherwise.)
  //
  // Skipped when writing JPEG, which is 8-bit by definition: asking for a 16-bit
  // pipeline there costs memory to produce a file that cannot hold the extra
  // precision anyway.
  if (format !== 'jpeg' && meta.depth === 'ushort' && meta.channels >= 3) {
    pipeline = pipeline.pipelineColourspace('rgb16').toColourspace('rgb16');
  }

  // ---------------------------------------------------------------------------
  // METADATA — keepMetadata(), NOT withMetadata().
  //
  //  keepMetadata()  (sharp >= 0.33) keeps EXIF + ICC + XMP + IPTC verbatim and
  //                  performs NO colour conversion. This is what we want.
  //  withMetadata()  keeps EXIF/XMP/IPTC but CONVERTS THE PIXELS TO sRGB and
  //                  attaches an sRGB profile — silently wrecking an Adobe RGB
  //                  or Display P3 photo.
  //
  // sharp's default (calling neither) is worse still: convert to sRGB AND strip
  // everything, including the ICC profile.
  //
  // Footnote: pure white is (255,255,255) in every RGB working space, so the
  // border colour is correct regardless of the embedded profile.
  // ---------------------------------------------------------------------------
  pipeline = pipeline.keepMetadata();

  pipeline = pipeline.toFormat(format, encoderOptionsFor(format));

  const info = await pipeline.toFile(outputPath);

  return {
    // The size the user sees, which is the size we planned against.
    inputWidth: size.width,
    inputHeight: size.height,
    outputWidth: info.width,
    outputHeight: info.height,
    // The border AS IT APPEARS IN THE OUTPUT. Identical to the planned border
    // when nothing is scaled; for a fixed canvas the plan's border is in
    // original pixels and gets scaled down with the photo.
    border: plan.borderScaled ?? plan.border,
    bytes: info.size
  };
}

module.exports = { runOperation };
