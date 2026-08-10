// index.js — the operation registry.
//
// Everything else (CLI subcommands, the app's operation picker, the controls
// generated from `params`) is driven off this list. Adding an operation means
// adding one require and one array entry.

const { OUTPUT_FOLDER_NAMES } = require('../paths');

const border = require('./border');
const instagram = require('./instagram');
const tag = require('./tag');

// Order here is the order shown in the app's dropdown and in `--help`.
const OPERATIONS = [border, instagram.post, instagram.story, tag];

// An operation writing to a folder the recursion guard doesn't know about would
// re-process its own output on the next run over the parent folder. That bug is
// invisible until someone runs the tool twice, so fail loudly at load instead.
for (const operation of OPERATIONS) {
  if (operation.outputFolder && !OUTPUT_FOLDER_NAMES.includes(operation.outputFolder)) {
    throw new Error(
      `Operation "${operation.id}" writes to "${operation.outputFolder}", which is ` +
        'missing from OUTPUT_FOLDER_NAMES in paths.js.'
    );
  }
}

function list() {
  return OPERATIONS;
}

function get(id) {
  return OPERATIONS.find((op) => op.id === id) || null;
}

/** Fill in defaults for any param the caller didn't supply. */
function defaultParams(operation) {
  const params = {};
  for (const param of operation.params) params[param.name] = param.default;
  return params;
}

module.exports = { list, get, defaultParams };
