// border.js — the white-border operation.
//
// An "operation" is a plain object with:
//   id / label / description  -> shown in the UI, and used as the CLI subcommand
//   runLabel                  -> what the app's go button says; lives here so the
//                                renderer never hardcodes one operation's wording
//   mode                      -> 'pixels' or 'metadata'; see run-operation.js
//   params                    -> ONE schema driving BOTH the app controls and the CLI flags
//   plan(size, params)        -> pure geometry; ALSO used by the live preview
//   apply(pipeline, plan)     -> the actual sharp call
//   describeResult(result)    -> the one-line summary the CLI and app print
//
// To add "crop to 9:16" later, write one more file shaped exactly like this and
// add it to index.js. The CLI subcommand and app controls appear automatically.

const { planBorder, WHITE } = require('../geometry');

module.exports = {
  id: 'border',
  label: 'White border',
  description: 'Expands the canvas with a uniform white border.',
  runLabel: 'Add Borders',

  // Decodes and re-encodes, so it must never be pointed at the originals.
  // process-batch.js refuses 'pixels' + in-place output.
  mode: 'pixels',

  // Must also appear in paths.js OUTPUT_FOLDER_NAMES, or a second run over the
  // parent folder would border its own output. index.js asserts that.
  outputFolder: 'standard-borders',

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
    return planBorder(size, params.percent);
  },

  apply(pipeline, plan) {
    if (plan.border === 0) return pipeline;

    return pipeline.extend({
      top: plan.border,
      bottom: plan.border,
      left: plan.border,
      right: plan.border,
      extendWith: 'background',
      // If the source has an alpha channel (typical PNG), alpha:1 guarantees the
      // border is solid white rather than transparent. The image's own
      // transparency is left untouched.
      background: WHITE
    });
  },

  describeResult(result) {
    return `${result.outputWidth}×${result.outputHeight} (border ${result.border}px)`;
  }
};
