// Stage 05 "Generate .docx": fills the Legal Scrutiny Report template with
// the token map from report-data.js. Structurally this is the same template
// built at output/Legal-Scrutiny-Report-Template.docx — cover fields,
// per-section findings boxes, a conclusion table — except every placeholder
// is now bound to real matter data instead of a bracketed prompt.

const fs = require('fs');
const {
  Document, Packer, Paragraph, TextRun, HeadingLevel, AlignmentType,
  Table, TableRow, TableCell, WidthType, BorderStyle, ShadingType, VerticalAlign,
  Header, ImageRun,
} = require('docx');
const { fitInside } = require('../branding/image');

const PAGE_WIDTH = 12240;
const PAGE_HEIGHT = 15840;
const MARGIN = 1440;
const CONTENT_WIDTH = PAGE_WIDTH - MARGIN * 2;
const GRAY = '808080';
const LABEL_COLOR = '444444';
const RULE_COLOR = 'BFBFBF';

const { ENGLISH_LABELS } = require('./report-labels');
// Word uses the complex-script font for Tamil text.
const FONT = { ascii: 'Calibri', hAnsi: 'Calibri', cs: 'Nirmala UI' };

function sectionHeading(number, title) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 320, after: 160 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: RULE_COLOR, space: 4 } },
    children: [new TextRun({ text: `${number}. ${title}`, bold: true })],
  });
}

function plainHeading(title) {
  return new Paragraph({
    heading: HeadingLevel.HEADING_1,
    spacing: { before: 320, after: 160 },
    border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: RULE_COLOR, space: 4 } },
    children: [new TextRun({ text: title, bold: true })],
  });
}

// Renders free text (possibly multi-line, with a leading DRAFT_NOTE) as a
// shaded findings block, one Paragraph per line so nothing collapses.
function findingsBlock(text, label = ENGLISH_LABELS.findings) {
  const lines = String(text).split('\n');
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA },
    columnWidths: [CONTENT_WIDTH],
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: CONTENT_WIDTH, type: WidthType.DXA },
            shading: { type: ShadingType.CLEAR, fill: 'F2F2F2' },
            margins: { top: 140, bottom: 140, left: 160, right: 160 },
            children: lines.map((line, i) =>
              new Paragraph({
                spacing: { after: line ? 60 : 100 },
                children: [
                  ...(i === 0 ? [new TextRun({ text: `${label}: `, bold: true, color: LABEL_COLOR, size: 20 })] : []),
                  new TextRun({
                    text: line,
                    italics: i === 0,
                    color: i === 0 ? GRAY : undefined,
                    size: i === 0 ? 20 : 21,
                  }),
                ],
              }),
            ),
          }),
        ],
      }),
    ],
  });
}

function coverFieldRow(label, value) {
  return new TableRow({
    children: [
      new TableCell({
        width: { size: 2600, type: WidthType.DXA },
        margins: { top: 100, bottom: 100, left: 0, right: 150 },
        verticalAlign: VerticalAlign.CENTER,
        borders: { top: { style: BorderStyle.NONE }, bottom: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE } },
        children: [new Paragraph({ children: [new TextRun({ text: label, bold: true })] })],
      }),
      new TableCell({
        width: { size: CONTENT_WIDTH - 2600, type: WidthType.DXA },
        margins: { top: 100, bottom: 100, left: 150, right: 0 },
        verticalAlign: VerticalAlign.CENTER,
        borders: {
          top: { style: BorderStyle.NONE }, left: { style: BorderStyle.NONE }, right: { style: BorderStyle.NONE },
          bottom: { style: BorderStyle.SINGLE, size: 4, color: RULE_COLOR },
        },
        children: [new Paragraph({ children: [new TextRun({ text: value })] })],
      }),
    ],
  });
}

function conclusionRow(number, question, systemSuggested) {
  const colA = Math.round(CONTENT_WIDTH * 0.55);
  const colB = CONTENT_WIDTH - colA;
  const cellBorders = {
    top: { style: BorderStyle.SINGLE, size: 4, color: RULE_COLOR },
    bottom: { style: BorderStyle.SINGLE, size: 4, color: RULE_COLOR },
    left: { style: BorderStyle.SINGLE, size: 4, color: RULE_COLOR },
    right: { style: BorderStyle.SINGLE, size: 4, color: RULE_COLOR },
  };
  return new Table({
    width: { size: CONTENT_WIDTH, type: WidthType.DXA },
    columnWidths: [colA, colB],
    rows: [
      new TableRow({
        children: [
          new TableCell({
            width: { size: colA, type: WidthType.DXA },
            margins: { top: 100, bottom: 100, left: 100, right: 100 },
            borders: cellBorders,
            children: [new Paragraph({ children: [new TextRun({ text: `${number}. ${question}` })] })],
          }),
          new TableCell({
            width: { size: colB, type: WidthType.DXA },
            margins: { top: 100, bottom: 100, left: 100, right: 100 },
            borders: cellBorders,
            children: [new Paragraph({ children: [new TextRun({ text: systemSuggested, italics: true, color: GRAY, size: 20 })] })],
          }),
        ],
      }),
    ],
  });
}

// The firm's letterhead on every page: logo, then company name, over a rule.
// Logo fitted inside 170 × 50 px, keeping its shape.
const NO_BORDER = { style: BorderStyle.NONE, size: 0, color: 'FFFFFF' };
function brandHeader(branding) {
  if (!branding?.companyName && !branding?.logo) return null;
  const logo = branding.logo && fitInside(branding.logo, 170, 50);
  const cells = [];
  if (logo) {
    cells.push(new TableCell({
      width: { size: 2800, type: WidthType.DXA },
      verticalAlign: VerticalAlign.CENTER,
      borders: { top: NO_BORDER, bottom: NO_BORDER, left: NO_BORDER, right: NO_BORDER },
      children: [new Paragraph({ children: [new ImageRun({ type: branding.logo.type, data: branding.logo.buffer, transformation: logo })] })],
    }));
  }
  cells.push(new TableCell({
    width: { size: CONTENT_WIDTH - (logo ? 2800 : 0), type: WidthType.DXA },
    verticalAlign: VerticalAlign.CENTER,
    borders: { top: NO_BORDER, bottom: NO_BORDER, left: NO_BORDER, right: NO_BORDER },
    children: [new Paragraph({ alignment: AlignmentType.RIGHT, children: [new TextRun({ text: branding.companyName || '', bold: true, size: 26, font: FONT })] })],
  }));
  return new Header({
    children: [
      new Table({
        width: { size: CONTENT_WIDTH, type: WidthType.DXA },
        columnWidths: logo ? [2800, CONTENT_WIDTH - 2800] : [CONTENT_WIDTH],
        borders: { top: NO_BORDER, bottom: NO_BORDER, left: NO_BORDER, right: NO_BORDER, insideHorizontal: NO_BORDER, insideVertical: NO_BORDER },
        rows: [new TableRow({ children: cells })],
      }),
      new Paragraph({ border: { bottom: { style: BorderStyle.SINGLE, size: 6, color: RULE_COLOR, space: 1 } }, spacing: { after: 120 }, children: [] }),
    ],
  });
}

/**
 * @param {object} reportData from buildReportData (or the Tamil version)
 * @param {{ branding?: { companyName: string, logo: object|null } }} [opts] the firm profile for the header
 */
function generateReportBuffer(reportData, { branding = null } = {}) {
  const children = [];
  const L = { ...ENGLISH_LABELS, ...(reportData.labels || {}) };

  children.push(
    new Paragraph({
      heading: HeadingLevel.TITLE,
      alignment: AlignmentType.CENTER,
      spacing: { after: 60 },
      children: [new TextRun({ text: L.title, bold: true })],
    }),
    new Paragraph({
      alignment: AlignmentType.CENTER,
      spacing: { after: 240 },
      children: [new TextRun({ text: `(${reportData.subtitle || 'Title Verification Report — System-Generated Draft'})`, italics: true, color: GRAY })],
    }),
  );
  if (L.machineNote) {
    children.push(new Paragraph({ alignment: AlignmentType.CENTER, spacing: { after: 240 }, children: [new TextRun({ text: L.machineNote, bold: true, color: '9C2B2B', size: 20 })] }));
  }

  children.push(
    new Table({
      width: { size: CONTENT_WIDTH, type: WidthType.DXA },
      columnWidths: [2600, CONTENT_WIDTH - 2600],
      rows: [
        coverFieldRow(L.referenceNo, reportData.referenceNo),
        coverFieldRow(L.dateOfReport, reportData.dateOfReport),
        coverFieldRow(L.clientPurchaser, reportData.clientPurchaser),
        coverFieldRow(L.vendors, reportData.vendors),
        coverFieldRow(L.propertySchedule, reportData.propertySchedule),
        coverFieldRow(L.surveyNo, reportData.surveyNo),
        coverFieldRow(L.preparedBy, '[ADVOCATE / LAW FIRM NAME]'),
        coverFieldRow(L.enrollment, '[ENROLLMENT NUMBER]'),
      ],
    }),
  );
  children.push(new Paragraph({ text: '', spacing: { after: 200 } }));

  ['section1', 'section2', 'section3', 'section4', 'section5'].forEach((key, i) => {
    children.push(sectionHeading(i + 1, L.sections[key]));
    children.push(findingsBlock(reportData.sections[key], L.findings));
    children.push(new Paragraph({ text: '', spacing: { after: 80 } }));
  });

  if (reportData.redFlags) {
    children.push(plainHeading(L.redFlags));
    children.push(findingsBlock(reportData.redFlags, L.redFlagsLabel));
    children.push(new Paragraph({ text: '', spacing: { after: 200 } }));
  }

  children.push(plainHeading(L.conclusion));
  children.push(new Paragraph({
    spacing: { after: 160 },
    children: [new TextRun(L.conclusionIntro)],
  }));
  reportData.conclusion.forEach((row, i) => {
    children.push(conclusionRow(i + 1, row.question, row.systemSuggested));
    children.push(new Paragraph({ text: '', spacing: { after: 100 } }));
  });

  children.push(new Paragraph({ text: '', spacing: { after: 200 } }));
  children.push(new Paragraph({ children: [new TextRun({ text: L.finalOpinion, bold: true })] }));
  children.push(findingsBlock(reportData.overallOpinion, L.overallOpinion));

  children.push(new Paragraph({ text: '', spacing: { before: 400 } }));
  children.push(new Paragraph({ children: [new TextRun({ text: 'For [LAW FIRM / ADVOCATE NAME]', bold: true })] }));
  children.push(new Paragraph({ children: [new TextRun({ text: '[Signature]', italics: true, color: GRAY })] }));
  children.push(new Paragraph({ children: [new TextRun('Advocate')] }));
  children.push(new Paragraph({ children: [new TextRun({ text: '[Place]', italics: true, color: GRAY })] }));
  children.push(new Paragraph({ children: [new TextRun({ text: '[Date]', italics: true, color: GRAY })] }));

  const header = brandHeader(branding);
  const doc = new Document({
    styles: { default: { document: { run: { font: FONT, size: 22 } } } },
    sections: [
      {
        properties: {
          page: {
            size: { width: PAGE_WIDTH, height: PAGE_HEIGHT },
            // A letterhead needs more room at the top of the page.
            margin: { top: header ? 2000 : MARGIN, bottom: MARGIN, left: MARGIN, right: MARGIN, header: 600 },
          },
        },
        ...(header ? { headers: { default: header } } : {}),
        children,
      },
    ],
  });

  return Packer.toBuffer(doc);
}

async function generateReportFile(reportData, outPath, opts = {}) {
  const buffer = await generateReportBuffer(reportData, opts);
  fs.writeFileSync(outPath, buffer);
  return outPath;
}

module.exports = { generateReportBuffer, generateReportFile };
