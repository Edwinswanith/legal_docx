// The Legal Scrutiny Report as a PDF, from the same report data and labels as
// the Word file (generate-report.js), so the two always say the same thing.
//
// Fonts: Noto Sans (OFL), embedded. Google ships it split by script, so each
// run of text is set in the first font that has its characters — Latin,
// Latin Extended (₹), then Tamil — switching mid-line where needed. pdfkit's
// font engine does the Tamil shaping (vowel-sign reordering, conjuncts).

const fs = require('fs');
const path = require('path');
const PDFDocument = require('pdfkit');
const fontkit = require('fontkit');
const { ENGLISH_LABELS } = require('./report-labels');
const { fitInside } = require('../branding/image');

const FONT_DIR = path.join(__dirname, '..', '..', 'node_modules', '@fontsource');
const FAMILIES = [
  { name: 'latin', dir: 'noto-sans', file: 'noto-sans-latin' },
  { name: 'latinext', dir: 'noto-sans', file: 'noto-sans-latin-ext' },
  { name: 'tamil', dir: 'noto-sans-tamil', file: 'noto-sans-tamil-tamil' },
];
const fontPath = (f, weight) => path.join(FONT_DIR, f.dir, 'files', `${f.file}-${weight}-normal.woff`);

// Loaded once: the font files and which characters each covers.
const loaded = FAMILIES.map((f) => ({ ...f, face: fontkit.create(fs.readFileSync(fontPath(f, 400))) }));
// Characters none of the fonts has, written another way.
const SUBSTITUTES = { '→': '->', '←': '<-', '≈': '~', '≤': '<=', '≥': '>=', '✓': 'v', '✔': 'v', '✗': 'x', '\u00a0': ' ' };
const covered = (ch) => loaded.find((f) => [...ch].every((c) => f.face.hasGlyphForCodePoint(c.codePointAt(0))));

const INK = '#1f2328';
const GRAY = '#6b7280';
const RULE = '#bfbfbf';
const SHADE = '#f2f2f2';
const DRAFT_RED = '#9c2b2b';

const isJoiner = (ch) => /\s|‌|‍/.test(ch);

/** Splits text into runs, each with the font family that can draw it. */
function fontRuns(text) {
  const runs = [];
  [...String(text ?? '')].forEach((raw) => {
    const swapped = SUBSTITUTES[raw] ?? raw;
    // Anything no font can draw becomes "?" rather than an empty box.
    const ch = isJoiner(swapped) || covered(swapped) ? swapped : '?';
    const last = runs[runs.length - 1];
    // Spaces and joiners stay in the current run so Tamil words shape whole.
    const family = isJoiner(ch) && last ? last.family : covered(ch).name;
    if (last && last.family === family) last.text += ch;
    else runs.push({ family, text: ch });
  });
  return runs;
}

// With a letterhead the text starts lower, below it.
const HEADER_TOP = 28;
const HEADER_LOGO = { width: 130, height: 38 };

function createPdf({ letterhead = false, author = null } = {}) {
  const doc = new PDFDocument({
    size: 'A4',
    margins: { top: letterhead ? 96 : 60, bottom: 70, left: 60, right: 60 },
    bufferPages: true,
    info: { Title: 'Legal Scrutiny Report', ...(author ? { Author: author } : {}) },
  });
  FAMILIES.forEach((f) => {
    doc.registerFont(`${f.name}-400`, fontPath(f, 400));
    doc.registerFont(`${f.name}-700`, fontPath(f, 700));
  });
  return doc;
}

// Words, each a list of pieces (a piece is text in one font). A line may
// only break after a piece that ends in a space, so "₹2,520" — two fonts —
// stays together.
function words(runs, bold) {
  const out = [];
  let word = [];
  runs.forEach((r) => (r.text.match(/\S+\s*|\s+/g) || []).forEach((t) => {
    word.push({ font: `${r.family}-${bold ? 700 : 400}`, text: t });
    if (/\s$/.test(t)) { out.push(word); word = []; }
  }));
  if (word.length) out.push(word);
  return out;
}

function wrap(doc, ws, size, width) {
  const measure = (p, trim) => doc.font(p.font).fontSize(size).widthOfString(trim ? p.text.trimEnd() : p.text);
  const lines = [];
  let line = [];
  let used = 0;
  ws.forEach((w) => {
    const pieces = w.map((p) => ({ ...p, w: measure(p, false) }));
    const full = pieces.reduce((n, p) => n + p.w, 0);
    const trimmed = full - pieces[pieces.length - 1].w + measure(pieces[pieces.length - 1], true);
    if (line.length && used + trimmed > width) { lines.push(line); line = []; used = 0; }
    line.push(...pieces);
    used += full;
  });
  if (line.length) lines.push(line);
  return lines;
}

/**
 * Writes one paragraph of mixed-script text at the cursor. Lines are laid out
 * here rather than by pdfkit's chained text, which mis-centres lines that
 * switch font and puts Tamil and Latin on different baselines.
 */
function write(doc, text, { size = 10.5, bold = false, color = INK, align = 'left', indent = 0, gap = 4, width } = {}) {
  const left = doc.page.margins.left + indent;
  const w = width ?? doc.page.width - doc.page.margins.left - doc.page.margins.right - indent;
  const lines = wrap(doc, words(fontRuns(text || ' '), bold), size, w);
  let top = doc.y;
  lines.forEach((line) => {
    const tamil = line.some((p) => p.font.startsWith('tamil'));
    const height = size * (tamil ? 1.75 : 1.45);
    if (top + height > doc.page.height - doc.page.margins.bottom) {
      doc.addPage();
      top = doc.page.margins.top;
    }
    const lineWidth = line.reduce((n, p) => n + p.w, 0) - (line[line.length - 1].w - doc.font(line[line.length - 1].font).fontSize(size).widthOfString(line[line.length - 1].text.trimEnd()));
    let x = left + (align === 'center' ? (w - lineWidth) / 2 : align === 'right' ? w - lineWidth : 0);
    const baseline = top + size * (tamil ? 1.25 : 1.1);
    line.forEach((p) => {
      doc.font(p.font).fontSize(size).fillColor(color).text(p.text, x, baseline, { lineBreak: false, baseline: 'alphabetic' });
      x += p.w;
    });
    top += height;
  });
  doc.x = doc.page.margins.left;
  doc.y = top + (gap / 10) * size;
}

function heading(doc, text) {
  if (doc.y > doc.page.height - 160) doc.addPage();
  doc.moveDown(0.6);
  write(doc, text, { size: 12.5, bold: true, gap: 2 });
  const y = doc.y;
  doc.moveTo(doc.page.margins.left, y).lineTo(doc.page.width - doc.page.margins.right, y).lineWidth(0.6).strokeColor(RULE).stroke();
  doc.moveDown(0.5);
}

// A findings block: light shading down the left edge, label, then each line.
function block(doc, text, label) {
  const startPage = doc.bufferedPageRange().count;
  const top = doc.y;
  write(doc, label, { size: 9, bold: true, color: GRAY, indent: 10, gap: 2 });
  String(text ?? '').split('\n').forEach((line) => write(doc, line, { indent: 10, gap: line.trim() ? 2 : 1 }));
  if (doc.bufferedPageRange().count === startPage) {
    doc.save().rect(doc.page.margins.left, top - 4, 3, doc.y - top + 4).fill(RULE).restore();
  }
  doc.moveDown(0.6);
}

function coverTable(doc, rows) {
  const left = doc.page.margins.left;
  const labelWidth = 170;
  const valueWidth = doc.page.width - left - doc.page.margins.right - labelWidth;
  rows.forEach(([label, value]) => {
    if (doc.y > doc.page.height - 120) doc.addPage();
    const y = doc.y;
    write(doc, label, { size: 9.5, bold: true, color: GRAY, width: labelWidth - 10, gap: 0 });
    const afterLabel = doc.y;
    doc.y = y;
    write(doc, value, { indent: labelWidth, width: valueWidth, gap: 0 });
    doc.y = Math.max(doc.y, afterLabel) + 5;
    doc.moveTo(left, doc.y - 2).lineTo(left + labelWidth + valueWidth, doc.y - 2).lineWidth(0.3).strokeColor(SHADE).stroke();
  });
  doc.moveDown(0.8);
}

// The firm's letterhead at the top of every page: logo left, company name
// right, a rule under both.
function letterhead(doc, branding) {
  const left = doc.page.margins.left;
  const right = doc.page.width - doc.page.margins.right;
  const logo = branding.logo && fitInside(branding.logo, HEADER_LOGO.width, HEADER_LOGO.height);
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    if (logo) doc.image(branding.logo.buffer, left, HEADER_TOP + (HEADER_LOGO.height - logo.height) / 2, logo);
    if (branding.companyName) {
      const nameLeft = logo ? left + logo.width + 16 : left;
      const savedTop = doc.page.margins.top;
      doc.page.margins.top = 0;
      doc.y = HEADER_TOP + HEADER_LOGO.height / 2 - 9;
      write(doc, branding.companyName, { size: 12, bold: true, align: 'right', indent: nameLeft - left, width: right - nameLeft, gap: 0 });
      doc.page.margins.top = savedTop;
    }
    const ruleY = HEADER_TOP + HEADER_LOGO.height + 10;
    doc.moveTo(left, ruleY).lineTo(right, ruleY).lineWidth(0.6).strokeColor(RULE).stroke();
  }
}

function footer(doc, note) {
  const range = doc.bufferedPageRange();
  for (let i = 0; i < range.count; i += 1) {
    doc.switchToPage(range.start + i);
    const y = doc.page.height - 45;
    const bottom = doc.page.margins.bottom;
    doc.page.margins.bottom = 0; // writing inside the bottom margin
    doc.fontSize(8).fillColor(GRAY).font('latin-400')
      .text(`${note}  ·  Page ${i + 1} of ${range.count}`, doc.page.margins.left, y, { width: doc.page.width - doc.page.margins.left - doc.page.margins.right, align: 'center', lineBreak: false });
    doc.page.margins.bottom = bottom;
  }
}

/**
 * @param {object} reportData from buildReportData (or the Tamil version, which carries its own labels)
 * @param {{ branding?: { companyName: string, logo: object|null } }} [opts] the firm profile for the letterhead
 * @returns {Promise<Buffer>}
 */
function generateReportPdf(reportData, { branding = null } = {}) {
  const L = { ...ENGLISH_LABELS, ...(reportData.labels || {}) };
  const hasLetterhead = Boolean(branding && (branding.companyName || branding.logo));
  const doc = createPdf({ letterhead: hasLetterhead, author: branding?.companyName || null });
  const chunks = [];
  doc.on('data', (c) => chunks.push(c));
  const done = new Promise((resolve, reject) => { doc.on('end', () => resolve(Buffer.concat(chunks))); doc.on('error', reject); });

  write(doc, L.title, { size: 18, bold: true, align: 'center', gap: 2 });
  write(doc, `(${reportData.subtitle || 'Title Verification Report — System-Generated Draft'})`, { size: 10, color: GRAY, align: 'center', gap: 6 });
  if (L.machineNote) write(doc, L.machineNote, { size: 9.5, bold: true, color: DRAFT_RED, align: 'center', gap: 8 });
  doc.moveDown(0.6);

  coverTable(doc, [
    [L.referenceNo, reportData.referenceNo],
    [L.dateOfReport, reportData.dateOfReport],
    [L.clientPurchaser, reportData.clientPurchaser],
    [L.vendors, reportData.vendors],
    [L.propertySchedule, reportData.propertySchedule],
    [L.surveyNo, reportData.surveyNo],
    [L.preparedBy, '[ADVOCATE / LAW FIRM NAME]'],
    [L.enrollment, '[ENROLLMENT NUMBER]'],
  ]);

  ['section1', 'section2', 'section3', 'section4', 'section5'].forEach((key, i) => {
    heading(doc, `${i + 1}. ${L.sections[key]}`);
    block(doc, reportData.sections[key], L.findings);
  });

  if (reportData.redFlags) {
    heading(doc, L.redFlags);
    block(doc, reportData.redFlags, L.redFlagsLabel);
  }

  heading(doc, L.conclusion);
  write(doc, L.conclusionIntro, { gap: 6 });
  reportData.conclusion.forEach((row, i) => {
    if (doc.y > doc.page.height - 120) doc.addPage();
    write(doc, `${i + 1}. ${row.question}`, { bold: true, gap: 1 });
    write(doc, row.systemSuggested, { size: 9.5, color: GRAY, indent: 14, gap: 5 });
  });

  heading(doc, L.finalOpinion);
  block(doc, reportData.overallOpinion, L.overallOpinion);

  doc.moveDown(1.5);
  ['For [LAW FIRM / ADVOCATE NAME]', '[Signature]', 'Advocate', '[Place]', '[Date]']
    .forEach((line, i) => write(doc, line, { bold: i === 0, color: i === 0 || i === 2 ? INK : GRAY, gap: 1 }));

  // Footer in Latin only (it is drawn with the Latin font): reference and page number.
  footer(doc, `${reportData.referenceNo || ''}  ·  Legal Scrutiny Report${reportData.language === 'ta' ? ' (Tamil)' : ''}`);
  if (hasLetterhead) letterhead(doc, branding);
  doc.end();
  return done;
}

module.exports = { generateReportPdf, fontRuns };
