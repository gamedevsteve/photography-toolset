// geometry.js
//
// Pure maths. No sharp, no DOM, no Node APIs.
//
// This file is loaded TWICE:
//   - by Node (core + CLI)      via require('./geometry')
//   - by the Electron renderer  via <script src="../../core/geometry.js">
// The small wrapper below is what makes that possible without a bundler.
//
// The live preview and the real sharp output both call planBorder(), so the
// preview cannot drift out of sync with what actually gets saved.

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api; // Node
  else root.PhotoToolsetGeometry = api; // browser
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  // sharp's extend() accepts 0..10000 px per edge.
  const MAX_BORDER_PX = 10000;

  // alpha:1 => OPAQUE, even on PNGs. Shared by every operation that paints
  // background, so "white" can never mean two slightly different things.
  const WHITE = { r: 255, g: 255, b: 255, alpha: 1 };

  /**
   * How thick is the border, in real image pixels?
   *
   * The border is a percentage of the SHORTER side, so it comes out identical
   * on all four edges no matter the aspect ratio.
   *
   * Safe to call with either the stored pixel dimensions or the EXIF-corrected
   * display dimensions: orientation can only ever swap width and height, and
   * Math.min() doesn't care about the order. That is why a uniform border needs
   * no rotation handling at all.
   */
  function planBorder(size, percent) {
    const shorterSide = Math.min(size.width, size.height);

    let border = 0;
    if (percent > 0) {
      // Never let a positive percentage round down to a zero-pixel border.
      border = Math.max(1, Math.round(shorterSide * (percent / 100)));
    }

    const clamped = Math.min(border, MAX_BORDER_PX);

    return {
      border: clamped,
      tooLarge: border > MAX_BORDER_PX,
      outputWidth: size.width + clamped * 2,
      outputHeight: size.height + clamped * 2
    };
  }

  /**
   * Fit a bordered photo into a FIXED output canvas (e.g. 1080x1350).
   *
   * Read this before touching the numbers, because the obvious implementation
   * is wrong: sharp always applies extend() AFTER resize, whatever order you
   * call them in. So "add a border, then expand the canvas, then resize down"
   * cannot be three pipeline steps — the border would be added at full size to
   * an already-shrunken image. Instead we do all three here, on paper, and emit
   * ONE resize plus ONE extend.
   *
   *   B    = border in ORIGINAL pixels, same rule as planBorder
   *   s    = the single scale that makes the BORDERED box fit the canvas
   *   w2xh2 = the photo at that scale; the leftover is the padding
   *
   * Because s is chosen so the bordered box fits, every pad is at least B*s:
   * the border and the letterbox bands are the same white, so they merge into
   * one extend(). On the tight axis the pad IS the border; the other axis gets
   * the leftover. Pads can never go negative, since w2 <= width and h2 <= height
   * by construction.
   *
   * Pass DISPLAY dimensions (EXIF-corrected). Unlike a uniform border, a fixed
   * aspect canvas is NOT rotation-invariant — see run-operation.js.
   */
  function planFrame(size, opts) {
    const { percent, width: frameWidth, height: frameHeight } = opts;

    const border = planBorder(size, percent).border;

    // The bordered photo, in original pixels. This is what has to fit.
    const boxWidth = size.width + border * 2;
    const boxHeight = size.height + border * 2;

    // ONE scale for the photo and its border alike, so their ratio is exact.
    const scale = Math.min(frameWidth / boxWidth, frameHeight / boxHeight);

    // Math.max(1, ...) guards a pathological aspect ratio (a 10000x1 strip)
    // whose short side would otherwise round away to a zero-pixel image.
    const imageWidth = Math.max(1, Math.round(size.width * scale));
    const imageHeight = Math.max(1, Math.round(size.height * scale));

    // Split the leftover, giving the odd pixel to the bottom/right.
    const left = Math.floor((frameWidth - imageWidth) / 2);
    const top = Math.floor((frameHeight - imageHeight) / 2);

    return {
      border, // original pixels, for reference
      borderScaled: Math.round(border * scale), // what you'll actually see
      scale,
      imageWidth,
      imageHeight,
      pad: {
        top,
        right: frameWidth - imageWidth - left,
        bottom: frameHeight - imageHeight - top,
        left
      },
      // Always exactly the target. Small scans are upscaled to reach it.
      outputWidth: frameWidth,
      outputHeight: frameHeight
    };
  }

  /**
   * Lay the framed result out inside the preview pane.
   *
   * Pass the DISPLAY dimensions (EXIF-corrected) so a photo shot with a
   * sideways-held camera previews the right way up.
   *
   * We fit the FRAMED result (image + border) into the pane, so the outer
   * rectangle stays put and the border visibly grows as the slider moves.
   */
  function layoutPreview(opts) {
    const { paneWidth, paneHeight, displayWidth, displayHeight, percent } = opts;

    const plan = planBorder({ width: displayWidth, height: displayHeight }, percent);

    const framedWidth = displayWidth + plan.border * 2;
    const framedHeight = displayHeight + plan.border * 2;

    // One scale factor for everything. Because the SAME scale applies to the
    // image and to the border, the on-screen ratio is exactly the real ratio.
    const scale = Math.min(paneWidth / framedWidth, paneHeight / framedHeight);

    return {
      borderPx: plan.border, // real pixels, for the caption
      outputWidth: plan.outputWidth,
      outputHeight: plan.outputHeight,
      frameWidth: framedWidth * scale, // CSS px, fractional on purpose so a
      frameHeight: framedHeight * scale, // thin border never rounds away to 0
      // Per-side, even though a border is uniform, so the renderer can lay out
      // both preview shapes with one code path.
      pad: {
        top: plan.border * scale,
        right: plan.border * scale,
        bottom: plan.border * scale,
        left: plan.border * scale
      },
      imageWidth: displayWidth * scale,
      imageHeight: displayHeight * scale
    };
  }

  /**
   * The same, for a fixed-aspect canvas.
   *
   * The outer rectangle's shape is set by the TARGET, not by the photo, so it
   * stays put as the slider moves and visibly differs between 4:5 and 9:16.
   * Everything inside is the real plan scaled by one factor, so the preview
   * cannot drift from the saved file.
   */
  function layoutFramePreview(opts) {
    const { paneWidth, paneHeight, displayWidth, displayHeight, percent, frame } = opts;

    const plan = planFrame(
      { width: displayWidth, height: displayHeight },
      { percent, width: frame.width, height: frame.height }
    );

    const scale = Math.min(paneWidth / frame.width, paneHeight / frame.height);

    return {
      borderPx: plan.borderScaled, // output pixels — what the caption should say
      outputWidth: plan.outputWidth,
      outputHeight: plan.outputHeight,
      frameWidth: frame.width * scale,
      frameHeight: frame.height * scale,
      pad: {
        top: plan.pad.top * scale,
        right: plan.pad.right * scale,
        bottom: plan.pad.bottom * scale,
        left: plan.pad.left * scale
      },
      imageWidth: plan.imageWidth * scale,
      imageHeight: plan.imageHeight * scale
    };
  }

  return { planBorder, planFrame, layoutPreview, layoutFramePreview, MAX_BORDER_PX, WHITE };
});
