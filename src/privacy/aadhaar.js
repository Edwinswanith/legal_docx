// Aadhaar numbers: checksum validation and masking for display.
//
// Aadhaar rules expect the number to be masked wherever it is shown — only
// the last four digits visible. Full numbers stay in the extraction records
// (identity matching across documents needs them); everything a person sees
// — review page, report, translations — goes through maskAadhaar /
// maskAadhaarInText.

// Verhoeff checksum tables (Aadhaar's 12th digit is a Verhoeff check digit).
const D = [[0,1,2,3,4,5,6,7,8,9],[1,2,3,4,0,6,7,8,9,5],[2,3,4,0,1,7,8,9,5,6],[3,4,0,1,2,8,9,5,6,7],[4,0,1,2,3,9,5,6,7,8],[5,9,8,7,6,0,4,3,2,1],[6,5,9,8,7,1,0,4,3,2],[7,6,5,9,8,2,1,0,4,3],[8,7,6,5,9,3,2,1,0,4],[9,8,7,6,5,4,3,2,1,0]];
const P = [[0,1,2,3,4,5,6,7,8,9],[1,5,7,6,2,8,3,0,9,4],[5,8,0,3,7,9,6,1,4,2],[8,9,1,6,0,4,3,5,2,7],[9,4,5,3,1,2,6,8,7,0],[4,2,8,6,5,7,3,9,0,1],[2,7,9,3,8,0,6,4,1,5],[7,0,4,6,9,1,3,2,5,8]];

const digitsOf = (raw) => String(raw ?? '').replace(/[\s-]/g, '');

/** True if raw is 12 digits, starts 2-9, and passes the Verhoeff check. */
function aadhaarChecksumOk(raw) {
  const digits = digitsOf(raw);
  if (!/^[2-9]\d{11}$/.test(digits)) return false;
  let c = 0;
  [...digits].reverse().forEach((ch, i) => { c = D[c][P[i % 8][Number(ch)]]; });
  return c === 0;
}

/**
 * "7640 6400 4451" -> "XXXX XXXX 4451". Anything that isn't 12 digits is
 * still masked down to its last 4 characters, so a misread number never
 * shows in full either. Empty in, empty out.
 */
function maskAadhaar(raw) {
  if (raw === null || raw === undefined || raw === '') return raw;
  const digits = digitsOf(raw);
  if (/^\d{12}$/.test(digits)) return `XXXX XXXX ${digits.slice(8)}`;
  const s = String(raw).trim();
  return s.length > 4 ? `${'X'.repeat(s.length - 4)}${s.slice(-4)}` : s;
}

// 12 digits, optionally grouped 4-4-4 by spaces or hyphens, not part of a longer number.
const AADHAAR_IN_TEXT = /(?<![\d])([2-9]\d{3})[ -]?(\d{4})[ -]?(\d{4})(?![\d])/g;

// "Aadhaar", "UID" or Tamil "ஆதார்" shortly before a number marks it as one,
// even if a misread digit breaks the checksum.
const AADHAAR_LABEL = /(aadhaar|aadhar|adhaar|uid|ஆதார்)[^\d]{0,25}$/i;

/**
 * Mask Aadhaar numbers inside free text (quotes, notes, translations, whole
 * pages): every checksum-valid 12-digit number, plus any 12-digit number
 * written right after an Aadhaar label.
 */
function maskAadhaarInText(text) {
  const s = String(text ?? '');
  return s.replace(AADHAAR_IN_TEXT, (match, a, b, c, offset) =>
    (aadhaarChecksumOk(a + b + c) || AADHAAR_LABEL.test(s.slice(Math.max(0, offset - 40), offset)) ? `XXXX XXXX ${c}` : match));
}

module.exports = { aadhaarChecksumOk, maskAadhaar, maskAadhaarInText };
