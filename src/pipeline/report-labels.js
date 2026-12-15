// Headings and cover labels of the Legal Scrutiny Report, shared by the Word
// file, the PDF and the in-app report viewer so all three read the same.

// English: the default. A translated report carries its own set in reportData.labels.
const ENGLISH_LABELS = Object.freeze({
  title: 'LEGAL SCRUTINY REPORT',
  referenceNo: 'Reference No.:',
  dateOfReport: 'Date of Report:',
  clientPurchaser: 'Client / Purchaser:',
  vendors: 'Vendor(s):',
  propertySchedule: 'Property / Schedule:',
  surveyNo: 'Survey No. (Old → New):',
  preparedBy: 'Prepared By (Advocate):',
  enrollment: 'Enrollment / Bar No.:',
  sections: {
    section1: 'DOCUMENT DESCRIPTION',
    section2: 'TITLE FLOW FOR THE PAST 35 YEARS',
    section3: 'VENDOR AND PURCHASER DETAILS',
    section4: 'OLD SURVEY NUMBER AND NEW SURVEY NUMBER',
    section5: 'EXTENT DETAILS',
  },
  findings: 'Findings',
  redFlags: 'POINTS REQUIRING ATTENTION',
  redFlagsLabel: 'System checks',
  conclusion: 'CONCLUSION',
  conclusionIntro: 'Based on the scrutiny of the available title documents, the system-suggested position on each point is (advocate confirmation required before issue):',
  finalOpinion: 'Final Legal Opinion:',
  overallOpinion: 'Overall Opinion',
  machineNote: null,
});

// Tamil report: bilingual, Tamil first.
const TAMIL_LABELS = Object.freeze({
  title: 'சட்ட ஆய்வு அறிக்கை / LEGAL SCRUTINY REPORT',
  referenceNo: 'குறிப்பு எண் / Reference No.:',
  dateOfReport: 'அறிக்கை தேதி / Date of Report:',
  clientPurchaser: 'வாடிக்கையாளர் / வாங்குபவர் / Client / Purchaser:',
  vendors: 'விற்பவர்(கள்) / Vendor(s):',
  propertySchedule: 'சொத்து / அட்டவணை / Property / Schedule:',
  surveyNo: 'புல எண் (பழைய → புதிய) / Survey No. (Old → New):',
  preparedBy: 'தயாரித்தவர் (வழக்கறிஞர்) / Prepared By (Advocate):',
  enrollment: 'பதிவு எண் / Enrollment / Bar No.:',
  sections: {
    section1: 'ஆவண விவரம் / DOCUMENT DESCRIPTION',
    section2: 'கடந்த 35 ஆண்டுகளுக்கான உரிமை வரலாறு / TITLE FLOW FOR THE PAST 35 YEARS',
    section3: 'விற்பவர் மற்றும் வாங்குபவர் விவரங்கள் / VENDOR AND PURCHASER DETAILS',
    section4: 'பழைய மற்றும் புதிய புல எண் / OLD SURVEY NUMBER AND NEW SURVEY NUMBER',
    section5: 'நிலப்பரப்பு விவரங்கள் / EXTENT DETAILS',
  },
  findings: 'கண்டறிவுகள் / Findings',
  redFlags: 'கவனிக்க வேண்டியவை / POINTS REQUIRING ATTENTION',
  redFlagsLabel: 'அமைப்பு சோதனைகள் / System checks',
  conclusion: 'முடிவுரை / CONCLUSION',
  conclusionIntro: 'கிடைக்கப்பெற்ற உரிமை ஆவணங்களின் ஆய்வின் அடிப்படையில், ஒவ்வொரு கேள்விக்கும் அமைப்பு பரிந்துரைக்கும் நிலை கீழே (வெளியிடுவதற்கு முன் வழக்கறிஞர் உறுதிப்படுத்த வேண்டும்):',
  finalOpinion: 'இறுதி சட்டக் கருத்து / Final Legal Opinion:',
  overallOpinion: 'ஒட்டுமொத்த கருத்து / Overall Opinion',
  machineNote: 'இது இயந்திர மொழிபெயர்ப்பு. ஆங்கில அறிக்கையே மூல ஆவணம்; முரண்பாடு இருந்தால் ஆங்கில அறிக்கையே செல்லும். / Machine translation — the English report is the original and prevails.',
});

module.exports = { ENGLISH_LABELS, TAMIL_LABELS };
