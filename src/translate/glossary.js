// Fixed English ⇄ Tamil legal terms, passed with every translation request
// so a term is translated the same way in every document. Seeded with
// standard Tamil Nadu registration terms; an admin can edit the list
// (stored in data/glossary.json). An advocate should review the seed list.

const fs = require('fs');
const path = require('path');

const SEED = Object.freeze([
  ['Sale Deed', 'கிரையப் பத்திரம்'],
  ['Gift Deed', 'தானப் பத்திரம்'],
  ['Settlement Deed', 'செட்டில்மென்ட் பத்திரம்'],
  ['General Power of Attorney', 'பொது அதிகாரப் பத்திரம்'],
  ['Special Power of Attorney', 'சிறப்பு அதிகாரப் பத்திரம்'],
  ['Power Agent', 'அதிகார முகவர்'],
  ['Mortgage Deed', 'அடமானப் பத்திரம்'],
  ['Release Deed', 'விடுதலைப் பத்திரம்'],
  ['Partition Deed', 'பாகப்பிரிவினைப் பத்திரம்'],
  ['Will', 'உயில்'],
  ['Executant', 'எழுதிக் கொடுப்பவர்'],
  ['Claimant', 'எழுதி வாங்குபவர்'],
  ['Vendor', 'விற்பவர்'],
  ['Purchaser', 'வாங்குபவர்'],
  ['Schedule Property', 'சொத்து விவரம்'],
  ['Encumbrance', 'வில்லங்கம்'],
  ['Encumbrance Certificate', 'வில்லங்கச் சான்றிதழ்'],
  ['Sub-Registrar', 'சார் பதிவாளர்'],
  ['Survey Number', 'புல எண்'],
  ['Patta', 'பட்டா'],
  ['Village', 'கிராமம்'],
  ['Taluk', 'வட்டம்'],
  ['District', 'மாவட்டம்'],
  ['Stamp Duty', 'முத்திரைத் தீர்வை'],
  ['Sale Consideration', 'கிரையத் தொகை'],
  ['Legal Heir', 'வாரிசு'],
]);

const MAX_TERMS = 300;
const MAX_TERM_LENGTH = 120;

const clean = (v) => String(v ?? '').replace(/\s+/g, ' ').trim();

/** Validate and normalise a list of [english, tamil] pairs; throws with a plain message. */
function validateGlossary(terms) {
  if (!Array.isArray(terms) || terms.length > MAX_TERMS) throw new Error(`The glossary must be a list of at most ${MAX_TERMS} terms.`);
  return terms.map((pair, i) => {
    if (!Array.isArray(pair) || pair.length !== 2) throw new Error(`Line ${i + 1}: write it as "English = Tamil".`);
    const [en, ta] = pair.map(clean);
    if (!en || !ta) throw new Error(`Line ${i + 1}: both the English and the Tamil term are needed.`);
    if (en.length > MAX_TERM_LENGTH || ta.length > MAX_TERM_LENGTH) throw new Error(`Line ${i + 1}: a term is longer than ${MAX_TERM_LENGTH} characters.`);
    return [en, ta];
  });
}

/** "English = Tamil" lines -> pairs (blank lines and # comments ignored). */
function parseGlossaryText(text) {
  return String(text ?? '').split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'))
    .map((l) => (l.includes('=') ? [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)] : [l]));
}

function createGlossaryStore(filePath) {
  let terms = SEED.map((p) => [...p]);
  try {
    if (filePath && fs.existsSync(filePath)) terms = validateGlossary(JSON.parse(fs.readFileSync(filePath, 'utf8')));
  } catch {
    terms = SEED.map((p) => [...p]); // a corrupt file falls back to the seed list
  }
  return {
    list: () => terms.map((p) => [...p]),
    save(next) {
      const valid = validateGlossary(next);
      if (filePath) {
        fs.mkdirSync(path.dirname(filePath), { recursive: true });
        fs.writeFileSync(filePath, JSON.stringify(valid, null, 2));
      }
      terms = valid;
      return this.list();
    },
  };
}

/** The glossary as prompt text for one direction. */
function glossaryPrompt(terms, { from }) {
  if (!terms.length) return '';
  const lines = terms.map(([en, ta]) => (from === 'English' ? `${en} → ${ta}` : `${ta} → ${en}`));
  return `\n\nUse exactly these translations for these legal terms wherever they appear:\n${lines.join('\n')}`;
}

module.exports = { SEED, createGlossaryStore, validateGlossary, parseGlossaryText, glossaryPrompt };
