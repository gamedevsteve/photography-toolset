# Photo Toolset

Standardised edits for film scans. Four operations:

- **Border** — adds a uniform white border by **expanding the canvas**, saving
  copies into a `standard-borders/` folder next to each original.
- **IG Post (4:5)** — adds the same white border, then fits the result onto an
  exactly **1080 × 1350** canvas, into `instagram-posts/`.
- **IG Story (9:16)** — the same onto **1080 × 1920**, into `instagram-stories/`.
- **Tag** — writes photographer, camera, lens, film stock, location and date into
  the files themselves **without re-encoding them**, and can rename the batch on
  the way through.

Two ways to use it, sharing one core so they can't drift apart:

- **Photo Toolset.app** — pick images, fill in the fields or drag a slider, see a
  live preview, save.
- **`photo-toolset`** — the same thing from the terminal, for batches and scripts.

The operations differ in a way that matters everywhere else in this document:
**border and the two Instagram exports re-encode, tag does not.** The first three
therefore always write a copy; tag edits bytes in place and leaves the image data
untouched down to the last bit.

---

## How the border is calculated

The border is a percentage of the **shorter side** of the image, so it comes out
**identical on all four edges** whatever the aspect ratio. Default is **7%**.

| Image        | Shorter side | Border at 7% | Output      |
| ------------ | ------------ | ------------ | ----------- |
| 4000 × 2000  | 2000         | 140px        | 4280 × 2280 |
| 2000 × 4000  | 2000         | 140px        | 2280 × 4280 |
| 1000 × 1000  | 1000         | 70px         | 1140 × 1140 |

Using the shorter side is what keeps a panorama's border from looking
overwhelming while a square image's border stays proportionate.

---

## The Instagram exports

**IG Post (4:5)** and **IG Story (9:16)** do four things, in this order:

1. Work out the border, the same **7%-of-the-shorter-side** rule as above.
2. Add it.
3. Expand the canvas to 4:5 / 9:16.
4. Resize to **1080 × 1350** / **1080 × 1920**.

Everything that isn't the photo is the same white, so the border and the
letterbox bands are seamless — the photo simply floats in a white frame.

Three rules worth knowing before you use them:

- **The output is always JPEG**, whatever went in. A TIFF becomes a `.jpg`.
  These operations produce an upload, not a master, and Instagram will not
  accept a TIFF. This is the one place the "output format matches input" rule
  everywhere else in this tool is deliberately broken.
- **The output is always exactly the target size.** A scan smaller than
  1080 × 1350 is upscaled to reach it, rather than sitting undersized in the
  middle of the frame.
- **Rotation is baked into the pixels.** Unlike `border`, these read the EXIF
  Orientation tag, physically rotate the image, and drop the tag. They have to:
  a portrait photo stored sideways would otherwise be letterboxed against the
  wrong axis, and a surviving Orientation tag would make an exactly-1080 × 1350
  file *display* as 1350 × 1080 the moment it was posted.

A worked example, 4000 × 5000 into 4:5 at 7%:

| Step                     | Result                                        |
| ------------------------ | --------------------------------------------- |
| Border, 7% of 4000       | 280px                                         |
| Bordered box             | 4560 × 5560                                   |
| Scale to fit 1080 × 1350 | ×0.2368                                       |
| Photo in the output      | 947 × 1184                                    |
| White margins            | 66px left/right, 83px top/bottom              |

Note the margins are **not** equal even though the photo is already 4:5. Adding a
uniform border pushes the box towards square (4560 × 5560 is 0.820 wide-to-tall,
not 0.800), so the width becomes the tight axis and the spare height falls
top and bottom. That is what following the four steps in order actually produces.

Setting the border to **0%** gives a plain letterbox with no border at all.

---

## Requirements

- **Node 20.9 or newer.**
- **macOS on Apple Silicon** for the desktop app — the build targets `arm64`.
- The **CLI is platform-agnostic**; it only needs Node and sharp, so it runs on
  an Intel Mac, Linux or Windows even though the app build config doesn't.

There are no prebuilt downloads, by design. You build it yourself, which is also
why it opens without a Gatekeeper warning: macOS quarantines apps that arrive
over the network, not ones compiled locally.

---

## Setup

```bash
npm install          # installs sharp + electron
npm start            # run the app in development
npm link             # makes `photo-toolset` available in your shell
npm run build        # builds dist/mac-arm64/Photo Toolset.app
npm run install-app  # copies it to /Applications
```

---

## The app

Launch from `/Applications/Photo Toolset.app` (or `npm start`).

- **Operation** — Add Borders, IG Post (4:5), IG Story (9:16), or Write Metadata.
  The controls below it are generated from the operation, so the panel changes to
  match.
- **Choose Images…** / **Choose Folder…** — native macOS pickers. Folders are
  read non-recursively.
- **Drag and drop** — drop files or folders anywhere on the window.
- **Border width** — slider or number box. The preview updates instantly; it does
  no image processing, it's pure arithmetic, so it never lags. On the Instagram
  operations the frame stays put and the photo shrinks inside it, which is what
  actually happens.
- **Save to** — a folder next to each original (default — the label names the
  right one for the operation you picked), one folder, or (metadata only) **the
  original files**.
- Click any filename in the list to preview that image.

The preview and the saved file are guaranteed to agree because both compute the
geometry with the same functions in `src/core/geometry.js` — `planBorder()` for
`border`, `planFrame()` for the Instagram exports. For metadata operations the
preview simply shows the photo, because nothing about it is going to change.

---

## Tagging film scans

The workflow this exists for: **scan → tag here → edit in Lightroom.** Everything
you export afterwards carries the metadata, because it is written into the master
before the catalog ever sees it.

| Field        | Written to                                                    |
| ------------ | ------------------------------------------------------------- |
| Photographer | EXIF `Artist`, XMP `dc:creator`                                |
| Copyright    | EXIF `Copyright`, XMP `dc:rights`                              |
| Camera make  | EXIF `Make`, XMP `tiff:Make`                                   |
| Camera model | EXIF `Model`, XMP `tiff:Model`                                 |
| Lens         | EXIF `LensModel`, XMP `aux:Lens`                               |
| Film stock   | EXIF `UserComment`, **and an XMP keyword** so it's filterable  |
| Location     | XMP `Iptc4xmpCore:Location` — stored exactly as you typed it   |
| Shoot date   | EXIF `DateTimeOriginal`, XMP `photoshop:DateCreated`; optional |

Film stock is written as a **keyword** deliberately: it makes "show me everything
on Portra 400" a normal filter in Lightroom rather than a text search.

Location is stored **as typed**, with no attempt to parse it into city and state.
That works for `Louisville, KY` and would fall apart on `Red River Gorge`.

### Pixels are not touched

Tagging splices bytes into the file's metadata blocks and copies the image data
across verbatim. It never decodes or re-encodes, which means:

- **No generation loss.** Tag the same file a hundred times; the pixels are
  identical every time. Re-encoding does not have that property: pushing a JPEG
  through sharp at quality 95 three times moved the worst pixel further off the
  original on each pass — 7, then 8, then 10 out of 255. Small, but it only ever
  accumulates, and this is your master file.
- **TIFF gets EXIF**, which the border path cannot do (see limitations).
- **It's fast**, because file size barely matters. A 50MP scan tags instantly.

### The app

Pick **Write Metadata**, fill in what you know, and choose **The original files**
as the destination to enable renaming. Nothing is written until you have seen the
confirmation panel, which lists the exact fields and the exact rename map — that
panel is produced by a real dry run through the same code that does the work, not
by a separate guess.

### The CLI

```bash
# Tag a folder of scans in place
photo-toolset tag ~/Pictures/roll-12 --in-place \
  --photographer "Steve Smith" --film "Kodak Portra 400" \
  --camera-make Leica --camera-model M6 --lens "50mm Summicron" \
  --location "Louisville, KY" --date 2026-03-14

# Tag and rename in one pass: rally-shoot-01.jpg, rally-shoot-02.jpg, …
photo-toolset tag ~/Pictures/roll-12 --in-place --name rally-shoot --film "HP5+"

# See exactly what would happen, change nothing
photo-toolset tag ~/Pictures/roll-12 --in-place --name rally-shoot \
  --film "HP5+" --dry-run
```

**At least one metadata field is required.** Renaming rides along with tagging
rather than being its own operation, so `--name` on its own is rejected — pass
whichever field you were going to set anyway.

`--in-place` always prompts before it writes. `--yes` skips the prompt; with no
terminal attached it refuses rather than assuming yes.

`--dry-run` prints the field list, the full rename map and anything that would be
skipped, and touches nothing. Worth running first on a roll you care about.

### Renaming

`--name rally-shoot` produces `rally-shoot-01.jpg`, `rally-shoot-02.jpg`, … The
number is **zero-padded to fit the batch**, with a **minimum of two digits**: 5
files give `01`–`05`, 12 give `01`–`12`, 120 give `001`–`120`. Two digits is the
floor because it sorts correctly in Finder and costs nothing.

Numbering **restarts in each folder**, so tagging three rolls at once numbers each
roll from 1 rather than running 1–90 straight through.

Undo is a first-class operation:

```bash
photo-toolset undo-rename --list   # what can be put back
photo-toolset undo-rename          # put back the most recent
```

A manifest is written and flushed to disk *before* the first file moves, so an
interrupted rename is recoverable too — `--list` marks those `[INTERRUPTED]`.
The app offers the same thing under **Recent renames**.

Renaming happens **after** tagging, deliberately: a failed tag affects one file
and leaves the rest fine, while renaming moves the whole batch. The recoverable
step goes first.

---

## The border and Instagram CLI

```bash
photo-toolset border    <files or folders...> [options]
photo-toolset ig-post   <files or folders...> [options]
photo-toolset ig-story  <files or folders...> [options]
```

All three take the same options, because they take the same border setting.

| Option                  | Meaning                                            |
| ----------------------- | -------------------------------------------------- |
| `-p, --percent <n>`     | Border width as % of the shorter side (default: 7) |
| `-o, --out <folder>`    | Write everything to one folder instead             |
| `--no-overwrite`        | Skip files whose output already exists             |
| `-c, --concurrency <n>` | Files processed at once (default: 2)               |
| `--json`                | Machine-readable output                            |
| `-q, --quiet`           | Only print failures                                |

```bash
# One file at the default 7%
photo-toolset border photo.jpg

# A whole folder at 5%
photo-toolset border ~/Pictures/trip --percent 5

# Everything into one folder
photo-toolset border ~/Pictures/trip -o ~/Desktop/bordered

# A roll of scans ready to post, at the default 7%
photo-toolset ig-post ~/Pictures/roll
photo-toolset ig-story ~/Pictures/roll

# A plain letterbox, no border
photo-toolset ig-post ~/Pictures/roll --percent 0
```

Exits non-zero if any file failed, so it composes in shell scripts.

---

## Behaviour worth knowing

- **Re-running overwrites.** `standard-borders/`, `instagram-posts/` and
  `instagram-stories/` are derived output, so redoing a batch at a different
  percentage replaces the files rather than piling up copies.
- **It won't process its own output.** Any file inside one of those three folders
  is skipped, so you can't accidentally double-border, and pointing a second run
  at the parent folder won't re-export yesterday's exports. The guard covers all
  three names for every pixel operation, so `border` also skips
  `instagram-posts/`.
- **One bad file never stops a batch.** Failures are reported per file and the
  run continues; the summary reports saved / skipped / failed.
- **Re-tagging is idempotent.** Tagging a file twice with the same values leaves
  it byte-identical the second time — the write is skipped entirely. Re-tagging
  with a *different* film stock swaps the keyword rather than accumulating both,
  and leaves keywords you added in Lightroom alone.
- **Supported formats:** `.jpg .jpeg .png .tif .tiff`. Anything else is skipped
  with a message. HEIC is not supported.
- **Output format follows the input** — a TIFF in, a TIFF out — with one
  deliberate exception: the two Instagram operations always write JPEG, because
  they exist to produce an upload rather than a master.

---

## How writing to your originals is made safe

Tagging overwrites the files you point it at, so the guarantees behind that are
worth stating plainly.

- **Every check lives in core.** The app and the CLI both call `processBatch`
  directly, so a check in the renderer would not be a check at all. Core is what
  refuses to let a re-encoding operation write over an original.
- **Writes are atomic.** JPEG and PNG are written to a temp file *in the same
  directory* (`/tmp` fails across volumes on an external drive), flushed, then
  renamed over the original. A crash leaves either the old file or the new one,
  never a half-written one. Permissions and mtime are carried across.
- **TIFF is written in place**, appending before it repoints the header. Those
  two steps in that order mean an interruption leaves a few unreferenced bytes at
  the end of a perfectly valid file. Reversed, it would leave a dead file.
- **Batch renames never overwrite.** `rename(2)` silently destroys an existing
  destination — it would eat a `rally-shoot-03.jpg` that was sitting there from a
  previous session. So renames use `link` + `unlink`, which fails instead, and
  the batch stops before anything moves. (The atomic write above is the one place
  a bare `rename` *is* correct, because there the target is the very file being
  rewritten.)

  **exFAT, FAT32 and most SMB mounts have no hard links**, so `link` is simply
  unavailable there — which covers the external drive most scans live on. On
  those the tool checks the destination is free and then uses `rename`. The
  no-clobber guarantee is kept; what is given up is atomicity of the check, so a
  file created at the destination in the instant between the check and the move
  would be lost. Locally that window is one syscall wide.
- **Every write is read back and verified.** Preserved regions must hash
  identical, the file must still parse, and the tags must read back as requested.
  Silent corruption becomes a loud per-file failure.
- **Displaced values are stashed.** Overwriting the scanner's `Make` with your
  camera's records the old value in a private XMP field first, so an in-place
  overwrite is recoverable without keeping a copy of every file.
- **One bad file never stops a batch**, exactly as with border.

---

## Metadata preservation in the border path

*(This section is about `border`. Tagging is covered above and works differently:
it never decodes the image at all.)*

EXIF, ICC colour profile, and orientation are preserved.

Two deliberate implementation choices in `src/core/run-operation.js` make this
work — don't change them without reading the comments there:

1. **`keepMetadata()`, not `withMetadata()`.** `withMetadata()` silently converts
   pixels to sRGB, which would wreck a Display P3 or Adobe RGB photo.
2. **No `.rotate()` / `.autoOrient()`.** A uniform border looks the same whether
   the pixels are stored upright or sideways, and auto-orienting would delete the
   EXIF Orientation tag and needlessly transpose a 50MP image. The Instagram
   operations opt back in with `autoOrient: true`, because for a fixed-aspect
   canvas that reasoning inverts — see **Known limitations → Instagram**.

Verified: the ICC profile comes out **byte-identical**, and the only EXIF fields
that change are `PixelXDimension`/`PixelYDimension`, which *should* update to the
new size.

---

## Known limitations

### Border

- **TIFF output from `border` can't carry EXIF.** A sharp/libvips limitation: it
  cannot write EXIF into a TIFF, and passing one through `keepMetadata()`
  actively destroys the EXIF that was already there. The ICC profile survives.
  JPEG and PNG are unaffected. **This does not apply to `tag`**, which writes TIFF
  EXIF directly at the byte level precisely because sharp cannot.

  This only matters if you run `tag` and then `border` on the same TIFF. Measured
  across the whole chain — tag all fields, then border, then read each container
  separately:

  | Format | EXIF in the bordered copy | XMP in the bordered copy |
  | ------ | ------------------------- | ------------------------ |
  | JPEG   | intact                    | intact                   |
  | PNG    | intact                    | intact                   |
  | TIFF   | **gone, every tag**       | intact, every field      |

  The XMP packet survives on TIFF, and XMP is what Lightroom, Bridge and macOS
  read first, so the bordered TIFF still shows its creator, lens, location and
  film-stock keyword. Only an EXIF-only reader sees an empty file. Beware that
  `sips -g artist` on a bordered TIFF prints the right answer *from the XMP* — it
  merges the two containers and will not show you that the EXIF is gone.
- **`border` never touches your originals.** It writes a new file and leaves the
  source byte-identical, same inode, same mtime — verified by checksum. So
  bordering does **not** break Lightroom catalog links, orphan `.xmp` sidecars, or
  lose Finder tags on the original. That warning applies to `tag --in-place` and
  to renaming, not to `border`. The bordered *copy* is a new file the catalog
  doesn't know about and no sidecar follows it, but the original is untouched.
- **JPEG re-encoding is lossy.** Adding a border means re-encoding. Quality is set
  to 95 with 4:4:4 chroma (no colour subsampling), which is visually lossless, but
  the bytes do change. Unavoidable for JPEG — and the reason `border` is not
  allowed to write over your originals.
- **JPEG edge ringing.** On a hard boundary between a saturated photo and white,
  JPEG's 8×8 block compression can pull the ~3 border pixels touching the image a
  shade off pure white (e.g. 246/255). Inherent to JPEG, invisible in practice,
  and absent from PNG and TIFF output.
- **Multi-page TIFFs:** only the first page is processed. (`tag` handles all
  pages — it preserves the chain that links them.)
- **CMYK images are skipped**, since white isn't reliably white in a CMYK pipeline.

### Instagram

Everything under **Border** above applies too — the exports re-encode, so they are
lossy, they can ring at the border edge, and they skip CMYK and extra TIFF pages.
On top of that:

- **Small scans are upscaled.** Every export is exactly 1080×1350 or 1080×1920,
  so a 600px-wide scan is enlarged to fill it and will look soft. The alternative
  — a smaller file — is one Instagram would upscale anyway, with a worse kernel.
- **The output is always JPEG, so a TIFF export loses its EXIF.** Same
  sharp/libvips limitation as `border`: passing a TIFF's metadata through
  `keepMetadata()` destroys the EXIF that was there. Measured across
  tag → ig-post:

  | Source | EXIF in the export | XMP in the export |
  | ------ | ------------------ | ----------------- |
  | JPEG   | intact             | intact            |
  | PNG    | intact             | intact            |
  | TIFF   | **gone, every tag**| intact, every field |

  The XMP survives in all three cases, and XMP is what Lightroom, Bridge and
  macOS read first, so the film credits you wrote with `tag` still travel with
  the export. Instagram strips all of it on upload regardless; this only matters
  for the copy on your disk.
- **Rotation is baked in.** Unlike `border`, these operations auto-orient before
  planning and the export carries no EXIF Orientation tag. This is required, not
  incidental: a surviving `Orientation=6` would make an exact 1080×1350 file
  *display* as 1350×1080, and the file would look correct in Preview right up
  until it was posted.
- **Transparent PNG regions become white**, not black. JPEG has no alpha channel,
  so the image is flattened onto the same white as the border first.
- **The border is only uniform on the tight axis.** The white is thicker on the
  other two sides, because the letterbox needed to reach 4:5 or 9:16 lands there.
  See the worked example above — this is the arithmetic of the four steps, not a
  bug.
- **The file name's extension changes.** `roll-01.tif` exports as `roll-01.jpg`.
  If a folder holds `a.tif` and `a.png`, they collide correctly into `a.jpg` and
  `a (2).jpg` rather than one silently overwriting the other.

### Tagging

Read these before tagging a library you care about.

- **Renaming breaks existing Lightroom and Capture One catalog links**, and
  orphans any `.xmp` sidecar files sitting next to the originals. Tag and rename
  **before** importing, not after. This is the one that will actually bite you.
- **Finder tags and colour labels are lost on JPEG and PNG.** Those live in macOS
  extended attributes, and the atomic replace that makes the write crash-safe
  swaps the file's inode. TIFF keeps them, because TIFF is written in place.
- **JPEG metadata has a hard 64KB ceiling.** Repeated re-tagging grows the block
  by a few hundred bytes each pass. The tool fails loudly rather than silently
  truncating, but a file tagged dozens of times can hit it.
- **Re-tagging a TIFF leaves the previous metadata block orphaned**, so the file
  grows a little each time. Bounded and harmless; the pixels are untouched.
- **BigTIFF is refused**, not tagged. Its 8-byte offsets can't be safely patched
  by a writer built for 4-byte ones, and a half-right patch is worse than no
  write at all.
- **A file whose extension disagrees with its contents is refused** — a `.jpg`
  that is really a PNG means someone renamed it, and a byte-level writer must not
  guess.
- **IPTC-IIM (APP13) and multi-picture (APP2) blocks are warned about, not
  rewritten.** Adobe Bridge may keep showing stale IIM values, and MPF holds
  absolute offsets that a rewrite would invalidate.
- **A file that fails to tag keeps its original name**, which leaves a gap in the
  numbering. That is deliberate: the alternative is renumbering around the
  failure, so the numbers no longer match what you saw in the preview.

---

## Verifying it works

```bash
node scripts/verify-border.js <original> <bordered> [percent]
```

Asserts that width and height grew by exactly the same amount (proving the border
is uniform), that it matches the expected percentage, and that every pixel in all
four edges is pure white and fully opaque.

```bash
npm run verify-instagram
```

Takes no arguments — it builds its own fixtures (landscape, portrait, square, a
tiny one that must be upscaled, a TIFF, a JPEG rotated by EXIF, and a PNG with a
transparent hole in it), runs both operations through the real `processBatch`,
and measures the resulting pixels. It asserts that every output is a JPEG at
exactly 1080×1350 / 1080×1920, that all four corners are pure white, that the
photo inside kept its aspect ratio, and that the white on the tight axis really
is the border you asked for.

Four of its checks exist because each guards a failure that produces a file that
looks correct until it matters:

- **The rotated fixture frames the same as the upright one**, and the export has
  no Orientation tag left. This is the check that catches a 1080×1350 file that
  Instagram would display as 1350×1080.
- **The transparent hole comes out white, not black**, with a negative control
  asserting the rest of the photo is *not* white — otherwise a fixture that was
  accidentally blank would pass.
- **9:16 puts more white above and below than 4:5** on the same photo, so the two
  operations can't silently be the same one.
- **The recursion guard skips a second pass**, and `a.jpg` / `a.png` / `a.tif` in
  one folder produce three distinct JPEGs rather than overwriting each other.

```bash
node scripts/verify-tag.js <image> [<image> ...]
```

Copies each file to a scratch directory, decodes the pixels, tags the copy,
decodes again, and asserts the two pixel buffers are **byte-identical** — the
central claim of the whole tag path. It also checks that dimensions, colour space,
bit depth and ICC profile are unchanged, that every tag reads back as requested,
that the XMP is well-formed, and that re-tagging with the same values produces a
byte-identical file.

Three checks in there are worth calling out, because each guards a failure that
leaves a working file with silently wrong contents:

- **MakerNote identical *and* at the same offset.** A MakerNote is the camera
  maker's private blob and it contains offsets into the surrounding metadata
  block. Relocating it breaks it exactly as thoroughly as editing it, and nothing
  complains — the file opens, the photo looks fine. This is the invariant the
  append-and-repoint design exists to protect.
- **Page 2 of a multi-page TIFF still readable.** Zeroing the link between pages
  leaves their bytes in the file with no reader able to reach them.
- **Expected refusals.** BigTIFF and extension/content mismatches must be
  *refused and left byte-identical*. The script recognises those files from their
  bytes and inverts the test, so a guard quietly failing open shows up as a
  failure rather than as a pass.

---

## Gatekeeper

The app is **ad-hoc signed**, not notarized. Because you build it locally, macOS
never applies the quarantine flag, so it opens with no warning.

If you ever copy it to another Mac it will be quarantined; clear it with:

```bash
xattr -dr com.apple.quarantine "/Applications/Photo Toolset.app"
```

Do not change `identity: "-"` in `package.json` to `null` — on Apple Silicon an
unsigned Electron app reports as *"damaged"*.

---

## Adding a new operation

The architecture is built for this — `ig-post` and `ig-story` were added without
touching the CLI or the app's structure. Add one file to `src/core/operations/`:

```js
module.exports = {
  id: 'square',
  label: 'Square (1:1)',
  description: 'Crops to a square.',
  runLabel: 'Crop to Square',   // what the app's go button says
  mode: 'pixels',               // 'pixels' re-encodes; 'metadata' edits bytes
  outputFolder: 'squares',      // default destination next to each original
  params: [ /* same shape as border.js */ ],
  plan(size, params) { /* pure geometry — also drives the live preview */ },
  apply(pipeline, plan) { return pipeline.extract(plan); },
  describeResult(result) { return `cropped to ${result.outputWidth}×${result.outputHeight}`; }
};
```

Then add it to the array in `src/core/operations/index.js`, and its
`outputFolder` to `OUTPUT_FOLDER_NAMES` in `paths.js`. Forgetting the second half
throws at load, on purpose: an output folder the recursion guard doesn't know
about means the operation would re-process its own output.

`mode` is the important field. `'pixels'` means the operation decodes and
re-encodes, so core will **refuse** to let it write over the originals no matter
what the caller asks for, and the app hides the in-place option entirely.
`'metadata'` operations take the byte-level path and never build a sharp pipeline.
Omitting `mode` is a mistake worth catching in review.

Three optional fields exist for operations that don't want the defaults, all
added for the Instagram exports:

| Field | Effect |
| ----- | ------ |
| `outputFormat: 'jpeg'` | Forces the output format instead of following the input. Also drives the output file's extension, so collisions resolve correctly |
| `autoOrient: true` | Bakes EXIF rotation into the pixels before `plan` runs, and plans against the rotated dimensions. Needed by anything targeting a fixed aspect ratio |
| `frame: { width, height }` | Tells the app's preview to draw a fixed-shape canvas rather than a border that grows outwards |

- **CLI**: nothing to do — `photo-toolset square <files...>` appears
  automatically, with flags generated from `params` and `--out`'s help text
  naming your `outputFolder`.
- **App**: nothing structural — the operation dropdown, its controls and the
  destination label are generated from the operation. New UI code is only needed
  for a genuinely new *preview shape* (a crop wants a dimmed overlay, which is
  neither of the two layouts `geometry.js` provides).

---

## Project layout

```
src/
├── core/                   shared by app and CLI; no Electron, no DOM
│   ├── geometry.js         border + frame maths — loaded by BOTH Node and the browser
│   ├── formats.js          supported types, encoder settings, magic-byte sniffing
│   ├── paths.js            output paths, recursion guard, collisions
│   ├── collect.js          expands folders into image files
│   ├── inspect.js          dimensions + preview thumbnails for the app
│   ├── naming.js           pure: plans rename maps, padding, per-folder numbering
│   ├── rename-transaction.js  two-phase rename, manifest, undo
│   ├── atomic-write.js     temp-in-same-dir → fsync → replace
│   ├── run-operation.js    one file: sharp pipeline, or the metadata path
│   ├── process-batch.js    many files: continue-on-error, progress, cancel
│   ├── metadata/           the byte-level writers
│   │   ├── ifd.js          the shared EXIF/TIFF append-and-repoint engine
│   │   ├── xmp.js          packet build/parse, escaping, keyword merging
│   │   ├── jpeg.js         APP segment walker
│   │   ├── png.js          chunk walker + CRC
│   │   ├── tiff.js         in-place append + header repoint
│   │   └── write-tags.js   dispatch by format, verify after write
│   └── operations/         the operation registry
├── cli/index.js            terminal interface
└── app/                    Electron main, preload, and renderer
```

`metadata/ifd.js` is the load-bearing file. An EXIF block *is* a TIFF structure,
so one writer serves all three formats — and it appends rather than rebuilds, for
the reasons documented at length in its header.

---

## Note on Node versions

`npm link` installs the CLI into whichever Node is active at the time. If you use
nvm and switch versions, `photo-toolset` will seem to vanish — rerun `npm link`
under the new version. The `.app` is unaffected; it bundles its own runtime.

---

## Licence

**MIT, plus the [Commons Clause](https://commonsclause.com/).** See
[`LICENSE`](LICENSE) for the full text.

In plain terms: use it, modify it, fork it, and use it on paid client work
freely. What you may **not** do is sell it — that is, charge for the software
itself, or for hosting or support whose value comes substantially from it.

Note that this makes the project **source-available, not open source**: the
Commons Clause restricts a field of use, which fails the OSI definition. GitHub
will therefore label the licence "Other" rather than showing a badge.
