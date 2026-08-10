#!/usr/bin/env node
// verify-instagram.js — proves the IG Post / IG Story exports are really correct.
//
// Usage: node scripts/verify-instagram.js [workdir]
//
// Builds its own fixtures, runs the REAL operations through processBatch (not a
// hand-rolled pipeline, so the folder, extension and recursion rules are tested
// too), then measures the resulting pixels.
//
// What it is actually trying to catch:
//   - a file that is not exactly 1080x1350 / 1080x1920
//   - a rotated photo framed against the wrong axis, or one that is the right
//     size on disk but displays rotated because Orientation survived
//   - transparent PNG regions landing on black instead of white
//   - the border silently vanishing into the letterbox

const fsp = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const sharp = require('sharp');

const { planFrame } = require('../src/core/geometry');
const operations = require('../src/core/operations');
const { processBatch } = require('../src/core/process-batch');

const FILL = { r: 30, g: 90, b: 180 }; // strongly non-white, so content is unambiguous
const WHITE_MIN = 200; // a pixel this bright in every channel counts as background

// Where the transparent hole in alpha.png sits, in SOURCE pixels. Set when the
// fixture is built so the sampling point cannot drift from the fixture.
let ALPHA_HOLE_CENTRE = null;

let failures = 0;
let checks = 0;

function check(label, ok, detail) {
  checks++;
  if (!ok) failures++;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? ` — ${detail}` : ''}`);
}

// --- fixtures ---------------------------------------------------------------

function solid(width, height) {
  return sharp({
    create: { width, height, channels: 3, background: FILL }
  });
}

async function buildFixtures(dir) {
  await fsp.mkdir(dir, { recursive: true });
  const at = (name) => path.join(dir, name);

  await solid(3000, 2000).jpeg().toFile(at('landscape.jpg'));
  await solid(2000, 3000).jpeg().toFile(at('portrait.jpg'));
  await solid(2000, 2000).jpeg().toFile(at('square.jpg'));
  await solid(200, 150).jpeg().toFile(at('tiny.jpg')); // must be upscaled
  await solid(2000, 1500).tiff().toFile(at('scan.tif')); // must come out as JPEG

  // Stored landscape, but Orientation=6 means "display rotated 90° CW", i.e.
  // this is really a 2000x3000 PORTRAIT photo. The whole point of the fixture.
  await solid(3000, 2000)
    .withMetadata({ orientation: 6 })
    .jpeg()
    .toFile(at('rotated.jpg'));

  // Opaque, with one fully transparent rectangle INSIDE it. Without a flatten
  // onto white that rectangle encodes to BLACK in the JPEG.
  //
  // The hole is deliberately interior and off-centre: it must not touch an edge,
  // or it would eat into the photo's bounding box and make the geometry checks
  // measure the hole instead of the photo. Off-centre so that a wrong coordinate
  // mapping cannot accidentally land in it.
  const hole = { left: 1200, top: 300, width: 400, height: 300 };
  const rgba = Buffer.alloc(2000 * 1500 * 4);
  for (let y = 0; y < 1500; y++) {
    for (let x = 0; x < 2000; x++) {
      const i = (y * 2000 + x) * 4;
      const inHole =
        x >= hole.left &&
        x < hole.left + hole.width &&
        y >= hole.top &&
        y < hole.top + hole.height;
      rgba[i] = FILL.r;
      rgba[i + 1] = FILL.g;
      rgba[i + 2] = FILL.b;
      rgba[i + 3] = inHole ? 0 : 255;
    }
  }
  await sharp(rgba, { raw: { width: 2000, height: 1500, channels: 4 } })
    .png()
    .toFile(at('alpha.png'));
  ALPHA_HOLE_CENTRE = { x: hole.left + hole.width / 2, y: hole.top + hole.height / 2 };

  return {
    'landscape.jpg': { width: 3000, height: 2000 },
    'portrait.jpg': { width: 2000, height: 3000 },
    'square.jpg': { width: 2000, height: 2000 },
    'tiny.jpg': { width: 200, height: 150 },
    'scan.tif': { width: 2000, height: 1500 },
    // DISPLAY size, not stored size — that is what the operation plans against.
    'rotated.jpg': { width: 2000, height: 3000 },
    'alpha.png': { width: 2000, height: 1500 }
  };
}

// --- measurement ------------------------------------------------------------

/** The bounding box of everything that is not background white. */
async function contentBox(file) {
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  const { width, height, channels } = info;

  let top = height;
  let bottom = -1;
  let left = width;
  let right = -1;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const background =
        data[i] >= WHITE_MIN && data[i + 1] >= WHITE_MIN && data[i + 2] >= WHITE_MIN;
      if (background) continue;
      if (y < top) top = y;
      if (y > bottom) bottom = y;
      if (x < left) left = x;
      if (x > right) right = x;
    }
  }

  if (bottom < 0) return null; // the whole image is white
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

async function pixelAt(file, x, y) {
  const { data, info } = await sharp(file)
    .extract({ left: x, top: y, width: 1, height: 1 })
    .raw()
    .toBuffer({ resolveWithObject: true });
  return { r: data[0], g: data[1], b: data[2], channels: info.channels };
}

async function cornersAreWhite(file, meta) {
  const spots = [
    [0, 0],
    [meta.width - 1, 0],
    [0, meta.height - 1],
    [meta.width - 1, meta.height - 1]
  ];
  let darkest = 255;
  for (const [x, y] of spots) {
    const p = await pixelAt(file, x, y);
    darkest = Math.min(darkest, p.r, p.g, p.b);
  }
  return darkest;
}

// --- the run ----------------------------------------------------------------

async function runOp(operation, dir, files, percent) {
  const summary = await processBatch({
    operation,
    params: { percent },
    files: files.map((f) => path.join(dir, f)),
    destination: { mode: 'beside-source' }
  });
  return summary;
}

async function verify(operation, dir, sources, percent) {
  const frame = operation.frame;
  console.log(`\n=== ${operation.label} @ ${percent}% ===`);

  const names = Object.keys(sources);
  const summary = await runOp(operation, dir, names, percent);

  const errored = summary.jobs.filter((j) => j.status !== 'ok');
  check(
    'every file processed',
    errored.length === 0,
    errored.map((j) => `${path.basename(j.inputPath)}: ${j.message}`).join('; ') || `${names.length} files`
  );

  for (const name of names) {
    const out = path.join(dir, operation.outputFolder, path.basename(name, path.extname(name)) + '.jpg');
    const label = `${name} -> ${path.basename(out)}`;

    let meta;
    try {
      meta = await sharp(out).metadata();
    } catch (err) {
      check(`${label} exists`, false, err.message);
      continue;
    }

    // 1. Always JPEG, whatever went in.
    check(`${label}: is JPEG`, meta.format === 'jpeg', meta.format);

    // 2. Always EXACTLY the target size, upscaling small scans to get there.
    check(
      `${label}: exactly ${frame.width}x${frame.height}`,
      meta.width === frame.width && meta.height === frame.height,
      `${meta.width}x${meta.height}`
    );

    // 3. No surviving Orientation tag. This is the check that catches a file
    //    that is 1080x1350 on disk but displays as 1350x1080 once posted.
    check(
      `${label}: orientation is baked in`,
      meta.orientation === undefined || meta.orientation === 1,
      `orientation=${meta.orientation}`
    );

    const plan = planFrame(sources[name], { percent, width: frame.width, height: frame.height });
    const hasPadding = plan.pad.top > 0 || plan.pad.left > 0;

    // 4. The letterbox and border are white, not black and not grey.
    if (hasPadding) {
      const darkest = await cornersAreWhite(out, meta);
      check(`${label}: corners are white`, darkest >= 254, `darkest channel ${darkest}`);
    }

    // 5. The photo inside is where the plan says, which is what proves the
    //    border survived the resize instead of being swallowed by the letterbox.
    const box = await contentBox(out);
    if (!box) {
      check(`${label}: photo is present`, false, 'output is entirely white');
      continue;
    }

    check(
      `${label}: photo is ${plan.imageWidth}x${plan.imageHeight} as planned`,
      Math.abs(box.width - plan.imageWidth) <= 2 && Math.abs(box.height - plan.imageHeight) <= 2,
      `measured ${box.width}x${box.height}`
    );

    check(
      `${label}: photo is centred with the planned margins`,
      Math.abs(box.left - plan.pad.left) <= 2 && Math.abs(box.top - plan.pad.top) <= 2,
      `measured left=${box.left} top=${box.top}, planned left=${plan.pad.left} top=${plan.pad.top}`
    );

    // 6. Display aspect ratio preserved — no stretching.
    const want = sources[name].width / sources[name].height;
    const got = box.width / box.height;
    check(
      `${label}: aspect preserved`,
      Math.abs(got - want) / want < 0.01,
      `want ${want.toFixed(4)}, got ${got.toFixed(4)}`
    );

    // 7. The border really is there on the tight axis.
    if (percent > 0) {
      const tight = Math.min(box.left, box.top);
      check(
        `${label}: border present (${plan.borderScaled}px on the tight axis)`,
        Math.abs(tight - plan.borderScaled) <= 2,
        `measured ${tight}px`
      );
    }
  }

  return summary;
}

async function main() {
  const workdir = process.argv[2] || path.join(os.tmpdir(), `ig-verify-${Date.now()}`);
  const dir = path.join(workdir, 'fixtures');

  console.log(`Fixtures in ${dir}`);
  const sources = await buildFixtures(dir);

  const post = operations.get('ig-post');
  const story = operations.get('ig-story');

  await verify(post, dir, sources, 7);
  await verify(story, dir, sources, 7);

  // --- the specific traps ---------------------------------------------------
  console.log('\n=== targeted checks ===');

  // A portrait-by-EXIF photo must come out framed PORTRAIT.
  const rotatedOut = path.join(dir, post.outputFolder, 'rotated.jpg');
  const rotatedBox = await contentBox(rotatedOut);
  const uprightBox = await contentBox(path.join(dir, post.outputFolder, 'portrait.jpg'));
  check(
    'rotated.jpg is framed portrait, exactly like the upright portrait',
    rotatedBox.width === uprightBox.width && rotatedBox.height === uprightBox.height,
    `rotated ${rotatedBox.width}x${rotatedBox.height}, upright ${uprightBox.width}x${uprightBox.height}`
  );

  // The transparent hole must come out WHITE. Map its source centre through the
  // plan into output coordinates rather than guessing at a fraction of the frame.
  const alphaOut = path.join(dir, post.outputFolder, 'alpha.jpg');
  const source = sources['alpha.png'];
  const alphaPlan = planFrame(source, { percent: 7, width: 1080, height: 1350 });
  const spot = {
    x: alphaPlan.pad.left + Math.round((ALPHA_HOLE_CENTRE.x / source.width) * alphaPlan.imageWidth),
    y: alphaPlan.pad.top + Math.round((ALPHA_HOLE_CENTRE.y / source.height) * alphaPlan.imageHeight)
  };
  const p = await pixelAt(alphaOut, spot.x, spot.y);
  check(
    'transparent PNG region flattened to white, not black',
    p.r >= 250 && p.g >= 250 && p.b >= 250,
    `rgb(${p.r},${p.g},${p.b}) at ${spot.x},${spot.y}`
  );

  // The negative control: the same photo has opaque colour elsewhere, so a
  // "white" result above must mean the flatten worked, not that the whole file
  // came out blank.
  const opaque = await pixelAt(alphaOut, alphaPlan.pad.left + 10, alphaPlan.pad.top + 10);
  check(
    'the rest of that PNG is still the photo, not white',
    opaque.r < WHITE_MIN || opaque.g < WHITE_MIN || opaque.b < WHITE_MIN,
    `rgb(${opaque.r},${opaque.g},${opaque.b})`
  );

  // 4:5 and 9:16 must band the same landscape photo differently.
  const postBox = await contentBox(path.join(dir, post.outputFolder, 'landscape.jpg'));
  const storyBox = await contentBox(path.join(dir, story.outputFolder, 'landscape.jpg'));
  check(
    '9:16 letterboxes a landscape photo more than 4:5',
    storyBox.top > postBox.top,
    `story top=${storyBox.top}, post top=${postBox.top}`
  );

  // percent 0 still lands exactly on target, with no border.
  await verify(post, dir, { 'landscape.jpg': sources['landscape.jpg'] }, 0);

  // Re-running over the parent must NOT re-process the output.
  const rerun = await processBatch({
    operation: post,
    params: { percent: 7 },
    files: [path.join(dir, post.outputFolder, 'landscape.jpg')],
    destination: { mode: 'beside-source' }
  });
  check(
    'output folder is skipped on a second pass',
    rerun.jobs[0].status === 'skipped',
    rerun.jobs[0].message || rerun.jobs[0].status
  );

  // A forced extension must make same-named different-format files collide
  // into distinct outputs rather than one clobbering the other.
  const collide = path.join(workdir, 'collide');
  await fsp.mkdir(collide, { recursive: true });
  await solid(1000, 800).jpeg().toFile(path.join(collide, 'a.jpg'));
  await solid(1000, 800).png().toFile(path.join(collide, 'a.png'));
  await solid(1000, 800).tiff().toFile(path.join(collide, 'a.tif'));
  const collided = await processBatch({
    operation: post,
    params: { percent: 7 },
    files: ['a.jpg', 'a.png', 'a.tif'].map((f) => path.join(collide, f)),
    destination: { mode: 'beside-source' }
  });
  const written = collided.jobs.map((j) => path.basename(j.outputPath || ''));
  check(
    'a.jpg / a.png / a.tif resolve to three distinct JPEGs',
    new Set(written).size === 3 && written.every((n) => n.endsWith('.jpg')),
    written.join(', ')
  );

  console.log(`\n${checks} checks, ${failures} failure(s).`);
  if (!failures) console.log(`Clean up with: rm -rf ${workdir}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
