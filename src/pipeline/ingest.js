const fs = require('fs');
const { keyProblem } = require('../gemini/key-problems');
const path = require('path');
const { createClient, uploadDocument, classifyDocument, extractFields } = require('../gemini/client');
const { countPdfPages } = require('./timings');
const { validateExtraction } = require('./validate');
const { mergeRuns } = require('./consensus');

// Independent extractions per document, merged by consensus.js. 1 disables it.
const CONSENSUS_RUNS = Math.max(1, Number(process.env.CONSENSUS_RUNS) || 2);
// "adaptive" (default): read once, and read again only when the first
// reading looks doubtful (see needsSecondReading). "always": every reading
// up front, in parallel — the original behaviour, about twice the cost.
const CONSENSUS_MODE = process.env.CONSENSUS_MODE === 'always' ? 'always' : 'adaptive';
// Very long deeds are re-read as a precaution. On the 15 Dec benchmark
// 3.1 Pro read a 50-page deed perfectly in one pass, hence the high default.
const LONG_DOCUMENT_PAGES = Number(process.env.LONG_DOCUMENT_PAGES) || 60;
// Validation warnings that point to a misreading (a second reading may fix
// them), as opposed to ones describing the deed itself — e.g. a schedule
// entry that genuinely has no survey number, which recurs on every reading.
const MISREAD_WARNING = /does not match the standard|not in the known unit list|under one cent|is not numeric|only a scheduleLabel/;

/**
 * Why a first reading should be double-checked, or [] if it looks complete.
 * @returns {string[]} reasons, kept on the record so a reviewer can see them
 */
function needsSecondReading(extraction, { pages, typeId } = {}) {
  const reasons = [];
  const validation = validateExtraction(extraction, typeId);
  if (!validation.isClean) reasons.push('validation errors');
  if (validation.warnings.some((w) => MISREAD_WARNING.test(w))) reasons.push('a value looks misread');
  if (pages && pages > LONG_DOCUMENT_PAGES) reasons.push(`long document (${pages} pages)`);
  if (!extraction.executionDate) reasons.push('no execution date');
  if ((extraction.parties || []).length < 2) reasons.push('fewer than two parties');
  if (/illegible|unclear|ambiguous|could not|cannot be read|not legible/i.test(extraction.notes || '')) {
    reasons.push('the model noted unclear text');
  }
  return reasons;
}

async function runExtractions(count, client, file, typeId, onUsage, onFinished) {
  const settled = await Promise.allSettled(Array.from({ length: count }, () =>
    extractFields(client, file, typeId, { onUsage }).finally(onFinished)));
  return settled;
}

// Reads the deed CONSENSUS_RUNS times (always) or once plus a top-up when
// needed (adaptive). A reading that fails is dropped — the document still
// extracts from the survivors, flagged as single-run; only all failing is an
// error.
async function extractWithConsensus(client, file, typeId, progress = () => {}, onUsage, { pages } = {}) {
  let finished = 0;
  let total = CONSENSUS_MODE === 'always' ? CONSENSUS_RUNS : 1;
  const onFinished = () => {
    finished += 1;
    progress('extract-run-finished', { finished, total });
  };
  let settled = await runExtractions(total, client, file, typeId, onUsage, onFinished);
  let secondReadingReasons = [];

  const firstOk = settled.find((r) => r.status === 'fulfilled');
  if (CONSENSUS_MODE === 'adaptive' && CONSENSUS_RUNS > 1) {
    secondReadingReasons = firstOk ? needsSecondReading(firstOk.value, { pages, typeId }) : ['first reading failed'];
    if (secondReadingReasons.length) {
      const more = CONSENSUS_RUNS - 1;
      total += more;
      progress('extract-run-finished', { finished, total });
      settled = [...settled, ...(await runExtractions(more, client, file, typeId, onUsage, onFinished))];
    }
  }

  const runs = settled.filter((r) => r.status === 'fulfilled').map((r) => r.value);
  if (runs.length === 0) throw settled[0].reason;
  const { merged, disagreements } = mergeRuns(runs);
  return {
    extraction: merged,
    consensus: {
      mode: CONSENSUS_MODE,
      runsRequested: total,
      runsSucceeded: runs.length,
      disagreements,
      secondReadingReasons,
    },
  };
}

const OUTPUT_DIR = path.join(__dirname, '..', '..', 'output', 'extractions');

function outputPathFor(filePath, outputDir) {
  const base = path.basename(filePath, path.extname(filePath)).replace(/[^a-z0-9-_ ]/gi, '').trim().replace(/\s+/g, '-');
  return path.join(outputDir, `${base}.json`);
}

// Runs stages 02 (per-document understanding) of the pipeline for one file:
// upload -> classify -> extract (if classified) -> validate -> persist.
// Returns the same record it writes to disk. `onProgress(stage, extra)` is
// optional — the CLI ignores it (console output already shows progress),
// the upload server uses it to report live per-file status.
async function runOnFile(filePath, { ai, label, outputDir = OUTPUT_DIR, onProgress, onUsage } = {}) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }
  const client = ai || createClient();
  const startedAt = new Date().toISOString();
  const progress = onProgress || (() => {});
  // Usage of this document's calls, kept on its record and passed upward.
  const usage = [];
  const recordUsage = (entry) => {
    const labelled = { ...entry, label: label || path.basename(filePath) };
    usage.push(labelled);
    if (onUsage) onUsage(labelled);
  };

  progress('uploading');
  const file = await uploadDocument(client, filePath);
  progress('classifying');
  const classification = await classifyDocument(client, file, { onUsage: recordUsage });
  progress('classified', { classification });

  let extraction = null;
  let validation = null;
  let consensus = null;

  if (classification.documentType !== 'UNCLASSIFIED') {
    progress('extracting', { runsTotal: CONSENSUS_MODE === 'always' ? CONSENSUS_RUNS : 1 });
    const pages = countPdfPages(fs.readFileSync(filePath));
    ({ extraction, consensus } = await extractWithConsensus(client, file, classification.documentType, progress, recordUsage, { pages }));
    progress('checking');
    validation = validateExtraction(extraction, classification.documentType);
    progress('extracted', { validation });
  }

  const record = {
    sourceFile: filePath,
    label: label || path.basename(filePath),
    startedAt,
    finishedAt: new Date().toISOString(),
    geminiFile: { name: file.name, uri: file.uri, mimeType: file.mimeType },
    classification,
    extraction,
    consensus,
    validation,
    usage,
    needsReview:
      classification.documentType === 'UNCLASSIFIED' ||
      classification.confidence !== 'HIGH' ||
      Boolean(validation && (!validation.isClean || validation.warnings.length > 0)) ||
      Boolean(consensus && (consensus.disagreements.length > 0 || consensus.runsSucceeded < consensus.runsRequested)),
  };

  fs.mkdirSync(outputDir, { recursive: true });
  fs.writeFileSync(outputPathFor(filePath, outputDir), JSON.stringify(record, null, 2));
  progress('done', { record });

  return record;
}

// `shouldStop()` (optional) is asked before each document; a non-empty
// string stops the batch there, and that string is the reason given for every
// document not started (used for the per-run budget cap).
// `ai` is a Gemini client; tests pass a stand-in.
async function runOnFiles(entries, { outputDir = OUTPUT_DIR, onProgress, onUsage, shouldStop = () => null, ai } = {}) {
  const client = ai || createClient();
  const results = [];
  for (const entry of entries) {
    const filePath = typeof entry === 'string' ? entry : entry.file;
    const label = typeof entry === 'string' ? undefined : entry.label;
    const stopReason = shouldStop();
    if (stopReason) {
      if (onProgress) onProgress(label || filePath, 'skipped', { message: stopReason });
      results.push({ sourceFile: filePath, label, skipped: stopReason });
      continue;
    }
    process.stdout.write(`\n→ ${label || filePath}\n`);
    try {
      const record = await runOnFile(filePath, {
        ai: client,
        label,
        outputDir,
        onUsage,
        onProgress: onProgress && ((stage, extra) => onProgress(label || filePath, stage, extra)),
      });
      results.push(record);
      printSummary(record);
    } catch (err) {
      console.error(`  ✗ failed: ${err.message}`);
      const message = keyProblem(err) || err.message;
      if (onProgress) onProgress(label || filePath, 'error', { message });
      results.push({ sourceFile: filePath, label, error: message });
    }
  }
  return results;
}

function printSummary(record) {
  const { classification, validation, needsReview } = record;
  console.log(`  type: ${classification.documentType} (${classification.confidence})`);
  if (classification.languagesObserved?.length) {
    console.log(`  languages: ${classification.languagesObserved.join(', ')}`);
  }
  if (validation) {
    console.log(`  validation: ${validation.errors.length} error(s), ${validation.warnings.length} warning(s)`);
    validation.errors.forEach((e) => console.log(`    ✗ ${e}`));
    validation.warnings.forEach((w) => console.log(`    ! ${w}`));
  }
  if (record.consensus) {
    const c = record.consensus;
    console.log(`  consensus: ${c.runsSucceeded}/${c.runsRequested} runs, ${c.disagreements.length} flagged field(s)`);
    c.disagreements.slice(0, 10).forEach((d) => console.log(`    ~ ${d.kind} ${d.path}: ${JSON.stringify(d.values)}`));
  }
  console.log(`  needs review: ${needsReview ? 'yes' : 'no'}`);
}

module.exports = { runOnFile, runOnFiles, outputPathFor, needsSecondReading, extractWithConsensus, OUTPUT_DIR, CONSENSUS_RUNS, CONSENSUS_MODE };
