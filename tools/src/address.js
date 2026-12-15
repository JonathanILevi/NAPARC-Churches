/**
 * Shared address parsing, "Meeting at <Venue>, <address>" handling,
 * component normalization, and physical address comparison helpers.
 */

import { cleanText } from './store.js';

export const STATE_NAMES = {
  alabama: 'AL', alaska: 'AK', arizona: 'AZ', arkansas: 'AR', california: 'CA',
  colorado: 'CO', connecticut: 'CT', delaware: 'DE', florida: 'FL', georgia: 'GA',
  hawaii: 'HI', idaho: 'ID', illinois: 'IL', indiana: 'IN', iowa: 'IA',
  kansas: 'KS', kentucky: 'KY', louisiana: 'LA', maine: 'ME', maryland: 'MD',
  massachusetts: 'MA', michigan: 'MI', minnesota: 'MN', mississippi: 'MS', missouri: 'MO',
  montana: 'MT', nebraska: 'NE', nevada: 'NV', 'new hampshire': 'NH', 'new jersey': 'NJ',
  'new mexico': 'NM', 'new york': 'NY', 'north carolina': 'NC', 'north dakota': 'ND', ohio: 'OH',
  oklahoma: 'OK', oregon: 'OR', pennsylvania: 'PA', 'rhode island': 'RI', 'south carolina': 'SC',
  'south dakota': 'SD', tennessee: 'TN', texas: 'TX', utah: 'UT', vermont: 'VT',
  virginia: 'VA', washington: 'WA', 'west virginia': 'WV', wisconsin: 'WI', wyoming: 'WY',
  'district of columbia': 'DC', 'puerto rico': 'PR',
  ontario: 'ON', 'british columbia': 'BC', alberta: 'AB', manitoba: 'MB',
  saskatchewan: 'SK', quebec: 'QC', 'nova scotia': 'NS', 'new brunswick': 'NB',
  'prince edward island': 'PE', newfoundland: 'NL', 'newfoundland and labrador': 'NL',
};

export const VALID_STATE_CODES = new Set(Object.values(STATE_NAMES));

const PO_BOX_START_RE = /^(?:p\.?\s*o\.?\s*box|post\s+office\s+box|box\s+\d+)\b/i;
const PLACEHOLDER_ADDR_RE = /^(?:tbd|n\/a|na|none|unknown|virtual|online|-+)$/i;

const LEADING_MEETING_SEP_RE = /^(meeting\s+at|meets\s+at|worship(?:p?ing)?\s+at|located\s+at)\s+([^,:\-|]+?)\s*(?:,|:|\s+-\s+|\s*\|\s*)\s*(.+)$/i;
const LEADING_MEETING_NO_SEP_RE = /^(meeting\s+at|meets\s+at|worship(?:p?ing)?\s+at|located\s+at)\s+(.+?)\s+(\d{1,6}[A-Za-z]?\s+[A-Za-z].*)$/i;
const VENUE_LOCATED_AT_RE = /^([^,:\-|]+?),\s*located\s+at\s*,\s*(.+)$/i;
const INLINE_MEETS_RE = /,?\s*\b((?:meets|meeting|worship(?:p?ing)?)\s+at\s+([^,]+))/i;
const BARE_MEETING_LABEL_RE = /^(?:meeting|meets|worship(?:p?ing)?|located)\s+at\s+/i;
const PLAIN_LEADING_VENUE_RE = /^([^,:\-|]+?)\s*,\s*(\d{1,6}[A-Za-z]?\s+[A-Za-z].*)$/;

const STREET_LOOKALIKE_RE = /(?:\b(?:st(?:reet)?|ave(?:nue)?|rd|road|dr(?:ive)?|blvd|boulevard|ln|lane|ct|court|way|pkwy|parkway|cir(?:cle)?|hwy|highway|pl(?:ace)?|trl|trail|pike|sq|square|loop|ter(?:race)?|rte?|route|sr|us|al|sc|nc|ga|tx|ca|pa|va|ny|fl|co\s*rd|county\s+road|rue|av|boul)\b|,|\b[A-Za-z]{2}\s+\d{5}\b|\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b)/i;
const EMBEDDED_STREET_END_RE = /\s\d{1,6}\s+[A-Za-z0-9.'#\-\s]+\b(?:st(?:reet)?|ave(?:nue)?|rd|road|dr(?:ive)?|blvd|boulevard|ln|lane|ct|court|way|pkwy|parkway|cir(?:cle)?|hwy|highway|pl(?:ace)?|trl|trail|pike|sq|square|loop|ter(?:race)?|rte?|route|rue|av|boul)\.?$/i;

const DIRECTIONAL_MAP = {
  north: 'n', n: 'n',
  south: 's', s: 's',
  east: 'e', e: 'e',
  west: 'w', w: 'w',
  northeast: 'ne', ne: 'ne',
  northwest: 'nw', nw: 'nw',
  southeast: 'se', se: 'se',
  southwest: 'sw', sw: 'sw',
};
const DIRECTIONAL_VALUES = new Set(Object.values(DIRECTIONAL_MAP));

const SUFFIX_MAP = {
  street: 'st', str: 'st', st: 'st',
  avenue: 'ave', av: 'ave', ave: 'ave',
  road: 'rd', rd: 'rd',
  drive: 'dr', drv: 'dr', dr: 'dr',
  boulevard: 'blvd', blvd: 'blvd',
  lane: 'ln', ln: 'ln',
  court: 'ct', crt: 'ct', ct: 'ct',
  circle: 'cir', cir: 'cir',
  place: 'pl', pl: 'pl',
  parkway: 'pkwy', pkwy: 'pkwy', pky: 'pkwy',
  highway: 'hwy', hwy: 'hwy',
  terrace: 'ter', terr: 'ter', ter: 'ter',
  trail: 'trl', trl: 'trl',
  square: 'sq', sq: 'sq',
  route: 'rt', rte: 'rt', rt: 'rt',
  pike: 'pike',
  loop: 'loop',
  way: 'way',
  bypass: 'byp', byp: 'byp',
  turnpike: 'tpke', tpke: 'tpke',
  expressway: 'expy', expy: 'expy',
  freeway: 'fwy', fwy: 'fwy',
  causeway: 'cswy', cswy: 'cswy',
  alley: 'aly', aly: 'aly',
  crescent: 'cres', cres: 'cres',
  plaza: 'plz', plz: 'plz',
  extension: 'ext', ext: 'ext',
  // Common spelled-out street words & abbreviations
  saint: 'st',
  mount: 'mt', mt: 'mt',
  fort: 'ft', ft: 'ft',
  point: 'pt', pt: 'pt',
  center: 'ctr', centre: 'ctr', ctr: 'ctr',
  heights: 'hts', hts: 'hts',
  crossing: 'xing', xing: 'xing',
  creek: 'crk', crk: 'crk',
  county: 'co', co: 'co',
  park: 'pk', pk: 'pk',
  valley: 'vly', vly: 'vly',
  springs: 'spgs', spgs: 'spgs',
  spring: 'spg', spg: 'spg',
  station: 'sta', sta: 'sta',
  hills: 'hls', hls: 'hls',
  hill: 'hl', hl: 'hl',
  ridge: 'rdg', rdg: 'rdg',
  grove: 'grv', grv: 'grv',
  village: 'vlg', vlg: 'vlg',
  river: 'riv', riv: 'riv',
  lake: 'lk', lk: 'lk',
  lakes: 'lks', lks: 'lks',
  view: 'vw', vw: 'vw',
  memorial: 'mem', mem: 'mem',
  university: 'univ', univ: 'univ',
};
const GENERIC_SUFFIXES = new Set([
  'st', 'ave', 'rd', 'dr', 'blvd', 'ln', 'ct', 'way', 'pl', 'cir',
  'pkwy', 'ter', 'trl', 'sq', 'loop', 'pike', 'hwy', 'rt', 'sr', 'rue',
  'byp', 'tpke', 'expy', 'fwy', 'cswy', 'aly', 'plz', 'ext',
]);

const TENS_WORDS = {
  twenty: 20, thirty: 30, forty: 40, fifty: 50,
  sixty: 60, seventy: 70, eighty: 80, ninety: 90,
};
const ONES_ORDINALS = {
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5,
  sixth: 6, seventh: 7, eighth: 8, ninth: 9,
};
const SINGLE_ORDINALS = {
  ...ONES_ORDINALS,
  tenth: 10, eleventh: 11, twelfth: 12, thirteenth: 13, fourteenth: 14,
  fifteenth: 15, sixteenth: 16, seventeenth: 17, eighteenth: 18, nineteenth: 19,
  twentieth: 20, thirtieth: 30, fortieth: 40, fiftieth: 50,
  sixtieth: 60, seventieth: 70, eightieth: 80, ninetieth: 90,
};
const CARDINAL_WORDS = {
  one: '1', two: '2', three: '3', four: '4', five: '5',
  six: '6', seven: '7', eight: '8', nine: '9', ten: '10',
  eleven: '11', twelve: '12', thirteen: '13', fourteen: '14', fifteen: '15',
  sixteen: '16', seventeen: '17', eighteen: '18', nineteen: '19',
};

const TENS_PAT = Object.keys(TENS_WORDS).join('|');
const ONES_ORD_PAT = Object.keys(ONES_ORDINALS).join('|');
const SINGLE_ORD_PAT = Object.keys(SINGLE_ORDINALS).join('|');
const CARDINAL_PAT = Object.keys(CARDINAL_WORDS).join('|');

function normalizeSpelledAddressWords(text) {
  return String(text || '')
    .replace(/['’]/g, '')
    .replace(new RegExp(`\\b(${TENS_PAT})[-\\s]+(${ONES_ORD_PAT})\\b`, 'gi'), (_, t, o) =>
      String(TENS_WORDS[t.toLowerCase()] + ONES_ORDINALS[o.toLowerCase()])
    )
    .replace(new RegExp(`\\b(${SINGLE_ORD_PAT})\\b`, 'gi'), (m) => String(SINGLE_ORDINALS[m.toLowerCase()]))
    .replace(/\b(\d+)(?:st|nd|rd|th)\b/gi, '$1')
    .replace(new RegExp(`\\b(${CARDINAL_PAT})\\b`, 'gi'), (m) => CARDINAL_WORDS[m.toLowerCase()]);
}

/** Extract normalized 2-letter US state or Canadian province code from an address or label. */
export function extractStateOrProvince(text) {
  const s = String(text || '').trim();
  if (!s) return '';
  const zipMatch = [...s.matchAll(/\b([A-Za-z]{2})\s+(?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d)\b/g)]
    .map((m) => m[1].toUpperCase())
    .filter((c) => VALID_STATE_CODES.has(c));
  if (zipMatch.length) return zipMatch.at(-1);

  const commaMatch = [...s.matchAll(/,\s*([A-Za-z]{2})(?=\s*(?:,|$|\s+(?:USA|United States|Canada)\b))/gi)]
    .map((m) => m[1].toUpperCase())
    .filter((c) => VALID_STATE_CODES.has(c));
  if (commaMatch.length) return commaMatch.at(-1);

  const upperCodes = [...s.matchAll(/\b([A-Z]{2})\b/g)]
    .map((m) => m[1])
    .filter((c) => VALID_STATE_CODES.has(c));
  if (upperCodes.length) return upperCodes.at(-1);

  const lower = s.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  for (const [name, code] of Object.entries(STATE_NAMES).sort((a, b) => b[0].length - a[0].length)) {
    if (new RegExp(`\\b${name}\\b`).test(lower)) return code;
  }
  return '';
}

/**
 * Parse a worship address that may include a leading venue / "Meeting at <Venue>" /
 * "Meets at ..." / "Worshiping at ..." / "Located at ..." prefix or inline venue clause,
 * preserving the literal prefix wording.
 */
export function parseMeetingAddress(raw) {
  const s = cleanText(raw);
  if (!s) return { raw: '', meetingPrefix: '', venue: '', streetAddress: '' };

  // 1. "<Venue>, located at, <street...>"
  const vLoc = s.match(VENUE_LOCATED_AT_RE);
  if (vLoc) {
    const venue = cleanText(vLoc[1]);
    const streetAddress = cleanText(vLoc[2]);
    if (venue && !/^\d+\s/.test(venue)) {
      return { raw: s, meetingPrefix: `${venue}, located at`, venue, streetAddress };
    }
  }

  // 2. Leading "Meeting at <Venue>, <street...>" (with separator)
  const sepMatch = s.match(LEADING_MEETING_SEP_RE);
  if (sepMatch) {
    const label = cleanText(sepMatch[1]);
    const venue = cleanText(sepMatch[2]);
    const rest = cleanText(sepMatch[3]);
    if (/^\d+\s/.test(venue)) {
      const stripped = cleanText(s.replace(BARE_MEETING_LABEL_RE, ''));
      return { raw: s, meetingPrefix: '', venue: '', streetAddress: stripped };
    }
    if (!EMBEDDED_STREET_END_RE.test(venue)) {
      return { raw: s, meetingPrefix: `${label} ${venue}`, venue, streetAddress: rest };
    }
  }

  // 3. Leading "Meeting at <Venue> <number street...>" (no comma between venue and street number)
  const noSepMatch = s.match(LEADING_MEETING_NO_SEP_RE);
  if (noSepMatch) {
    const label = cleanText(noSepMatch[1]);
    const venue = cleanText(noSepMatch[2]);
    const rest = cleanText(noSepMatch[3]);
    if (!/^\d+\s/.test(venue) && STREET_LOOKALIKE_RE.test(rest)) {
      return { raw: s, meetingPrefix: `${label} ${venue}`, venue, streetAddress: rest };
    }
  }

  // 4. Inline ", Meets at <Venue>, ..."
  const inlineMatch = s.match(INLINE_MEETS_RE);
  if (inlineMatch && inlineMatch.index > 0) {
    const clause = cleanText(inlineMatch[1]);
    const venue = cleanText(inlineMatch[2]);
    const stripped = cleanText(
      s.replace(INLINE_MEETS_RE, ', ')
        .replace(/\s*,\s*(?:,\s*)+/g, ', ')
        .replace(/^,\s*|,\s*$/g, '')
    );
    if (venue && !/^\d+\s/.test(venue)) {
      return { raw: s, meetingPrefix: clause, venue, streetAddress: stripped };
    }
    return { raw: s, meetingPrefix: '', venue: '', streetAddress: stripped };
  }

  // 5. Bare leading label without venue (e.g. "Meeting at 1616 Oxmoor Rd, Homewood, AL 35209")
  if (BARE_MEETING_LABEL_RE.test(s)) {
    const stripped = cleanText(s.replace(BARE_MEETING_LABEL_RE, ''));
    return { raw: s, meetingPrefix: '', venue: '', streetAddress: stripped };
  }

  // 6. Plain leading venue before comma + street address (e.g. "Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131")
  const plainVenueMatch = s.match(PLAIN_LEADING_VENUE_RE);
  if (plainVenueMatch) {
    const leading = cleanText(plainVenueMatch[1]);
    const rest = cleanText(plainVenueMatch[2]);
    const startsWithNonOrdinalDigit = /^\d/.test(leading) && !/^\d+(?:st|nd|rd|th)\b/i.test(leading);
    if (
      leading &&
      !startsWithNonOrdinalDigit &&
      !PO_BOX_START_RE.test(leading) &&
      !PLACEHOLDER_ADDR_RE.test(leading) &&
      STREET_LOOKALIKE_RE.test(rest)
    ) {
      return { raw: s, meetingPrefix: leading, venue: leading, streetAddress: rest };
    }
  }

  return { raw: s, meetingPrefix: '', venue: '', streetAddress: s };
}

/** Return the physical street address without any "Meeting at <Venue>" prefix/clause. */
export function stripMeetingPrefix(raw) {
  return parseMeetingAddress(raw).streetAddress;
}

/** Return true if the address contains a physical street number and street name (not PO-Box-only or city-only). */
export function hasStreetAddress(raw) {
  const street = stripMeetingPrefix(raw);
  if (!street || PLACEHOLDER_ADDR_RE.test(street) || PO_BOX_START_RE.test(street)) return false;
  return /\b\d{1,6}(?:[A-Za-z]|st|nd|rd|th)?\s+(?:[A-Za-z]|\d+(?:st|nd|rd|th)\s+[A-Za-z])/i.test(street) || /^\d{1,6},\s*\d/.test(street);
}

/** Parse a street address into normalized structural components for reliable comparison. */
export function parseAddressComponents(raw) {
  const street = stripMeetingPrefix(raw);
  if (!street) {
    return { streetNumber: '', directionals: [], streetTokens: [], city: '', state: '', zip: '', normalized: '' };
  }

  const state = extractStateOrProvince(street);

  let zip = '';
  const usZip = street.match(/\b(\d{5})(?:-\d{4})?\b(?=\s*(?:,\s*(?:USA|United States(?: of America)?)\s*)?$)/i)
    || street.match(/\b[A-Za-z]{2}[,\s]+(\d{5})(?:-\d{4})?\b/);
  if (usZip) {
    zip = usZip[1];
  } else {
    const caZip = street.match(/\b([A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d)\b/);
    if (caZip) zip = caZip[1].replace(/\s+/g, '').toUpperCase();
  }

  let cleaned = street
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/,\s*(?:USA|United States(?: of America)?|Canada)\s*$/i, '')
    .replace(/,?\s*\b(?:suite|ste\.?|unit|apt\.?|apartment|room|rm\.?|bldg\.?|building)\s+[A-Za-z0-9-]+/gi, '')
    .replace(/\s+#[A-Za-z0-9-]+/g, '')
    .replace(/\b(?:county\s+road|co\.?\s*rd\.?)\b/gi, 'cr')
    .replace(/\bstate\s+(?:route|rte\.?|road|rd\.?|hwy|highway)\b/gi, 'sr')
    .replace(/\bu\.?s\.?\s*(?:hwy|highway|route|rte\.?)\b/gi, 'us')
    .trim();

  // Isolate street segment before first comma (or before city/state/zip if no comma)
  let streetPart = cleaned.split(',')[0].trim();
  if (!cleaned.includes(',')) {
    streetPart = cleaned
      .replace(/\s+\b(?:[A-Za-z]{2})\s+(?:\d{5}(?:-\d{4})?|[A-Za-z]\d[A-Za-z]\s?\d[A-Za-z]\d)\s*$/i, '')
      .trim();
  }

  const numMatch = streetPart.match(/^(\d{1,6})(?:-\d+)?[A-Za-z]?\b\s*(.*)$/);
  const streetNumber = numMatch ? numMatch[1] : '';
  let restStreet = numMatch ? numMatch[2] : streetPart;

  // Handle Quebec-style "470, 27E rue" where street number is before the comma
  if (!restStreet && cleaned.includes(',')) {
    const secondPart = cleaned.split(',')[1]?.trim() || '';
    if (secondPart && !VALID_STATE_CODES.has(secondPart.toUpperCase())) {
      restStreet = secondPart;
    }
  }

  const rawTokens = normalizeSpelledAddressWords(restStreet)
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter(Boolean);

  const directionals = [];
  const streetTokens = [];
  for (const tok of rawTokens) {
    if (DIRECTIONAL_MAP[tok]) {
      const dir = DIRECTIONAL_MAP[tok];
      if (!streetTokens.length) {
        directionals.push(dir);
      } else {
        // Trailing directional (e.g. "Wade Green Rd NW")
        directionals.push(dir);
      }
      continue;
    }
    const mapped = SUFFIX_MAP[tok] || tok;
    streetTokens.push(mapped);
  }

  const commaParts = cleaned.split(',').map((p) => p.trim()).filter(Boolean);
  const city = commaParts.length >= 2 ? commaParts[1].toLowerCase().replace(/[^a-z0-9\s]/g, '').trim() : '';

  const normalized = [streetNumber, ...directionals, ...streetTokens, state, zip].filter(Boolean).join(' ');
  return { streetNumber, directionals, streetTokens, city, state, zip, normalized };
}

function coreStreetTokens(tokens) {
  const filtered = tokens.filter((t, idx) => !DIRECTIONAL_VALUES.has(t) && (!GENERIC_SUFFIXES.has(t) || (t === 'st' && idx === 0)));
  return filtered.length ? filtered : tokens;
}

/**
 * Compare two worship addresses (ignoring "Meeting at <Venue>" prefixes for physical matching).
 * Returns { status, samePhysicalAddress, venueAdded, existingParsed, candidateParsed }.
 */
export function compareAddresses(existingAddr, candidateAddr) {
  const existingParsed = parseMeetingAddress(existingAddr);
  const candidateParsed = parseMeetingAddress(candidateAddr);

  if (!hasStreetAddress(candidateAddr)) {
    return { status: 'uncomparable', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
  }
  if (!hasStreetAddress(existingAddr)) {
    return {
      status: 'missing_existing',
      samePhysicalAddress: false,
      venueAdded: Boolean(candidateParsed.venue),
      existingParsed,
      candidateParsed,
    };
  }

  const a = parseAddressComponents(existingAddr);
  const b = parseAddressComponents(candidateAddr);

  if (a.state && b.state && a.state !== b.state) {
    return { status: 'mismatch', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
  }
  if (a.zip && b.zip) {
    const usA = /^\d{5}$/.test(a.zip);
    const usB = /^\d{5}$/.test(b.zip);
    if (usA && usB && a.zip.slice(0, 3) !== b.zip.slice(0, 3)) {
      return { status: 'mismatch', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
    }
    if (!usA && !usB && a.zip.slice(0, 3) !== b.zip.slice(0, 3)) {
      return { status: 'mismatch', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
    }
  }
  if (a.streetNumber && b.streetNumber && a.streetNumber !== b.streetNumber) {
    return { status: 'mismatch', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
  }

  // If both specify a leading/explicit directional and they disagree, treat as mismatch
  if (a.directionals.length && b.directionals.length) {
    const dirMatch = a.directionals.some((d) => b.directionals.includes(d));
    if (!dirMatch) {
      return { status: 'mismatch', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
    }
  }

  const coreA = coreStreetTokens(a.streetTokens);
  const coreB = coreStreetTokens(b.streetTokens);
  const setA = new Set(coreA);
  const setB = new Set(coreB);
  const shared = [...setA].filter((t) => setB.has(t));
  const unionSize = new Set([...setA, ...setB]).size;

  const exactCore = coreA.length > 0 && coreA.join(' ') === coreB.join(' ');
  const goodOverlap = shared.length > 0 && (
    shared.length / Math.min(setA.size || 1, setB.size || 1) >= 0.5 &&
    shared.length / (unionSize || 1) >= 0.4
  );

  const samePhysicalAddress = Boolean(a.streetNumber && b.streetNumber && a.streetNumber === b.streetNumber && (exactCore || goodOverlap));

  if (!samePhysicalAddress) {
    return { status: 'mismatch', samePhysicalAddress: false, venueAdded: false, existingParsed, candidateParsed };
  }

  if (!existingParsed.venue && candidateParsed.venue) {
    return { status: 'venue_enrichment', samePhysicalAddress: true, venueAdded: true, existingParsed, candidateParsed };
  }
  return { status: 'match', samePhysicalAddress: true, venueAdded: false, existingParsed, candidateParsed };
}

/**
 * Preserve an existing "Meeting at <Venue>" prefix when an incoming address has no venue
 * and refers to the same physical street address.
 */
export function preserveMeetingPrefix(existingAddr, newAddr) {
  const cleanNew = cleanText(newAddr);
  if (!cleanNew) return '';
  const newParsed = parseMeetingAddress(cleanNew);
  if (newParsed.venue) return cleanNew;
  const existingParsed = parseMeetingAddress(existingAddr);
  if (existingParsed.meetingPrefix && compareAddresses(existingAddr, cleanNew).samePhysicalAddress) {
    return `${existingParsed.meetingPrefix}, ${newParsed.streetAddress || cleanNew}`;
  }
  return cleanNew;
}
