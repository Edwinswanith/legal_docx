// THE SCHEMA REGISTRY.
//
// This is the one file a reviewer edits to teach the pipeline a new document
// type: add an entry here (or extend an existing one's `extraFields`) and
// every later stage — classification, extraction, validation — picks it up
// automatically. Nothing in src/gemini or src/pipeline names a document type
// directly; they only ever read this list.
//
// Each entry's `extraFields`/`extraRequired` are ADDED to the shared core
// schema (src/registry/core-fields.js) at build time — see build-schema.js.

const { str, nullableStr, arr, obj, money } = require('./schema-builders');

const DOC_TYPES = [
  {
    id: 'SALE_DEED',
    label: 'Sale Deed',
    description:
      'Conveys absolute ownership of immovable property from a vendor to a purchaser for consideration. Look for "SALE DEED" in the title and a stated sale consideration.',
  },
  {
    id: 'GIFT_DEED',
    label: 'Gift Deed',
    description:
      'Transfers property from a donor to a donee without monetary consideration, typically "out of natural love and affection" or similar. Look for "GIFT DEED" / "DONOR" / "DONEE".',
    extraFields: {
      transferMotivation: nullableStr('The stated reason for the gift, e.g. "natural love and affection".'),
    },
  },
  {
    id: 'SETTLEMENT_DEED',
    label: 'Settlement Deed',
    description:
      'A settlor transfers property (often a share of it) to one or more settlees, commonly within a family. Look for "SETTLEMENT DEED" / "SETTLOR" / "SETTLEES".',
    extraFields: {
      shareSettled: nullableStr('The share or fraction of the property being settled, e.g. "3/4th undivided share", if the document settles less than the whole.'),
    },
  },
  {
    id: 'GENERAL_POWER_OF_ATTORNEY',
    label: 'General / Special Power of Attorney',
    description:
      'A principal authorizes an agent to act on their behalf regarding a property (sell, manage, sign deeds, etc.). Look for "POWER OF ATTORNEY" / "PRINCIPAL" / "AGENT".',
    extraFields: {
      poaType: {
        type: 'STRING',
        enum: ['GENERAL', 'SPECIAL', 'UNSTATED'],
        description: 'Whether the deed identifies itself as a General or Special Power of Attorney.',
      },
      powersGranted: arr({ type: 'STRING' }, 'Each distinct power granted to the agent, one per entry (e.g. "sell the property", "receive sale consideration", "execute and register sale deeds").'),
    },
  },
  {
    id: 'AGREEMENT_TO_SELL',
    label: 'Agreement to Sell',
    description:
      'A preliminary contract where a seller agrees to sell and a buyer agrees to buy at a future date, ahead of the actual sale deed. Look for "AGREEMENT TO SELL" / "AGREEMENT OF SALE".',
    extraFields: {
      totalSaleConsideration: money('Total sale price agreed.'),
      advanceAmountPaid: money('Advance / earnest money already paid at the time of this agreement.'),
      balanceAmount: money('Balance amount payable before the sale deed is executed.'),
      timelineToExecuteSaleDeed: nullableStr('Any stated deadline or period within which the sale deed must be executed.'),
    },
  },
  {
    id: 'MEMORANDUM_OF_DEPOSIT_OF_TITLE_DEEDS',
    label: 'Memorandum of Deposit of Title Deeds (MODT)',
    description:
      'Records that an owner has deposited original title documents with a bank/lender to create an equitable mortgage securing a loan. Look for "MEMORANDUM OF DEPOSIT OF TITLE DEEDS" and a bank as a party.',
    extraFields: {
      lenderBank: obj({
        name: nullableStr(),
        branch: nullableStr(),
      }),
      borrower: obj({
        name: nullableStr('May differ from the executor if the mortgage secures a third party\'s (e.g. a company\'s) loan.'),
        panOrCin: nullableStr(),
      }),
      creditFacilityAmount: money('The credit facility / loan amount being secured.'),
      depositDate: nullableStr('Date the title deeds were deposited with the bank.'),
      scheduleOfDepositedTitleDeeds: arr(
        obj({
          serialNumber: nullableStr(),
          documentType: nullableStr(),
          documentNumber: nullableStr(),
          documentYear: nullableStr(),
          date: nullableStr(),
          executedBy: nullableStr(),
          inFavourOf: nullableStr(),
          subRegistrarOffice: nullableStr(),
          remarks: nullableStr('E.g. "Original", "Duplicate", "Certified copy", "Photocopy".'),
        }),
        'Every row of the schedule listing the prior title documents deposited — this is frequently the most complete title-chain data available in the whole matter and should be transcribed in full, in the order given.',
      ),
    },
  },
  {
    id: 'REGISTRATION_RECEIPT',
    label: 'Registration Office Receipt',
    description:
      'A Sub-Registrar office receipt/acknowledgement for fees paid on registering a document (commonly in Tamil, headed "பதிவுத்துறை" / "இரசீது"), rather than a deed itself.',
    extraFields: {
      relatedDocumentNumber: nullableStr('The deed document number this receipt corresponds to.'),
      totalFeesPaid: money('Total amount collected per the receipt.'),
      feeBreakdown: arr(
        obj({ particular: nullableStr(), amount: nullableStr() }),
        'Each line item in the fee table (stamp duty, registration fee, computer fee, etc.).',
      ),
    },
  },
  {
    id: 'ENCUMBRANCE_CERTIFICATE',
    label: 'Encumbrance Certificate (EC)',
    // A search result, not a transfer: its entries feed the title chain and
    // the EC cross-check, but the certificate itself is not a chain link.
    inTitleChain: false,
    hasPropertySchedule: false,
    description:
      'Issued by the Sub-Registrar (Tamil Nadu: Form 15 if transactions exist, Form 16 "nil encumbrance"), listing every registered transaction on given survey numbers over a period. Look for "ENCUMBRANCE CERTIFICATE" / "வில்லங்கச் சான்றிதழ்" and a table of entries.',
    extraFields: {
      ecNumber: nullableStr('Certificate or application number.'),
      issueDate: nullableStr('Date the certificate was issued.'),
      periodFrom: nullableStr('Start of the search period, as written.'),
      periodTo: nullableStr('End of the search period, as written.'),
      surveyNumbersSearched: arr({ type: 'STRING' }, 'Every survey number the search covered.'),
      nilEncumbrance: { type: 'BOOLEAN', description: 'True if the certificate states there are no transactions in the period (Form 16).' },
      entries: arr(
        obj({
          serialNumber: nullableStr(),
          documentNumber: nullableStr(),
          documentYear: nullableStr(),
          registrationDate: nullableStr(),
          executionDate: nullableStr(),
          natureOfDocument: nullableStr('E.g. "Sale", "Mortgage", "Release", "Settlement", "Power of Attorney", "Receipt".'),
          executants: nullableStr('Executant name(s) as written.'),
          claimants: nullableStr('Claimant name(s) as written.'),
          considerationOrMarketValue: nullableStr(),
          surveyNumber: nullableStr(),
          extent: nullableStr(),
          volumeAndPage: nullableStr(),
          remarks: nullableStr(),
        }),
        'Every transaction row in the certificate, in order — transcribe all of them.',
      ),
    },
  },
  {
    id: 'PATTA_CHITTA',
    label: 'Patta / Chitta / Adangal',
    inTitleChain: false,
    hasPropertySchedule: false,
    description:
      'Revenue record naming the land holder for survey numbers in a village (Tamil Nadu: patta, chitta, adangal, A-register, TSLR extract). Look for "PATTA" / "பட்டா" / "சிட்டா" / "அடங்கல்" and a patta number.',
    extraFields: {
      pattaNumber: nullableStr(),
      holderNames: arr({ type: 'STRING' }, 'Every holder (owner) name listed on the patta.'),
      issueDate: nullableStr(),
      landRecords: arr(
        obj({
          surveyNumber: nullableStr(),
          subDivision: nullableStr(),
          extent: nullableStr(),
          extentUnit: nullableStr(),
          landClassification: nullableStr('E.g. wet, dry, natham, poramboke.'),
        }),
        'Each survey-number line on the record.',
      ),
    },
  },
  {
    id: 'DEATH_CERTIFICATE',
    label: 'Death Certificate',
    inTitleChain: false,
    hasPropertySchedule: false,
    description: 'Certificate of death issued by a local registrar. Look for "DEATH CERTIFICATE" / "இறப்புச் சான்றிதழ்".',
    extraFields: {
      deceasedName: nullableStr(),
      dateOfDeath: nullableStr(),
      placeOfDeath: nullableStr(),
      registrationNumber: nullableStr(),
      relationName: nullableStr("Father's or husband's name of the deceased, as written."),
    },
  },
  {
    id: 'LEGAL_HEIR_CERTIFICATE',
    label: 'Legal Heir Certificate',
    inTitleChain: false,
    hasPropertySchedule: false,
    description: 'Certificate from the Tahsildar listing the legal heirs of a deceased person. Look for "LEGAL HEIR CERTIFICATE" / "வாரிசு சான்றிதழ்".',
    extraFields: {
      deceasedName: nullableStr(),
      dateOfDeath: nullableStr(),
      certificateNumber: nullableStr(),
      issuingAuthority: nullableStr(),
      heirs: arr(obj({ name: nullableStr(), relationship: nullableStr(), age: nullableStr() }), 'Every legal heir listed.'),
    },
  },
  {
    id: 'RELEASE_DEED',
    label: 'Release Deed',
    description:
      'A co-owner or claimant releases (relinquishes) their right or share in a property, often in favour of other family members, or a lender releases a mortgage. Look for "RELEASE DEED" / "RELEASOR" / "RELEASEE" / "விடுதலைப் பத்திரம்".',
    extraFields: {
      shareReleased: nullableStr('The share or right released.'),
      releasesMortgage: { type: 'BOOLEAN', description: 'True if this releases a mortgage or charge (e.g. a bank releasing a loan security).' },
    },
  },
  {
    id: 'PARTITION_DEED',
    label: 'Partition Deed',
    description: 'Co-owners divide jointly held property into separate shares. Look for "PARTITION DEED" / "பாகப்பிரிவினைப் பத்திரம்" and schedules allotted to each sharer.',
    extraFields: {
      allotments: arr(obj({ sharer: nullableStr(), scheduleLabel: nullableStr(), share: nullableStr() }), 'Which schedule or share each sharer receives.'),
    },
  },
  {
    id: 'WILL',
    label: 'Will / Probate',
    description: 'A testator\'s will, or a probate / letters of administration granted on it. Look for "WILL" / "TESTATOR" / "உயில்" / "PROBATE".',
    extraFields: {
      testator: nullableStr(),
      beneficiaries: arr({ type: 'STRING' }, 'Every beneficiary named.'),
      executorOfWill: nullableStr(),
      isProbated: { type: 'BOOLEAN', description: 'True if this is (or attaches) a probate or letters of administration.' },
      probateDetails: nullableStr('Court, case number and date of probate, if stated.'),
    },
  },
  {
    id: 'BUILDING_APPROVAL',
    label: 'Building Approval / Planning Permission',
    inTitleChain: false,
    hasPropertySchedule: false,
    description: 'Planning permission or building permit from CMDA, DTCP or a local body. Look for "PLANNING PERMISSION" / "BUILDING PERMIT" / "CMDA" / "DTCP" and a permit number.',
    extraFields: {
      authority: nullableStr('E.g. CMDA, DTCP, the municipality or panchayat.'),
      permitNumber: nullableStr(),
      permitDate: nullableStr(),
      approvedUse: nullableStr('E.g. residential, commercial.'),
      approvedFloors: nullableStr(),
      validUntil: nullableStr(),
    },
  },
];

const TYPE_IDS = DOC_TYPES.map((t) => t.id);

/** Whether documents of this type are links in the title chain (transfers). */
const isChainType = (id) => getDocType(id)?.inTitleChain !== false;
/** Whether this type is expected to describe a property (certificates are not). */
const expectsPropertySchedule = (id) => getDocType(id)?.hasPropertySchedule !== false;

function getDocType(id) {
  return DOC_TYPES.find((t) => t.id === id);
}

module.exports = { DOC_TYPES, TYPE_IDS, getDocType, isChainType, expectsPropertySchedule };
