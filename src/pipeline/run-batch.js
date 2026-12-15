// Shared by the CLI (run.js) and the upload server (server.js): stages
// 02-05 end to end for a set of files into one output directory —
// ingest, reconcile into matter(s), map to template, generate reports and
// the reviewer page. One place for this so the two front ends can't drift.

const fs = require('fs');
const path = require('path');
const { runOnFiles, OUTPUT_DIR: DEFAULT_EXTRACTIONS_DIR } = require('./ingest');
const { buildMattersFromRecords, loadExtractionRecords } = require('./matter');
const { buildReportData } = require('./report-data');
const { generateReportFile } = require('./generate-report');
const { generateReviewHtml } = require('./review-html');

async function processBatch(entries, { outputDir, onProgress, onUsage, shouldStop, onPhase = () => {}, ai } = {}) {
  const extractionsDir = path.join(outputDir, 'extractions');
  fs.mkdirSync(extractionsDir, { recursive: true });

  const results = await runOnFiles(entries, { outputDir: extractionsDir, onProgress, onUsage, shouldStop, ai });

  onPhase('finishing'); // title chain, report and review page
  const { matters, unclassified, reviewPath } = await writeOutputs(loadExtractionRecords(extractionsDir), outputDir);
  return { results, matters, unclassified, reviewPath, extractionsDir };
}

// Stages 03-05 from extraction records already in hand: reconcile into
// matters, write each matter's JSON and report, and the review page. No
// Gemini calls — this is also how a reviewed run is rebuilt after
// corrections. `review` (optional) carries the reviewer's sign-off into the
// report's notes.
async function writeOutputs(records, outputDir, { review = null } = {}) {
  const { matters, unclassified } = buildMattersFromRecords(records);
  for (const matter of matters) {
    fs.writeFileSync(path.join(outputDir, `${matter.matterId}.json`), JSON.stringify(matter, null, 2));
    const reportData = buildReportData(matter, { review });
    await generateReportFile(reportData, path.join(outputDir, `Legal-Scrutiny-Report-${matter.matterId}.docx`));
  }
  const reviewPath = path.join(outputDir, 'matter-review.html');
  fs.writeFileSync(reviewPath, generateReviewHtml({ matters, unclassified }));
  return { matters, unclassified, reviewPath };
}

module.exports = { processBatch, writeOutputs, DEFAULT_EXTRACTIONS_DIR };
