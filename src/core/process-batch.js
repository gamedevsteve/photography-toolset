// process-batch.js — run one operation over many files.
//
// Policy: NEVER fail fast. One bad file must not abort a 300-file run.
//
// The exception is the batch-wide guards at the top. Those throw, because they
// describe a request that is wrong for every file — running them 300 times to
// produce 300 identical errors helps nobody, and in the in-place case the first
// one would already have overwritten an original.
//
// BOTH front-ends (the CLI and the Electron main process) call this function
// directly. That is why every safety check lives here and not in the renderer:
// a check the CLI can walk past is not a check.

const fs = require('node:fs/promises');

const { isSupported, SUPPORTED_EXTENSIONS, extensionForFormat } = require('./formats');
const { outputFolderContaining, resolveOutputPath } = require('./paths');
const { runOperation } = require('./run-operation');
const { planNames } = require('./naming');
const { runRenameTransaction } = require('./rename-transaction');

async function processBatch(options) {
  const {
    operation,
    params,
    files,
    destination,
    naming = null, // { base, start? } — rename the batch once the work is done
    dryRun = false, // plan everything, touch nothing
    overwrite = true,
    concurrency = 2, // sharp already multi-threads internally; 2 files at once
    onProgress = () => {}, // is a good speed/memory balance for 50MP images
    shouldCancel = () => false
  } = options;

  // --- Batch-wide guards ----------------------------------------------------

  // THE guard. A 'pixels' operation decodes and re-encodes; pointed at the
  // originals it would replace every master with a re-compressed copy, and the
  // user would have no way back. Metadata operations are the only ones allowed
  // to write in place, because they never touch the pixel data at all.
  if (destination.mode === 'in-place' && operation.mode !== 'metadata') {
    throw new Error(
      `"${operation.label}" re-encodes images, so it cannot write over your originals. ` +
        'Choose a different destination.'
    );
  }

  // Renaming is deliberately tied to in-place work. Anywhere else the output
  // name is ours to choose when we create the file, so a second, riskier pass
  // that moves files around afterwards would be all downside.
  if (naming && destination.mode !== 'in-place') {
    throw new Error('Renaming is only available when writing to the original files.');
  }

  // Reject bad params once, here, rather than discovering them on file 1 of 300
  // — by which time file 1 has already been written.
  if (operation.validate) operation.validate(params);

  // Fail before any work if the name itself is unusable.
  if (naming) planNames({ files: [], naming });

  // --- Pass 1: decide everything up front, single-threaded and deterministic --
  const takenPaths = new Set();
  const jobs = [];

  // Where this operation writes, and under what name. Both are the operation's
  // to decide; a metadata operation has neither, and never reaches the branch
  // that would use them.
  const output = {
    folderName: operation.outputFolder,
    extension: operation.outputFormat ? extensionForFormat(operation.outputFormat) : null
  };

  for (const inputPath of files) {
    jobs.push(await planJob(inputPath, { destination, takenPaths, output }));
  }

  // Numbering covers every file we are actually going to process, assigned now
  // so the preview and the run agree. A file that later fails to tag keeps its
  // old name and leaves a GAP — see naming.js.
  if (naming) {
    const eligible = jobs.filter((job) => job.status === 'pending');
    const plan = planNames({ files: eligible.map((job) => job.inputPath), naming });
    eligible.forEach((job, i) => {
      job.plannedPath = plan[i].to;
      job.plannedName = plan[i].toName;
      job.willRename = plan[i].changed;
    });
  }

  // A dry run stops here: the caller wanted the plan, not the consequences.
  if (dryRun) {
    for (const job of jobs) if (job.status === 'pending') job.status = 'planned';
    return summarise(jobs, { dryRun: true, cancelled: false, renamed: [] });
  }

  // --- Pass 2: do the work --------------------------------------------------
  const total = jobs.length;
  let completed = 0;

  const queue = jobs.filter((job) => job.status === 'pending');

  // Report the up-front skips immediately so the UI shows them right away.
  for (const job of jobs) {
    if (job.status !== 'pending') onProgress({ ...job, completed: ++completed, total });
  }

  async function worker() {
    while (queue.length > 0) {
      if (shouldCancel()) return;
      const job = queue.shift();

      try {
        // In-place work writes to a directory that already exists by definition.
        if (destination.mode !== 'in-place') {
          await fs.mkdir(job.outputDir, { recursive: true });

          if (!overwrite && (await exists(job.outputPath))) {
            job.status = 'skipped';
            job.message = 'Output already exists.';
            onProgress({ ...job, completed: ++completed, total });
            continue;
          }
        }

        job.result = await runOperation({
          operation,
          params,
          inputPath: job.inputPath,
          outputPath: job.outputPath
        });
        job.status = 'ok';
        job.message = operation.describeResult(job.result);

        // Surface anything the operation could not round-trip (IPTC-IIM, MPF)
        // without turning it into a failure.
        if (job.result.warnings?.length) {
          job.message += ` — ${job.result.warnings.join('; ')}`;
        }
      } catch (err) {
        job.status = 'error';
        job.message = err.message; // keep going — this is the whole point
      }

      onProgress({ ...job, completed: ++completed, total });
    }
  }

  await Promise.all(Array.from({ length: Math.max(1, concurrency) }, () => worker()));

  const cancelled = shouldCancel();

  // --- Pass 3: rename ------------------------------------------------------
  //
  // Last, deliberately. Tagging is per-file and recoverable; renaming is
  // batch-global. Do the recoverable thing first, and only rename files that
  // actually made it — a failed file keeps its original name.
  //
  // Skipped on cancel: a half-processed batch renamed into a tidy sequence would
  // look complete when it is not.
  let renamed = [];
  if (naming && !cancelled) {
    const movers = jobs.filter((job) => job.status === 'ok' && job.willRename);
    if (movers.length) {
      try {
        const result = await runRenameTransaction(
          movers.map((job) => ({ from: job.outputPath, to: job.plannedPath }))
        );
        renamed = result.renamed;
        for (const job of movers) job.finalPath = job.plannedPath;
      } catch (err) {
        // The transaction puts everything back before it throws, so the files
        // are tagged and still under their original names. Say so plainly
        // rather than reporting the whole batch as failed.
        return summarise(jobs, {
          dryRun: false,
          cancelled,
          renamed: [],
          renameError: err.message
        });
      }
    }
  }

  return summarise(jobs, { dryRun: false, cancelled, renamed });
}

// ---------------------------------------------------------------------------

/**
 * Everything we can decide about one file without doing any work.
 * Returns a job whose status is 'pending', 'skipped' or 'error'.
 */
async function planJob(inputPath, { destination, takenPaths, output }) {
  const skip = (message) => ({ inputPath, status: 'skipped', message });

  if (!isSupported(inputPath)) {
    return skip(`Unsupported file type. Supported: ${SUPPORTED_EXTENSIONS.join(', ')}`);
  }

  // Only meaningful when we write beside the source; in the other modes the
  // output goes somewhere the user picked, so there is no loop to fall into.
  //
  // Deliberately checks EVERY output folder, not just this operation's own. A
  // bordered file fed to the Instagram operation would be bordered twice, which
  // is not what anyone pointing at a parent folder meant.
  if (destination.mode === 'beside-source') {
    const folder = outputFolderContaining(inputPath);
    if (folder) return skip(`Already inside a "${folder}" folder.`);
  }

  let stats;
  try {
    stats = await fs.lstat(inputPath);
  } catch (err) {
    return { inputPath, status: 'error', message: err.message };
  }

  // An empty file cannot be an image in any mode, and the error it would
  // otherwise produce comes from deep inside a decoder.
  if (stats.isFile() && stats.size === 0) return skip('File is empty.');

  // Writing in place through a symlink would modify a file the user never
  // selected, somewhere they are not looking. Reading through one is harmless,
  // so this is only refused for the mode that writes.
  if (stats.isSymbolicLink() && destination.mode === 'in-place') {
    return skip('This is a symbolic link, and editing in place would change the file it points at.');
  }

  try {
    const { outputDir, outputPath } = resolveOutputPath(
      inputPath,
      destination,
      takenPaths,
      output
    );
    return {
      inputPath,
      outputDir,
      outputPath,
      // Where the file ends up. The rename pass overwrites this; until then the
      // output path IS the final path, so "Reveal in Finder" always works.
      finalPath: outputPath,
      status: 'pending'
    };
  } catch (err) {
    return { inputPath, status: 'error', message: err.message };
  }
}

function summarise(jobs, { dryRun, cancelled, renamed, renameError = null }) {
  return {
    total: jobs.length,
    succeeded: jobs.filter((job) => job.status === 'ok').length,
    planned: jobs.filter((job) => job.status === 'planned').length,
    skipped: jobs.filter((job) => job.status === 'skipped').length,
    failed: jobs.filter((job) => job.status === 'error').length,
    cancelled,
    dryRun,
    renamed,
    renameError,
    jobs
  };
}

async function exists(filePath) {
  try {
    await fs.access(filePath);
    return true;
  } catch {
    return false;
  }
}

module.exports = { processBatch };
