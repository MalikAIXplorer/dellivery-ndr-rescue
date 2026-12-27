// Pulls house/street line, landmark and pincode out of a free-text message.
// Works on comma/sentence segments, because that is how customers write addresses in all four
// languages. It runs locally so that addresses never reach an LLM.
import { normalise, understand } from './understand.js';

const PIN_LABEL = /(?:pin\s*-?\s*code|pincode|pin|zip|पिन\s*कोड|पिनकोड|पिन|பின்\s*கோடு|பின்கோடு|பின்)\s*(?:is|hai|no\.?|number|:|-|है)?\s*/iu;
const KNOWN_CITIES = { mumbai: 'Mumbai', bombay: 'Mumbai', delhi: 'Delhi', 'new delhi': 'Delhi', bengaluru: 'Bengaluru', bangalore: 'Bengaluru', hyderabad: 'Hyderabad', pune: 'Pune', lucknow: 'Lucknow', patna: 'Patna', chennai: 'Chennai', madras: 'Chennai', coimbatore: 'Coimbatore', jaipur: 'Jaipur', मुंबई: 'Mumbai', दिल्ली: 'Delhi', लखनऊ: 'Lucknow', पटना: 'Patna', जयपुर: 'Jaipur', पुणे: 'Pune', சென்னை: 'Chennai', கோயம்புத்தூர்: 'Coimbatore', கோவை: 'Coimbatore' };
const PIN_CITY = { 400: 'Mumbai', 110: 'Delhi', 560: 'Bengaluru', 500: 'Hyderabad', 411: 'Pune', 226: 'Lucknow', 800: 'Patna', 600: 'Chennai', 641: 'Coimbatore', 302: 'Jaipur' };

const ADDRESS_WORD = /(?:^|[^\p{L}])(flat|house|h\.?\s?no|plot|lane|street|st|road|rd|nagar|colony|sector|apartments?|apts?|building|bldg|tower|gali|galli|makan|block|floor|\d+\w* cross|\d+\w* main|society|villa|vihar|enclave|layout|phase|near|opposite|opp|landmark|behind|ke paas|ke pass|ke samne|address)(?=$|[^\p{L}])|मकान|फ्लैट|फ़्लैट|गली|नगर|कॉलोनी|सेक्टर|के पास|के सामने|के पीछे|रोड|लैंडमार्क|நகர்|தெரு|வீட்டு|வீடு|பிளாட்|ஃப்ளாட்|சாலை|அருகில்|எதிரில்|பக்கத்தில்|கதவு எண்/iu;

// Words that make a segment an address line even without a number.
const STRONG_WORD = /(?:^|[^\p{L}])(flat|house|plot|lane|street|road|rd|nagar|colony|sector|apartments?|building|tower|gali|makan|society|villa|vihar|enclave|layout|village|gaon)(?=$|[^\p{L}])|मकान|फ्लैट|गली|नगर|कॉलोनी|सेक्टर|रोड|गांव|गाँव|நகர்|தெரு|வீட்டு எண்|பிளாட்|சாலை|கதவு எண்/iu;

const TIME_NUMBER = /\d\s*(?:am|pm|baje|din|days?|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|tarikh)|बजे|दिन|तारीख|மணி|தேதி/iu;

const LANDMARK_BEFORE = /(?:^|[\s,])(?:landmark(?:\s+is|\s+hai)?|near(?:\s+by|\s+to)?|opposite(?:\s+to)?|opp\.?|behind|beside|next\s+to|close\s+to|in\s+front\s+of|लैंडमार्क|லேண்ட்மார்க்)\s*[:\-]?\s*(.+)$/iu;
const LANDMARK_AFTER = /^(.+?)\s+(?:ke\s+(?:paas|pas|pass|samne|saamne|peeche|piche|bagal(?:\s+mein)?)|के\s+(?:पास|सामने|पीछे|बगल(?:\s+में)?|नज़दीक|नजदीक)|அருகில்|அருகே|எதிரில்|எதிரே|பக்கத்தில்|பின்னால்|kitta|pakkathula|pakkathil|arugil)(?:\s+(?:hai|है|உள்ளது))?$/iu;

// Sentences around the address that are not part of it.
const PREAMBLE = /^(?:(?:(?:please\s+)?(?:change|update|correct)\s+(?:my\s+|the\s+)?(?:delivery\s+)?address\s+to|sorry|please|pls|actually|haan|yes|no|nahi|ji|ok|okay|the|my|full|correct|new|complete|naya|sahi|mera|meri|it\s+is|it's|its|is|hai|yeh|ye|deliver\s+(?:it\s+)?(?:to|at)|send\s+(?:it\s+)?to|address(?:\s+is)?|पता|सही|मेरा|नया|माफ़|माफ|कीजिए|हाँ|है|முகவரி|என்|சரியான|புதிய|மன்னிக்கவும்)(?:\s*[:\-]\s*|\s+|$))+/iu;
const CHATTER = /\b(?:you|your|people|never|courier|find|kabhi|tum log|aap log|wrong|missing|incorrect|galat|incomplete|thanks|thank you|please|bhaiya|correct hai|nahi mila)\b|गलत|ग़लत|धन्यवाद|தவறு|நன்றி|தப்பு/iu;

function findPincode(text, expecting) {
  const digits = (s) => s.replace(/\D/g, '');
  const labelled = text.match(new RegExp(PIN_LABEL.source + '(\\d[\\d ]{1,8}\\d)(?!\\d)', 'iu'));
  if (labelled) return { raw: labelled[0], value: digits(labelled[1]) };
  const six = text.match(/(?<!\d)[1-9]\d{2}\s?\d{3}(?!\d)/);
  if (six) return { raw: six[0], value: digits(six[0]) };
  // A bare 4, 5, 7 or 8 digit number is a mistyped pincode only where we expect a pincode.
  const near = expecting && text.match(/(?<!\d)\d{4,8}(?!\d)/);
  return near ? { raw: near[0], value: near[0] } : null;
}

export const isValidPincode = (pin) => /^[1-9]\d{5}$/.test(pin ?? '');
export const isStrongLine = (line) => /\d/.test(line) || STRONG_WORD.test(line);
export const cityForPincode = (pin) => PIN_CITY[String(pin).slice(0, 3)] ?? null;
export const looksLikeAddress = (text) => ADDRESS_WORD.test(text) || /(?<!\d)[1-9]\d{2}\s?\d{3}(?!\d)/.test(text) || PIN_LABEL.test(text) && /\d{4,}/.test(text);

/**
 * @param expecting true when the agent just asked for an address, so looser input is accepted
 * @returns {{line1?, landmark?, pincode?, badPincode?, city?}}
 */
export function parseAddress(input, { expecting = false } = {}) {
  let text = String(input).normalize('NFC')
    .replace(/[०-९]/g, (d) => d.charCodeAt(0) - 0x966).replace(/[௦-௯]/g, (d) => d.charCodeAt(0) - 0xbe6)
    .replace(/(?<!\d)(?:\+?91[ -]?)?[6-9]\d{9}(?!\d)/g, ' '); // a phone number is not part of an address
  const out = {};
  const pin = findPincode(text, expecting || ADDRESS_WORD.test(text));
  if (pin) {
    if (isValidPincode(pin.value)) out.pincode = pin.value;
    else out.badPincode = pin.value;
    text = text.replace(pin.raw, ' , ').replace(new RegExp(`${PIN_LABEL.source}(?=\\s*(?:,|$))`, 'giu'), ' ');
  }

  const segments = text
    .split(/[,;\n।!]+|(?<=[\p{L}\p{M}\d]{4})\.(?=\s|$)|\.$|(?<=\b(?:missing|wrong|address|tha|hai))\s*[:.]\s*/iu)
    .map((s) => s.trim().replace(PREAMBLE, '').replace(/^[\s:.\-]+|[\s:.\-]+$/g, '').replace(/\s+(?:hai|है|please|pls)$/iu, '').trim())
    .filter(Boolean);

  const line = [];
  for (let seg of segments) {
    const city = KNOWN_CITIES[normalise(seg).trim()];
    if (city) { out.city = city; continue; }

    const after = seg.match(LANDMARK_AFTER);
    if (after) {
      // "Flat 302 Sector 21 SBI ATM ke paas": everything after the last number is the landmark.
      const split = after[1].match(/^(.*\d\S*)\s+(\D+)$/);
      out.landmark = (split ? split[2] : after[1]).trim();
      if (split) line.push(split[1].trim());
      continue;
    }
    const before = seg.match(LANDMARK_BEFORE);
    if (before) {
      out.landmark = before[1].replace(/^(?:is|the)\s+/i, '').trim();
      seg = seg.slice(0, before.index).trim();
      if (!seg) continue;
    }
    const s = understand(seg);
    const isTiming = (s.day !== null || s.slot) && (!/\d/.test(seg) || TIME_NUMBER.test(seg)) && !STRONG_WORD.test(seg);
    const isReply = (s.yes || s.no || s.thanks || s.hello || s.rto || s.want || s.addressWrong || s.noLandmark) && !/\d/.test(seg);
    if (isTiming || isReply || CHATTER.test(seg) && !/\d/.test(seg)) continue;
    line.push(seg);
  }
  const line1 = line.join(', ').replace(/^(house|flat|plot) (?:number|no\.?) is /i, '$1 ').replace(/\s+/g, ' ').trim();
  if (line1 && (expecting || STRONG_WORD.test(line1) || /\d/.test(line1))) out.line1 = line1;
  return out;
}

/** The message without its address parts, so "2nd Cross" is not read as a date. */
export function withoutAddress(text, address) {
  let rest = text;
  for (const part of [address?.landmark, address?.pincode, ...(address?.line1?.split(', ') ?? [])]) {
    if (part) rest = rest.replace(part, ' ');
  }
  return rest;
}

/** "House 9" sent as a correction replaces only the house part of "House 7, Hill Road". */
export function mergeLine(previous, next) {
  const parts = previous?.split(', ') ?? [];
  const onlyHouse = /^(?:house|flat|plot|h\.?\s?no|door)\b[^,]{0,18}$/i.test(next) && !/road|street|nagar|colony/i.test(next);
  return onlyHouse && parts.length > 1 ? [next, ...parts.slice(1)].join(', ') : next;
}
