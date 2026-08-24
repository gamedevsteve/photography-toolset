# Future features — notes to decide on later

Nothing here is implemented. This is a record of what was investigated and what
the options actually are, written down so the decision doesn't have to be
re-researched from scratch.

---

## Film stock in the Metadata panel, not just Keywords

**The observation that started this.** Tagging a roll with
`--film "Kodak Ektacolor 800"` works, and Lightroom shows it — but under
**Keywording**, not in the **Metadata** panel, which is where you look for it.

That is not a bug. Film stock is currently written to three places, verified by
reading the TIFF's IFD directly with an independent parser:

| Destination | Value | Where Lightroom shows it |
| ----------- | ----- | ------------------------ |
| EXIF `UserComment` (37510) | `Film: Kodak Ektacolor 800` | Nowhere — LR does not surface UserComment |
| XMP `dc:subject` | `Kodak Ektacolor 800` | **Keywording panel** |
| XMP `photoToolset:filmStock` | `Kodak Ektacolor 800` | Nowhere — private namespace, for re-tagging |

`dc:subject` **is** Lightroom's Keywords field. That is the whole explanation.
The keyword is deliberate and worth keeping (see README, "Tagging film scans"):
it makes "show me everything on Portra 400" a filter rather than a text search.
The open question is only whether to *also* put the stock somewhere the Metadata
panel displays.

### Why not the ISO field

Two separate reasons, both hard:

1. **ISO cannot hold text.** EXIF `ISOSpeedRatings` (tag 34855) is type SHORT —
   an unsigned 16-bit integer. `"Kodak Ektacolor 800"` cannot be stored in it at
   all. A writer that tried would produce a file that either fails to parse or
   reads back as garbage.
2. **ISO cannot hold `+2`.** Same reason. There is no sign, no suffix, no
   free-text portion. `800+2` is not representable.

Worth knowing: **the tool currently writes no ISO at all.** The only mention in
the codebase is a comment at `src/core/metadata/ifd.js:40` explaining that the
*camera's* existing ISO must not be destroyed when the Exif sub-IFD pointer is
rewritten.

### How EXIF actually encodes a push

There is a correct mechanism, and it is worth knowing before inventing one:

| Tag | Value for HP5 rated at 1600 | Meaning |
| --- | --- | --- |
| `ISOSpeedRatings` (0x8827) | `400` | Box speed |
| `RecommendedExposureIndex` (0x8832) | `1600` | What it was actually rated at |
| `SensitivityType` (0x8830) | `2` | Declares which of the above is authoritative |

This is the standards-blessed answer. **The catch is that Lightroom only
surfaces `ISOSpeedRatings`.** Write the trio and LR shows "400" with no hint the
frame was pushed two stops. Correct in the file, invisible in the app — which
defeats the point of the exercise.

### Fields Lightroom *will* display as free text

If the goal is "I can read the film and the push in the Metadata panel", it has
to go in one of these. All are XMP, all are plain text, all are visible in
Lightroom:

| Lightroom label | XMP property |
| --------------- | ------------ |
| Title | `dc:title` |
| Caption | `dc:description` |
| Headline | `photoshop:Headline` |
| Instructions | `photoshop:Instructions` |
| Job Identifier | `photoshop:TransmissionReference` |
| Source | `photoshop:Source` |

Cheap to add: the `photoshop:` namespace is already declared at
`src/core/metadata/xmp.js:29`, and adding a property means one entry in `NS`
usage, one in `MANAGED` (line 38) so re-tagging replaces rather than duplicates,
and one `simple()` call in the emitter.

Two caveats before picking one:

- **These are real IPTC fields with defined meanings.** "Headline" means a
  headline. Using it for `HP5 Plus @ 1600` is a personal convention, and any
  agency, stock library or publication tool that reads the file will read it as
  a headline. Fine for a personal archive; know that you're doing it.
- **Lightroom's Metadata panel has a view dropdown** (Default / EXIF / IPTC /
  EXIF and IPTC / All). A field can be written correctly and still not appear
  because the panel is on the wrong view. Check "All" before concluding
  something didn't write.

### The semantically correct tag nobody displays

EXIF `SpectralSensitivity` (0x8824) is ASCII and exists precisely to describe
the sensitised material. `"Kodak Ektacolor 800"` is exactly what it is for.
Lightroom does not display it. If it gets written, write it **alongside** a
visible field, never instead of one.

### Deriving ISO from the film name is unreliable

Tempting, since the name usually contains the number. It does not survive
contact with real stocks:

| Stock | ISO | Problem |
| ----- | --- | ------- |
| HP5 Plus | 400 | No number in the name |
| Tri-X | 400 | No number in the name |
| FP4 Plus | 125 | The "4" is not the speed |
| Delta 3200 | ~1000 | Nominal speed is not box speed |
| Portra 400 | 400 | Works — but only by luck |

If ISO is wanted it should be its own explicit input (`--iso`), not parsed out
of a string.

### Where this seems to land

Not a decision, just the shape of one:

- **Keep the keyword.** It is what makes filtering by stock work, and nothing
  else replaces that.
- **Add an explicit `--iso` number**, written to `ISOSpeedRatings`. Real EXIF,
  visible in Lightroom, useful on its own.
- **Pick exactly one text field** for the human-readable string —
  `HP5 Plus @ 1600 (pushed 2)` or whatever form reads best — and never move it.

That last point is the reason to decide deliberately rather than incrementally:
changing which field holds it later means re-tagging the whole archive, and any
Lightroom smart collections or exports built on the old field break silently.

---

## Other things noted in passing

- **`--iso` as a first-class field.** Independently useful even if none of the
  above happens. Straightforward: one entry in `tag.js` `params`, one EXIF tag,
  one XMP mirror.
- **Push/pull as a separate input** rather than baked into a text string, so it
  could drive both `RecommendedExposureIndex` and the readable field from one
  answer.
