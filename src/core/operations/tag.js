// tag.js — write film metadata into images without touching their pixels.
//
// This is the second base operation, and the first one with `mode: 'metadata'`.
// The mode is what tells run-operation.js to skip sharp entirely: no decode, no
// re-encode, no quality loss, and a 300MB scan is tagged in milliseconds.
//
// Why that matters here specifically: these files are masters. They go to
// Lightroom next, and every export inherits from them. A tagger that quietly
// re-encoded would degrade the master a little on each pass — measured at
// worst-pixel drift 7 -> 8 -> 10 over three metadata-only sharp passes.

const { writeTags, normaliseTags, hasAnyValue } = require('../metadata/write-tags');
const { version } = require('../../../package.json');

// Every param is `type: 'text'` or `type: 'date'`, which is what makes the
// generic control builder in the app and the CLI flag generator worth having.
const FIELDS = [
  {
    name: 'photographer',
    label: 'Photographer',
    placeholder: 'Steve Smith',
    cliFlag: '--photographer <name>',
    cliHelp: 'photographer name (EXIF Artist, XMP dc:creator)'
  },
  {
    name: 'copyright',
    label: 'Copyright',
    placeholder: '(c) 2026 Steve Smith',
    cliFlag: '--copyright <text>',
    cliHelp: 'copyright notice (EXIF Copyright, XMP dc:rights)'
  },
  {
    name: 'cameraMake',
    label: 'Camera make',
    placeholder: 'Leica',
    cliFlag: '--camera-make <text>',
    cliHelp: 'camera manufacturer (EXIF Make)'
  },
  {
    name: 'cameraModel',
    label: 'Camera model',
    placeholder: 'M6',
    cliFlag: '--camera-model <text>',
    cliHelp: 'camera model (EXIF Model)'
  },
  {
    name: 'lens',
    label: 'Lens',
    placeholder: '50mm Summicron',
    cliFlag: '--lens <text>',
    cliHelp: 'lens description (EXIF LensModel, XMP aux:Lens)'
  },
  {
    name: 'filmStock',
    label: 'Film stock',
    placeholder: 'Kodak Portra 400',
    cliFlag: '--film <text>',
    cliHelp: 'film stock; also written as a searchable XMP keyword'
  },
  {
    name: 'location',
    label: 'Location',
    placeholder: 'Louisville, KY',
    cliFlag: '--location <text>',
    cliHelp: 'place name, stored exactly as typed (XMP Iptc4xmpCore:Location)'
  }
];

module.exports = {
  id: 'tag',
  label: 'Film metadata',
  description: 'Writes photographer, camera, film and location metadata without re-encoding.',
  runLabel: 'Write Metadata',

  // The discriminator. run-operation.js branches on this before it builds
  // anything, and process-batch.js refuses to combine 'pixels' with in-place
  // output. See the comment in run-operation.js.
  mode: 'metadata',

  params: [
    ...FIELDS.map((field) => ({ ...field, type: 'text', default: '' })),
    {
      name: 'shootDate',
      label: 'Shoot date',
      type: 'date',
      default: '',
      placeholder: 'YYYY-MM-DD',
      cliFlag: '--date <YYYY-MM-DD>',
      cliHelp: 'date the photo was taken (EXIF DateTimeOriginal); optional'
    }
  ],

  /**
   * Reject a batch before any file is touched, rather than failing 300 times.
   * Called by run-operation.js once per run.
   */
  validate(params) {
    const tags = normaliseTags(params); // throws on a malformed date
    if (!hasAnyValue(tags)) {
      throw new Error('Fill in at least one metadata field.');
    }
  },

  async run({ inputPath, params }) {
    return writeTags(inputPath, { ...params, software: `Photo Toolset ${version}` });
  },

  describeResult(result) {
    if (!result.changed) return 'already up to date';
    return `tagged (${result.format})`;
  }
};
