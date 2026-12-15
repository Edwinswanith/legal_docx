// Red flags a scrutiny advocate is paid to catch, computed from the
// reconciled matter. Deterministic rules, each with a plain explanation —
// they point at something to check, they never decide the opinion.
// Severity: "danger" (likely defect), "warn" (needs checking).

const { isChainType } = require('../registry/doc-types');
const { normalizeName } = require('./identity');
const { extractYear, sortKey } = require('./dates');
const { checkEncumbranceCertificates, docKey, flag } = require('./ec-check');

const CHAIN_YEARS = 35;
const AGENT_ROLE = /POWER AGENT|ATTORNEY|AGENT/i;
const GIVING_ROLE = /VENDOR|SETTLOR|DONOR|RELEASOR|EXECUTANT|PRINCIPAL/i;
// Tamil Nadu stamp duty on a sale is 7% of the higher of the consideration
// and the guideline value; under 5% of the consideration is worth a look.
const LOW_STAMP_DUTY_SHARE = 0.05;

const tokens = (name) => new Set(normalizeName(name).split(' ').filter((t) => t.length > 1));
const sameName = (a, b) => {
  const ta = tokens(a);
  const tb = tokens(b);
  const shared = [...ta].filter((t) => tb.has(t)).length;
  return shared > 0 && shared >= Math.min(ta.size, tb.size, 2);
};
const amount = (v) => {
  const n = Number(String(v ?? '').replace(/[^0-9.]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
};
const dateOf = (text, year) => sortKey(text, year);
const chainDocs = (matter) => matter.documents.filter((d) => isChainType(d.registryType));

// A deed executed through a power agent: the POA must be supplied, dated
// before the deed, and the principal must have been alive on that date.
function checkPowersOfAttorney(matter) {
  const poas = matter.documents.filter((d) => d.registryType === 'GENERAL_POWER_OF_ATTORNEY');
  const deaths = matter.documents.filter((d) => d.registryType === 'DEATH_CERTIFICATE');
  return chainDocs(matter).filter((d) => d.registryType !== 'GENERAL_POWER_OF_ATTORNEY').flatMap((deed) => {
    const viaAgent = deed.parties.filter((p) => AGENT_ROLE.test(p.role || '') || p.representedByPoa?.agentName);
    if (!viaAgent.length) return [];
    const refs = deed.parties.map((p) => p.representedByPoa).filter((r) => r?.poaDocumentNumber);
    const refKeys = refs.map((r) => docKey(r.poaDocumentNumber, r.poaDate)).filter(Boolean);
    const poa = poas.find((p) => refKeys.includes(docKey(p.documentNumber, p.documentYear))) || (refKeys.length ? null : poas[0]);
    const deedDate = dateOf(deed.executionDate, deed.documentYear);
    if (!poa) {
      return [flag('warn', 'POA_NOT_SUPPLIED', `${deed.label}: executed by a power agent, POA not supplied`,
        `${[...new Set(viaAgent.map((p) => p.representedByPoa?.agentName || p.fullName))].join(', ')} acted as agent${refs[0] ? ` under POA ${refs[0].poaDocumentNumber}${refs[0].poaDate ? ` of ${refs[0].poaDate}` : ''}` : ''}. Obtain the POA to confirm it authorised this deed and was not revoked.`, [deed.id])];
    }
    const out = [];
    const poaDate = dateOf(poa.executionDate, poa.documentYear);
    if (poaDate && deedDate && poaDate > deedDate) {
      out.push(flag('danger', 'POA_AFTER_DEED', `${deed.label}: the power of attorney is dated after the deed`,
        `The POA (${poa.label}, ${poa.executionDate}) post-dates the deed (${deed.executionDate}), so the agent had no authority when it was executed.`, [deed.id, poa.id]));
    }
    const principals = poa.parties.filter((p) => /PRINCIPAL/i.test(p.role || ''));
    deaths.forEach((dc) => {
      const died = dateOf(dc.raw?.dateOfDeath, null);
      const who = principals.find((p) => sameName(p.fullName, dc.raw?.deceasedName));
      if (who && died && deedDate && died < deedDate) {
        out.push(flag('danger', 'POA_AFTER_DEATH', `${deed.label}: executed under a POA after the principal died`,
          `${who.fullName} died on ${dc.raw.dateOfDeath} (${dc.label}); a power of attorney ends on the principal's death, but the deed is dated ${deed.executionDate}.`, [deed.id, poa.id, dc.id]));
      }
    });
    return out;
  });
}

// A minor can't convey property without a guardian and, usually, court permission.
function checkMinors(matter) {
  return chainDocs(matter).flatMap((d) => d.parties.filter((p) => {
    const age = Number(String(p.age ?? '').replace(/[^0-9.]/g, ''));
    const text = `${p.fullName} ${p.relationType || ''} ${p.relationName || ''}`;
    return (age > 0 && age < 18) || /\bminor\b|மைனர்/i.test(text);
  }).filter((p) => GIVING_ROLE.test(p.role || '') || /DONEE|SETTLEE|PURCHASER/i.test(p.role || ''))
    .map((p) => flag(GIVING_ROLE.test(p.role || '') ? 'danger' : 'warn', 'MINOR_PARTY', `${d.label}: a party appears to be a minor`,
      `${p.fullName} (${p.role}${p.age ? `, age ${p.age}` : ''}). ${GIVING_ROLE.test(p.role || '') ? 'A minor\'s property can only be transferred by a guardian with court permission — check for the guardian and the court order.' : 'Check the guardian named for the minor.'}`, [d.id])));
}

// Extent should never grow as the property passes down the chain.
function checkExtentGrowth(matter) {
  const yearOf = new Map(matter.documents.map((d) => [d.id, extractYear(d.documentYear) || extractYear(d.executionDate)]));
  return matter.surveyExtent.parcels.flatMap((parcel) => {
    const seen = parcel.mentions.filter((m) => m.normalizedCents > 0 && !m.isPartialShare && yearOf.get(m.sourceDocId))
      .sort((a, b) => yearOf.get(a.sourceDocId) - yearOf.get(b.sourceDocId));
    for (let i = 1; i < seen.length; i += 1) {
      const earlier = Math.min(...seen.slice(0, i).map((m) => m.normalizedCents));
      if (seen[i].normalizedCents > earlier * 1.01) {
        return [flag('danger', 'EXTENT_INCREASES', `Extent grows for survey no. ${parcel.oldSurveyNumber || parcel.newSurveyNumber || '?'}`,
          `${seen[i].sourceLabel} (${yearOf.get(seen[i].sourceDocId)}) conveys ${seen[i].extentValue} ${seen[i].extentUnit}, more than the ${earlier} cents in an earlier document — a vendor cannot pass on more than they hold.`, [seen[i].sourceDocId])];
      }
    }
    return [];
  });
}

function checkStampDuty(matter) {
  return matter.documents.filter((d) => d.registryType === 'SALE_DEED').flatMap((d) => {
    const consideration = amount(d.considerationAmount?.value);
    const duty = amount(d.raw?.stamp?.stampDutyPaid);
    if (!consideration || !duty || duty / consideration >= LOW_STAMP_DUTY_SHARE) return [];
    return [flag('warn', 'LOW_STAMP_DUTY', `${d.label}: stamp duty looks low`,
      `₹${duty.toLocaleString('en-IN')} on a consideration of ₹${consideration.toLocaleString('en-IN')} (${((duty / consideration) * 100).toFixed(1)}%). Sale deeds in Tamil Nadu pay 7% of the higher of consideration and guideline value — check for deficit duty (e.g. a Section 41/42 Stamp Act endorsement).`, [d.id])];
  });
}

function checkChainCoverage(matter, now) {
  const chain = matter.titleChain;
  if (chain.meetsThirtyFiveYearRule || !chain.earliestYear) return [];
  const needed = now.getFullYear() - CHAIN_YEARS;
  return [flag('warn', 'CHAIN_SHORT', `Title traced only from ${chain.earliestYear}`,
    `The ${CHAIN_YEARS}-year history needs documents back to ${needed}; ${chain.earliestYear - needed} year(s) (${needed}–${chain.earliestYear - 1}) are not covered. Ask for the earlier parent documents.`)];
}

// The patta should be in the name of whoever the chain says owns the land now.
function checkPatta(matter) {
  const pattas = matter.documents.filter((d) => d.registryType === 'PATTA_CHITTA');
  const latest = [...matter.titleChain.chain].reverse().find((e) => e.inFavourOf);
  if (!pattas.length || !latest) return [];
  return pattas.filter((p) => !(p.raw?.holderNames || []).some((h) => sameName(h, latest.inFavourOf)))
    .map((p) => flag('warn', 'PATTA_NAME_MISMATCH', `${p.label}: patta not in the current owner's name`,
      `Patta holder(s): ${(p.raw?.holderNames || []).join(', ') || '[not read]'}; the latest transfer in the chain is in favour of ${latest.inFavourOf}. A patta transfer (mutation) may be pending.`, [p.id]));
}

// After an owner dies, every legal heir must join a later conveyance.
function checkLegalHeirs(matter) {
  return matter.documents.filter((d) => d.registryType === 'LEGAL_HEIR_CERTIFICATE').flatMap((cert) => {
    const died = dateOf(cert.raw?.dateOfDeath, null);
    const heirs = (cert.raw?.heirs || []).map((h) => h.name).filter(Boolean);
    const later = chainDocs(matter).filter((d) => !died || (dateOf(d.executionDate, d.documentYear) || 0) > died);
    const executants = later.flatMap((d) => d.parties.filter((p) => GIVING_ROLE.test(p.role || '')).map((p) => p.fullName));
    if (!heirs.length || !executants.length) return [];
    const missing = heirs.filter((h) => !executants.some((e) => sameName(e, h)));
    return missing.length
      ? [flag('danger', 'HEIRS_NOT_JOINED', `Not all legal heirs of ${cert.raw?.deceasedName || 'the deceased'} executed a later deed`,
        `Missing from the executants: ${missing.join(', ')}. Each heir's share passes only with their signature, a release deed, or a court order.`, [cert.id])]
      : [];
  });
}

/** Every red flag for a matter, most serious first. */
function findRedFlags(matter, { now = new Date() } = {}) {
  const all = [
    ...checkEncumbranceCertificates(matter.documents),
    ...checkPowersOfAttorney(matter),
    ...checkMinors(matter),
    ...checkExtentGrowth(matter),
    ...checkStampDuty(matter),
    ...checkChainCoverage(matter, now),
    ...checkPatta(matter),
    ...checkLegalHeirs(matter),
  ];
  const rank = { danger: 0, warn: 1, info: 2 };
  return all.sort((a, b) => rank[a.severity] - rank[b.severity]);
}

module.exports = { findRedFlags, sameName };
