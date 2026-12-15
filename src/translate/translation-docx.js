// Writes a translation out as a Word document: a heading, a plain warning
// that this is a machine translation, then each page under its own heading.

const fs = require('fs');
const { Document, Packer, Paragraph, TextRun, HeadingLevel } = require('docx');
const { DIRECTIONS } = require('./translate');
const { maskAadhaarInText } = require('../privacy/aadhaar');

// Word picks the complex-script font for Tamil runs; Nirmala UI ships with
// Windows and Latha with older Office, so one of them is nearly always there.
const FONT = { ascii: 'Calibri', hAnsi: 'Calibri', cs: 'Nirmala UI' };

const run = (text, extra = {}) => new TextRun({ text, font: FONT, ...extra });

function pageParagraphs({ page, text }) {
  const lines = maskAadhaarInText(text).split(/\r?\n/);
  return [
    new Paragraph({ heading: HeadingLevel.HEADING_2, children: [run(`Page ${page}`)], pageBreakBefore: page > 1 }),
    ...lines.map((line) => new Paragraph({ children: [run(line)], spacing: { after: 80 } })),
  ];
}

/**
 * @param {{ label: string, direction: string, model: string, pages: {page:number,text:string}[], missingPages: number[], generatedAt: string }} t
 * @returns {Document}
 */
function buildTranslationDocument(t) {
  const { label: directionLabel } = DIRECTIONS[t.direction];
  const intro = [
    new Paragraph({ heading: HeadingLevel.TITLE, children: [run(t.label)] }),
    new Paragraph({ children: [run(`Translation: ${directionLabel}`, { bold: true })] }),
    new Paragraph({
      children: [run(`Machine translation by ${t.model}, ${t.generatedAt.slice(0, 10)}. For reference only — check it against the original document before relying on it.`, { italics: true })],
      spacing: { after: 200 },
    }),
  ];
  const gaps = t.missingPages.length
    ? [new Paragraph({ children: [run(`Not translated (please retry): page${t.missingPages.length > 1 ? 's' : ''} ${t.missingPages.join(', ')}.`, { bold: true, color: 'B42318' })] })]
    : [];
  return new Document({ sections: [{ children: [...intro, ...gaps, ...t.pages.flatMap(pageParagraphs)] }] });
}

async function writeTranslationDocx(translation, outPath) {
  const buffer = await Packer.toBuffer(buildTranslationDocument(translation));
  fs.writeFileSync(outPath, buffer);
  return outPath;
}

module.exports = { buildTranslationDocument, writeTranslationDocx };
