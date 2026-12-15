// Where a matter's report comes from, for every way it is shown: the Word
// file, the PDF and the in-app viewer. The English report is rebuilt from the
// matter JSON and the run's review state on each request (cheap, no Gemini);
// the Tamil one is read from what the Tamil route saved for that exact
// English version.

const fs = require('fs');
const path = require('path');
const { buildReportData } = require('../pipeline/report-data');
const { reviewForReport } = require('../review/routes');
const { reportHash } = require('../translate/report-translate');

const MATTER_ID_RE = /^[A-Za-z0-9-]{1,64}$/;

function loadMatter(dir, matterId) {
  if (!MATTER_ID_RE.test(matterId)) return null;
  const file = path.join(dir, `${matterId}.json`);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

/**
 * @returns {null | { matter: object, english: object, tamilBase: string }}
 *   tamilBase: path without extension of this version's Tamil files (.docx / .json)
 */
function reportSource(manager, entry, matterId) {
  const dir = manager.dirOf(entry.id);
  const matter = loadMatter(dir, matterId);
  if (!matter) return null;
  const english = buildReportData(matter, { review: entry.review ? reviewForReport(entry.review) : null });
  return { matter, english, tamilBase: path.join(dir, 'reports-ta', `${matterId}-${reportHash(english)}`) };
}

/** The Tamil report data for the current English version, or null if not made yet. */
function loadTamil(source) {
  const file = `${source.tamilBase}.json`;
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : null;
}

module.exports = { reportSource, loadTamil, loadMatter, MATTER_ID_RE };
