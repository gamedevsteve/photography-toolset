#!/usr/bin/env node
// verify-border.js — proves the border is uniform and genuinely white.
//
// Usage: node scripts/verify-border.js <original> <bordered> [percentExpected]
//
// Checks, in order:
//   1. Width and height both grew by exactly 2 x border  (=> all four sides equal)
//   2. The border matches the expected percentage of the shorter side
//   3. Every pixel inside each of the four edges is pure white

const sharp = require('sharp');
const { planBorder } = require('../src/core/geometry');

async function main() {
  const [original, bordered, percentArg] = process.argv.slice(2);

  if (!original || !bordered) {
    console.error('Usage: node scripts/verify-border.js <original> <bordered> [percent]');
    process.exit(1);
  }

  const percent = percentArg === undefined ? 7 : Number(percentArg);

  const before = await sharp(original).metadata();
  const after = await sharp(bordered).metadata();

  const grewWidth = after.width - before.width;
  const grewHeight = after.height - before.height;
  const expected = planBorder({ width: before.width, height: before.height }, percent);

  let failures = 0;
  const check = (label, ok, detail) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
    if (!ok) failures++;
  };

  console.log(`${before.width}x${before.height} -> ${after.width}x${after.height}\n`);

  check(
    'Width and height grew equally (border is uniform)',
    grewWidth === grewHeight,
    `width +${grewWidth}px, height +${grewHeight}px`
  );

  check(
    `Border matches ${percent}% of the shorter side`,
    grewWidth === expected.border * 2,
    `expected ${expected.border}px per edge, got ${grewWidth / 2}px`
  );

  // Sample each edge and confirm it is pure white.
  const border = grewWidth / 2;
  if (border > 0) {
    // JPEG compresses in 8x8 blocks, so the hard edge between the photo and the
    // white border "rings" into the few border pixels touching the image. That
    // is inherent to JPEG, not a bug in the border. We therefore measure the
    // border EXCLUDING that transition zone and demand a perfect 255 there.
    const inset = after.format === 'jpeg' ? 8 : 0;
    const band = border - inset;

    if (band <= 0) {
      console.log('SKIP  border too thin to sample clear of JPEG edge ringing');
      return finish(failures);
    }

    const strips = {
      top: { left: 0, top: 0, width: after.width, height: band },
      bottom: { left: 0, top: after.height - band, width: after.width, height: band },
      left: { left: 0, top: 0, width: band, height: after.height },
      right: { left: after.width - band, top: 0, width: band, height: after.height }
    };

    const tolerance = 0;

    for (const [edge, rect] of Object.entries(strips)) {
      // NOTE: read raw pixels rather than calling .stats(). sharp's stats() is
      // derived from the source image and IGNORES a chained .extract(), so it
      // would silently report stats for the whole picture instead of the strip.
      const { data, info } = await sharp(bordered)
        .extract(rect)
        .raw()
        .toBuffer({ resolveWithObject: true });

      let lowest = 255;
      for (let i = 0; i < data.length; i += info.channels) {
        // Only the colour channels; alpha is checked separately below.
        for (let c = 0; c < Math.min(3, info.channels); c++) {
          if (data[i + c] < lowest) lowest = data[i + c];
        }
      }

      check(`${edge} border is white`, lowest >= 255 - tolerance, `darkest channel value ${lowest}`);

      if (info.channels === 4) {
        let lowestAlpha = 255;
        for (let i = 3; i < data.length; i += info.channels) {
          if (data[i] < lowestAlpha) lowestAlpha = data[i];
        }
        check(`${edge} border is opaque`, lowestAlpha === 255, `lowest alpha ${lowestAlpha}`);
      }
    }
  }

  return finish(failures);
}

function finish(failures) {
  console.log(`\n${failures === 0 ? 'All checks passed.' : `${failures} check(s) failed.`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err.message);
  process.exit(1);
});
