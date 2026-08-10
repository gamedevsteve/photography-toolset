#!/usr/bin/env node
// index.js — the command line interface.
//
// Subcommands are generated from the operation registry, so adding an operation
// gives you a working CLI command for free.

const path = require('node:path');
const readline = require('node:readline/promises');
const { Command } = require('commander');

const operations = require('../core/operations');
const { collectImageFiles } = require('../core/collect');
const { processBatch } = require('../core/process-batch');
const { listManifests, describeManifest, undoManifest } = require('../core/rename-transaction');

const program = new Command()
  .name('photo-toolset')
  .description('Standardised image edits. Point it at files or folders.');

/**
 * Which key commander will store a param's value under.
 *
 * NOT the same as param.name. A param may declare a friendlier flag than its
 * internal name — filmStock is `--film`, shootDate is `--date` — and commander
 * keys options off the flag. Assuming the two match reads options.filmStock,
 * finds undefined, and silently writes nothing to the file.
 */
function optionKey(cliFlag) {
  const long = cliFlag.split(',').map((part) => part.trim()).find((part) => part.startsWith('--'));
  return long
    .replace(/^--/, '')
    .replace(/\s+.*$/, '') // drop the "<value>" placeholder
    .replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
}

for (const operation of operations.list()) {
  const command = program
    .command(`${operation.id} <inputs...>`)
    .description(operation.description);

  // One flag per declared param.
  //
  // The coercion is chosen by the param's type. Passing Number for everything —
  // which is what this did when 'border' was the only operation and every param
  // was numeric — turns --photographer "Steve Smith" into NaN, silently, and
  // writes that into the file.
  for (const param of operation.params) {
    const suffix = param.default === '' ? '' : ` (default: ${param.default})`;
    if (param.type === 'number') {
      command.option(param.cliFlag, `${param.cliHelp}${suffix}`, Number);
    } else {
      command.option(param.cliFlag, `${param.cliHelp}${suffix}`);
    }
  }

  // Names this operation's OWN default folder — 'standard-borders/' would be a
  // lie on every operation but one.
  const defaultOut = operation.outputFolder ? `${operation.outputFolder}/` : 'the default folder';
  command.option('-o, --out <folder>', `write everything to this folder instead of ${defaultOut}`);

  // Only metadata operations may edit the originals; processBatch refuses the
  // combination anyway, but there is no reason to advertise a flag that a
  // pixel operation will always reject.
  if (operation.mode === 'metadata') {
    command
      .option('--in-place', 'write to the original files instead of making copies')
      .option('--name <base>', 'rename the batch to <base>-01, <base>-02, … (requires --in-place)')
      .option('--start <n>', 'first number to use when renaming', Number, 1);
  }

  command
    .option('--dry-run', 'show exactly what would happen, change nothing')
    .option('-y, --yes', 'skip the confirmation prompt')
    .option('--no-overwrite', 'skip files whose output already exists')
    .option('-c, --concurrency <n>', 'files processed at once', Number, 2)
    .option('--json', 'machine-readable output')
    .option('-q, --quiet', 'only print failures')
    .action((inputs, options) => run(operation, inputs, options));
}

program
  .command('undo-rename [which]')
  .description('Put back the filenames from a previous rename. Defaults to the most recent.')
  .option('--list', 'show the renames that can be undone, newest last')
  .option('-y, --yes', 'skip the confirmation prompt')
  .action((which, options) => undoRename(which, options));

// ---------------------------------------------------------------------------

async function run(operation, inputs, options) {
  // Start from the declared defaults, then overlay anything passed on the CLI.
  const params = operations.defaultParams(operation);
  for (const param of operation.params) {
    const value = options[optionKey(param.cliFlag)];
    if (value !== undefined) params[param.name] = value;
  }

  const files = await collectImageFiles(inputs);

  if (files.length === 0) {
    console.error('No image files found.');
    process.exit(1);
  }

  const destination = options.inPlace
    ? { mode: 'in-place' }
    : options.out
      ? { mode: 'single-folder', folder: path.resolve(options.out) }
      : { mode: 'beside-source' };

  const naming = options.name ? { base: options.name, start: options.start } : null;

  // Plan first, always. In-place work overwrites originals and renaming moves
  // them, so the user gets to see the exact consequences before agreeing to
  // them — the same preview the app shows.
  const plan = await processBatch({ operation, params, files, destination, naming, dryRun: true });

  if (options.dryRun) {
    if (options.json) console.log(JSON.stringify(plan, null, 2));
    else printPlan(plan, operation, params, destination, naming);
    process.exit(0);
  }

  if (destination.mode === 'in-place' && !options.yes) {
    if (!options.json) printPlan(plan, operation, params, destination, naming);
    if (!(await confirm(`Modify ${plan.planned} file(s) in place?`))) {
      console.error('Cancelled. Nothing was changed.');
      process.exit(1);
    }
  }

  const summary = await processBatch({
    operation,
    params,
    files,
    destination,
    naming,
    overwrite: options.overwrite !== false,
    concurrency: options.concurrency,
    onProgress: (job) => {
      if (options.json) return;
      printJob(job, options.quiet);
    }
  });

  if (options.json) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    if (summary.renamed.length) console.log(`\nRenamed ${summary.renamed.length} file(s).`);
    if (summary.renameError) console.error(`\nRename failed: ${summary.renameError}`);
    console.log(
      `\n${summary.succeeded} saved, ${summary.skipped} skipped, ${summary.failed} failed.`
    );
  }

  // Non-zero exit if anything failed, so this composes in shell scripts.
  process.exit(summary.failed > 0 || summary.renameError ? 1 : 0);
}

async function undoRename(which, options) {
  const manifests = await listManifests();
  if (!manifests.length) {
    console.log('No renames to undo.');
    process.exit(0);
  }

  if (options.list) {
    for (const manifestPath of manifests) {
      const info = await describeManifest(manifestPath);
      const sample = info.entries[0];
      console.log(
        `${info.name}  ${String(info.count).padStart(4)} file(s)` +
          `${info.completed ? '' : '  [INTERRUPTED]'}` +
          (sample ? `  ${sample.from} -> ${sample.to}` : '')
      );
    }
    process.exit(0);
  }

  // One at a time, deliberately. Undoing several renames at once is almost
  // never what someone means, and each one moves every file in a batch.
  const chosen = which
    ? manifests.find((manifestPath) => path.basename(manifestPath, '.json') === which)
    : manifests[manifests.length - 1]; // newest last

  if (!chosen) {
    console.error(`No rename called "${which}". Use --list to see what is available.`);
    process.exit(1);
  }

  const info = await describeManifest(chosen);
  if (!options.yes) {
    console.log(`\n${info.name} — ${info.count} file(s)${info.completed ? '' : ' [INTERRUPTED]'}`);
    for (const entry of info.entries.slice(0, 10)) console.log(`  ${entry.to} -> ${entry.from}`);
    if (info.entries.length > 10) console.log(`  … and ${info.entries.length - 10} more`);
    if (!(await confirm('\nPut these filenames back?'))) {
      console.error('Cancelled. Nothing was changed.');
      process.exit(1);
    }
  }

  const result = await undoManifest(chosen);
  console.log(`Restored ${result.restored.length} file(s).`);
  for (const failure of result.failures) console.error(`  could not restore ${failure}`);

  process.exit(result.failures.length > 0 ? 1 : 0);
}

// ---------------------------------------------------------------------------

function printPlan(plan, operation, params, destination, naming) {
  const values = operation.params
    .filter((param) => params[param.name] !== '' && params[param.name] !== undefined)
    .map((param) => `  ${param.label}: ${params[param.name]}`);

  if (values.length) {
    console.log(`\n${operation.label}:`);
    console.log(values.join('\n'));
  }

  console.log(
    `\n${plan.planned} file(s), written ${
      destination.mode === 'in-place' ? 'IN PLACE (originals will be modified)' : 'to a copy'
    }.`
  );

  if (naming) {
    console.log('\nRenaming:');
    for (const job of plan.jobs) {
      if (job.status !== 'planned') continue;
      const from = path.basename(job.inputPath);
      console.log(`  ${from} -> ${job.plannedName}${job.willRename ? '' : '  (unchanged)'}`);
    }
  }

  const problems = plan.jobs.filter((job) => job.status !== 'planned');
  if (problems.length) {
    console.log('\nWill be left alone:');
    for (const job of problems) {
      console.log(`  ${path.basename(job.inputPath)} — ${job.message}`);
    }
  }
  console.log('');
}

async function confirm(question) {
  // With no terminal there is nobody to answer, and defaulting to "yes" on a
  // destructive action because stdin happens to be a pipe is not acceptable.
  if (!process.stdin.isTTY) {
    console.error(`${question} Refusing to guess with no terminal attached — pass --yes.`);
    return false;
  }
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question(`${question} [y/N] `);
    return /^y(es)?$/i.test(answer.trim());
  } finally {
    rl.close();
  }
}

function printJob(job, quiet) {
  const name = path.basename(job.inputPath);

  if (job.status === 'error') {
    console.error(`ERR  ${name} — ${job.message}`);
    return;
  }
  if (quiet) return;

  if (job.status === 'skipped') console.log(`skip ${name} — ${job.message}`);
  else console.log(`ok   ${name} — ${job.message}`);
}

program.parseAsync(process.argv).catch((err) => {
  console.error(err.message);
  process.exit(1);
});
