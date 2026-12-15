/**
 * Scrape church websites for worship addresses, detect "Meeting at <Venue>" locations,
 * double-check existing addresses or staged diffs, and stage verified updates.
 */

import crypto from 'node:crypto';
import * as cheerio from 'cheerio';
import {
  compareAddresses,
  extractStateOrProvince,
  hasStreetAddress,
  parseMeetingAddress,
  STATE_NAMES,
  stripMeetingPrefix,
  VALID_STATE_CODES,
} from './address.js';
import { canonicalChurchName } from './places.js';
import { BROWSER_HEADERS } from './scrapers/helpers.js';
import { bestAddress, cleanText, normalizeUrl, urlHost } from './store.js';

const SOCIAL_ONLY_HOSTS = new Set(['facebook.com', 'fb.com', 'instagram.com', 'twitter.com', 'x.com']);

const DENOM_HQ_ADDRESSES = [
  '1700 N Brown Rd, Lawrenceville, GA 30043',
  '607 N Easton Rd, Willow Grove, PA 19090',
  '918 S Pleasantburg Dr, Greenville, SC 29607',
  '7408 Penn Ave, Pittsburgh, PA 15208',
];

const PO_BOX_RE = /\b(?:p\.?\s*o\.?\s*box|post\s+office\s+box)\s+[a-z0-9-]+/i;
const MAILING_CONTEXT_RE = /\b(?:mailing\s+address|mail\s+to|send\s+(?:all\s+)?mail|checks\s+payable|remit\s+to|office\s+address|church\s+office|parsonage|manse|p\.?\s*o\.?\s*box|post\s+office\s+box)\b/i;
const WORSHIP_CONTEXT_RE = /\b(?:meeting\s+at|meets\s+at|we\s+meet|worship(?:p?ing)?(?:\s+at|\s+location|\s+service)?|sunday(?:\s+service|\s+morning|\s+worship)?|service\s+times?|sanctuary|location|directions|where\s+we\s+meet|join\s+us|our\s+address|find\s+us)\b/i;
const LITERAL_MEETING_PREFIX_RE = /((?:Meeting|Meets|Worship(?:p?ing)?|Located)\s+at\s+[^\n.;!?]{2,75}?)(?:\s*[,:\-]\s*|\s*\n\s*|\s+)$/i;

const FULL_STATE_NAME_ALTERNATION = Object.keys(STATE_NAMES)
  .sort((a, b) => b.length - a.length)
  .map((k) => k.replace(/\s+/g, '[ \\t]+'))
  .join('|');

const STATE_CODE_ALTERNATION = [...VALID_STATE_CODES].sort().join('|');

// Street line: standard US/CA number + street OR Quebec "470, 27E rue" OR highway/route
const STREET_START_SOURCE =
  '(?:' +
    '(?<![:\\d/])\\d{1,6}(?:-\\d+)?[A-Za-z]?[ \\t]*,[ \\t]*\\d{1,4}[A-Za-z]{0,3}[ \\t]+(?:rue|av(?:enue)?|boul(?:evard)?|ch(?:emin)?)[^\\n,]{0,40}' +
    '|(?<![:\\d/])\\d{1,6}(?:-\\d+)?[A-Za-z]?[ \\t]+(?:[A-Za-z0-9.\'&#-]+[ \\t]+){0,5}?' +
    '(?:Street|St\\.?|Avenue|Ave\\.?|Road|Rd\\.?|Drive|Dr\\.?|Boulevard|Blvd\\.?|Lane|Ln\\.?|Court|Ct\\.?|Way|Parkway|Pkwy\\.?|Circle|Cir\\.?|Highway|Hwy\\.?|Place|Pl\\.?|Trail|Trl\\.?|Pike|Square|Sq\\.?|Loop|Terrace|Ter\\.?|Bypass|Byp\\.?|Turnpike|Tpke\\.?|Route|Rte\\.?|Rt\\.?|Causeway|Cswy\\.?|Plaza|Alley|Aly\\.?|Ave\\.?|Rue|Boul\\.?|Chemin)' +
    '(?:[ \\t]+(?:N|S|E|W|NE|NW|SE|SW|North|South|East|West))?' +
    '(?:(?:[ \\t]*,[ \\t]*|[ \\t]+)(?:Suite|Ste\\.?|Unit|Apt\\.?|Room|Rm\\.?|Bldg\\.?|Building|Floor|Fl\\.?)[ \\t]*[A-Za-z0-9-]+|[ \\t]+#[A-Za-z0-9-]+)?' +
    '|(?<![:\\d/])\\d{1,6}(?:-\\d+)?[A-Za-z]?[ \\t]+(?:(?:US|U\\.S\\.|State|County|Co\\.?|SR|CR|FM|RM|AL|GA|NC|SC|VA|PA|TX|NY|OH|MI|WI|IA|MN|MO|KS|KY|TN|FL|CA|WA|OR)[ \\t]*(?:Hwy|Highway|Route|Rte\\.?|Rd\\.?|Road)?[- \\t]*\\d{1,4}[A-Za-z]?)' +
  ')';

// Region + Postal ending: require EITHER 2-letter code + postal/ZIP OR comma + 2-letter code OR full state/province name
const REGION_ZIP_SOURCE =
  `(?:` +
    `\\b(?:${STATE_CODE_ALTERNATION})[ \\t]+(?:\\d{5}(?:-\\d{4})?|[A-Z]\\d[A-Z][ \\t]?\\d[A-Z]\\d)\\b` +
    `|,[ \\t]*(?:${STATE_CODE_ALTERNATION})\\b(?:[ \\t]+(?:\\d{5}(?:-\\d{4})?|[A-Z]\\d[A-Z][ \\t]?\\d[A-Z]\\d))?` +
    `|(?:,[ \\t]*|[ \\t]+)(?:${FULL_STATE_NAME_ALTERNATION})\\b(?:[ \\t,]+(?:\\d{5}(?:-\\d{4})?|[A-Z]\\d[A-Z][ \\t]?\\d[A-Z]\\d))?` +
  `)` +
  `(?:[ \\t]*,?[ \\t]*(?:USA|United[ \\t]+States(?:[ \\t]+of[ \\t]+America)?|Canada)\\b)?`;

// City between street and region (1-4 words, optionally separated by comma or single newline)
const CITY_SEGMENT_SOURCE = `[A-Z][A-Za-z.'\\-]+(?:[ \\t]+[A-Za-z.'\\-]+){0,3}`;

const FREE_TEXT_ADDR_RE = new RegExp(
  `(${STREET_START_SOURCE}(?:[ \\t]*,[ \\t]*|[ \\t]*\\n[ \\t]*|[ \\t]+)${CITY_SEGMENT_SOURCE}(?:[ \\t]*,[ \\t]*|[ \\t]+)${REGION_ZIP_SOURCE})`,
  'g'
);

const PO_BOX_ADDR_RE = new RegExp(
  `((?:P\\.?[ \\t]*O\\.?[ \\t]*Box|Post[ \\t]+Office[ \\t]+Box)[ \\t]+[A-Za-z0-9-]+(?:[ \\t]*,[ \\t]*|[ \\t]*\\n[ \\t]*|[ \\t]+)${CITY_SEGMENT_SOURCE}(?:[ \\t]*,[ \\t]*|[ \\t]+)${REGION_ZIP_SOURCE})`,
  'gi'
);

const PREFIX_CONNECTORS = new Set(['of', 'in', 'at', 'the', 'and', 'for', 'on']);
const DISTINCT_VENUE_WORDS = new Set([
  'baptist', 'methodist', 'catholic', 'lutheran', 'episcopal', 'episcopalian',
  'pentecostal', 'nazarene', 'adventist', 'mormon', 'apostolic', 'unitarian',
  'quaker', 'synagogue', 'mosque', 'temple', 'wesleyan', 'brethren', 'mennonite',
  'school', 'elementary', 'middle', 'high', 'academy', 'college', 'university',
  'club', 'lions', 'hotel', 'inn', 'suites', 'center', 'centre', 'hall', 'lodge',
  'ymca', 'ywca', 'chapel', 'foundation', 'institute', 'library', 'museum',
  'armory', 'grange', 'legion', 'vfw', 'elks', 'moose', 'eagles', 'masonic',
  'pavilion', 'civic', 'firehouse', 'clubhouse', 'theater', 'theatre', 'cinema',
  'gym', 'gymnasium', 'auditorium', 'cafeteria', 'room', 'ballroom', 'facility',
]);

function normAlphaWords(s) {
  return String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isChurchNamePrefix(prefix, churchName, streetAddress = '') {
  const cleanedPrefix = cleanText(prefix).replace(/^(?:meeting|meets|worship(?:p?ing)?|located)\s+at\s+/i, '').trim();
  const cleanChurch = cleanText(churchName);
  if (!cleanedPrefix || !cleanChurch) return false;

  const normPrefix = normAlphaWords(cleanedPrefix);
  const normChurch = normAlphaWords(cleanChurch);
  if (!normPrefix || !normChurch) return false;
  if (normPrefix === normChurch) return true;

  const churchWordSet = new Set(normChurch.split(' ').filter(Boolean));
  const prefixWordsRaw = normPrefix.split(' ').filter(Boolean);
  if (prefixWordsRaw.some((w) => DISTINCT_VENUE_WORDS.has(w) && !churchWordSet.has(w))) {
    return false;
  }

  const canonPrefix = canonicalChurchName(cleanedPrefix);
  const canonChurch = canonicalChurchName(cleanChurch);
  if (!canonPrefix || !canonChurch) return false;
  if (canonPrefix === canonChurch) return true;

  const pWords = canonPrefix.split(' ').filter(Boolean);
  const cWords = canonChurch.split(' ').filter(Boolean);
  const pSet = new Set(pWords);
  const cSet = new Set(cWords);
  const streetWords = new Set(normAlphaWords(streetAddress).split(' ').filter(Boolean));

  const allChurchInPrefix = cWords.every((w) => pSet.has(w));
  const extraPrefixOk = pWords.every((w) => cSet.has(w) || PREFIX_CONNECTORS.has(w) || streetWords.has(w));
  if (allChurchInPrefix && extraPrefixOk) return true;

  const allPrefixInChurch = pWords.every((w) => cSet.has(w));
  const extraChurchOk = cWords.every((w) => pSet.has(w) || PREFIX_CONNECTORS.has(w) || streetWords.has(w));
  return allPrefixInChurch && extraChurchOk;
}

function isDenomHqAddress(addr, existingAddress = '') {
  return DENOM_HQ_ADDRESSES.some((hq) => {
    if (existingAddress && compareAddresses(existingAddress, hq).samePhysicalAddress) return false;
    return compareAddresses(hq, addr).samePhysicalAddress;
  });
}

function normalizeCandidateAddress(rawAddr) {
  const cleaned = cleanText(
    String(rawAddr || '')
      .replace(/\./g, '')
      .replace(/\s*\n+\s*/g, ', ')
      .replace(/\s*,\s*(?:,\s*)+/g, ', ')
      .replace(/,\s*(?:USA|United States(?: of America)?)$/i, '')
      .replace(/,\s*Canada$/i, '')
      .replace(/^[,;\s]+|[,;\s]+$/g, '')
  );
  if (!cleaned) return '';
  const strippedLabel = cleanText(
    cleaned.replace(/^.*?\b(?:(?:worship|church|physical|street|our|meeting)\s+)?(?:address|location)\b\s*[:,\-|]*\s*(?=\d{1,6}\b)/i, '')
  );
  if (strippedLabel && strippedLabel !== cleaned && hasStreetAddress(strippedLabel)) {
    return strippedLabel;
  }
  return cleaned;
}

function formatPostalObject(obj) {
  if (!obj || typeof obj !== 'object') return '';
  const street = cleanText(obj.streetAddress || '');
  const city = cleanText(obj.addressLocality || '');
  const region = cleanText(obj.addressRegion || '');
  const postal = cleanText(obj.postalCode || '');
  const regionPostal = [region, postal].filter(Boolean).join(' ');
  return [street, city, regionPostal].filter(Boolean).join(', ');
}

function classifyContext(contextText, rawAddr) {
  if (PO_BOX_RE.test(rawAddr) || PO_BOX_RE.test(stripMeetingPrefix(rawAddr))) return 'mailing';
  const ctx = cleanText(contextText || '');
  const mailMatch = ctx.match(MAILING_CONTEXT_RE);
  const worshipMatch = ctx.match(WORSHIP_CONTEXT_RE);
  if (mailMatch && !worshipMatch) return 'mailing';
  if (mailMatch && worshipMatch) {
    return (mailMatch.index ?? 0) > (worshipMatch.index ?? 0) ? 'mailing' : 'worship';
  }
  if (worshipMatch) return 'worship';
  return 'general';
}

function extractJsonLdCandidates($) {
  const out = [];
  const visit = (node) => {
    if (!node) return;
    if (Array.isArray(node)) {
      for (const item of node) visit(item);
      return;
    }
    if (typeof node !== 'object') return;

    if (node['@type'] === 'PostalAddress' || (node.streetAddress && (node.addressLocality || node.addressRegion || node.postalCode))) {
      const formatted = formatPostalObject(node);
      if (formatted) {
        const isMailing = PO_BOX_RE.test(formatted);
        out.push({
          raw: normalizeCandidateAddress(formatted),
          kind: isMailing ? 'mailing' : 'worship',
          method: 'json-ld',
          confidence: 95,
        });
      }
    }

    if (node.address) {
      if (typeof node.address === 'string') {
        const isMailing = PO_BOX_RE.test(node.address);
        out.push({
          raw: normalizeCandidateAddress(node.address),
          kind: isMailing ? 'mailing' : 'worship',
          method: 'json-ld',
          confidence: 93,
        });
      } else {
        visit(node.address);
      }
    }

    if (node.location) visit(node.location);
    if (node['@graph']) visit(node['@graph']);
    for (const [k, v] of Object.entries(node)) {
      if (['address', 'location', '@graph'].includes(k)) continue;
      if (v && typeof v === 'object') visit(v);
    }
  };

  $('script[type="application/ld+json"]').each((_, el) => {
    const raw = $(el).html();
    if (!raw) return;
    try {
      visit(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  });
  return out;
}

function extractMicrodataCandidates($) {
  const out = [];
  $('[itemtype*="PostalAddress"], [itemprop="address"]').each((_, el) => {
    const $el = $(el);
    const street = cleanText($el.find('[itemprop="streetAddress"]').first().text());
    const city = cleanText($el.find('[itemprop="addressLocality"]').first().text());
    const region = cleanText($el.find('[itemprop="addressRegion"]').first().text());
    const postal = cleanText($el.find('[itemprop="postalCode"]').first().text());
    let addr = '';
    if (street) {
      addr = [street, city, [region, postal].filter(Boolean).join(' ')].filter(Boolean).join(', ');
    } else {
      addr = cleanText($el.text());
    }
    if (!addr) return;
    const isMailing = PO_BOX_RE.test(addr);
    const ctx = cleanText($el.parent().text().slice(0, 180));
    out.push({
      raw: normalizeCandidateAddress(addr),
      kind: isMailing ? 'mailing' : classifyContext(ctx, addr),
      method: 'microdata',
      confidence: 90,
    });
  });
  return out;
}

function decodeMapHrefAddress(rawUrl) {
  if (!rawUrl) return '';
  let parsed;
  try {
    parsed = new URL(rawUrl, 'https://example.org');
  } catch {
    return '';
  }

  for (const param of ['q', 'query', 'daddr', 'destination', 'address']) {
    const v = parsed.searchParams.get(param);
    if (v) {
      const cleaned = cleanText(v.replace(/\+/g, ' '));
      if (hasStreetAddress(cleaned) && extractStateOrProvince(cleaned)) return cleaned;
    }
  }

  const placeMatch = parsed.pathname.match(/\/maps\/place\/([^/]+)/i);
  if (placeMatch) {
    const decoded = cleanText(decodeURIComponent(placeMatch[1]).replace(/\+/g, ' '));
    if (hasStreetAddress(decoded) && extractStateOrProvince(decoded)) return decoded;
  }

  const dirMatch = parsed.pathname.match(/\/maps\/dir\/[^/]*\/([^/]+)/i);
  if (dirMatch) {
    const decoded = cleanText(decodeURIComponent(dirMatch[1]).replace(/\+/g, ' '));
    if (hasStreetAddress(decoded) && extractStateOrProvince(decoded)) return decoded;
  }

  return '';
}

function extractMapLinkCandidates($) {
  const out = [];
  const selectors = [
    'a[href*="google.com/maps"]',
    'a[href*="maps.google.com"]',
    'a[href*="maps.apple.com"]',
    'iframe[src*="google.com/maps"]',
  ];
  $(selectors.join(',')).each((_, el) => {
    const $el = $(el);
    const href = $el.attr('href') || $el.attr('src') || '';
    const extracted = decodeMapHrefAddress(href);
    if (!extracted) return;
    const parentText = cleanText($el.parent().text().slice(0, 180));
    out.push({
      raw: normalizeCandidateAddress(extracted),
      kind: classifyContext(parentText, extracted) === 'mailing' ? 'mailing' : 'worship',
      method: 'maps-link',
      confidence: 85,
    });
  });
  return out;
}

function domTextWithLineBreaks($, rootEl) {
  const $clone = $(rootEl).clone();
  $clone.find('script, style, noscript, svg, template').remove();
  $clone.find('br').replaceWith('\n');
  $clone.find('p, div, li, tr, td, th, h1, h2, h3, h4, h5, h6, address, section, article, footer, header, blockquote, dt, dd').each((_, node) => {
    $(node).prepend('\n').append('\n');
  });
  return $clone
    .text()
    .split('\n')
    .map((line) => cleanText(line))
    .filter(Boolean)
    .join('\n');
}

function extractTextRegionCandidates($, selector, { method, baseConfidence }) {
  const out = [];
  $(selector).each((_, el) => {
    const text = domTextWithLineBreaks($, el);
    if (!text) return;

    const matches = [...text.matchAll(FREE_TEXT_ADDR_RE)];
    for (const m of matches) {
      const matchStr = m[1];
      const idx = m.index ?? 0;
      const before = text.slice(Math.max(0, idx - 220), idx);
      const after = text.slice(idx + matchStr.length, idx + matchStr.length + 100);
      const kind = classifyContext(`${before.slice(-120)} ${after}`, matchStr);

      let literalPrefix = '';
      if (kind !== 'mailing') {
        const prefixMatch = before.match(LITERAL_MEETING_PREFIX_RE);
        if (prefixMatch) {
          literalPrefix = cleanText(prefixMatch[1]);
        } else if (method === 'address-tag' && matches.length === 1 && idx <= 180) {
          const prevLines = text.slice(0, idx).split('\n').map((l) => cleanText(l)).filter(Boolean);
          const leadingLine = (prevLines.at(-1) || '').replace(/^[,:\-\s]+|[,:\-\s]+$/g, '');
          const isGenericLabel = /^(?:(?:worship|church|physical|street|our|meeting)\s+)?(?:address|location|directions)\s*:?$/i.test(leadingLine);
          const hasTime = /\b\d{1,2}:\d{2}\b|\b\d{1,2}\s*(?:am|pm)\b/i.test(leadingLine);
          if (leadingLine && leadingLine.length <= 80 && !isGenericLabel && !hasTime && !MAILING_CONTEXT_RE.test(leadingLine)) {
            literalPrefix = leadingLine;
          }
        }
      }

      const cleanPrefix = literalPrefix ? cleanText(literalPrefix.replace(/\./g, '')) : '';
      const cleanStreet = normalizeCandidateAddress(matchStr);
      if (!cleanStreet) continue;
      const fullRaw = cleanPrefix ? `${cleanPrefix}, ${cleanStreet}` : cleanStreet;
      const conf = baseConfidence + (kind === 'worship' ? 12 : 0) + (cleanPrefix ? 3 : 0);
      out.push({ raw: fullRaw, kind, method, confidence: conf });
    }

    for (const m of text.matchAll(PO_BOX_ADDR_RE)) {
      const normalized = normalizeCandidateAddress(m[1]);
      if (normalized) {
        out.push({ raw: normalized, kind: 'mailing', method, confidence: baseConfidence });
      }
    }
  });
  return out;
}

function deduplicateCandidates(rawCandidates, existingAddress = '', churchName = '') {
  const merged = [];
  for (const cand of rawCandidates) {
    if (!cand.raw) continue;
    let rawAddr = cand.raw;
    if (cand.kind !== 'mailing' && churchName) {
      const parsed = parseMeetingAddress(rawAddr);
      if (parsed.venue && isChurchNamePrefix(parsed.venue, churchName, parsed.streetAddress)) {
        rawAddr = parsed.streetAddress;
      }
    }
    if (cand.kind !== 'mailing' && !hasStreetAddress(rawAddr)) continue;
    if (cand.kind !== 'mailing' && isDenomHqAddress(rawAddr, existingAddress)) continue;

    const existing = merged.find((m) =>
      cand.kind === 'mailing' && m.kind === 'mailing'
        ? cleanText(m.address).toLowerCase() === cleanText(rawAddr).toLowerCase()
        : cand.kind !== 'mailing' && m.kind !== 'mailing' && compareAddresses(m.address, rawAddr).samePhysicalAddress
    );

    if (!existing) {
      merged.push({
        address: rawAddr,
        kind: cand.kind,
        method: cand.method,
        methods: [cand.method],
        confidence: cand.confidence,
        venue: parseMeetingAddress(rawAddr).venue || '',
        pageUrl: cand.pageUrl || '',
      });
      continue;
    }

    if (!existing.methods.includes(cand.method)) {
      existing.methods.push(cand.method);
      existing.confidence = Math.min(100, existing.confidence + 5);
    }
    if (cand.confidence > existing.confidence) {
      existing.confidence = cand.confidence;
      existing.method = cand.method;
      if (cand.pageUrl) existing.pageUrl = cand.pageUrl;
    }
    if (cand.kind === 'worship') existing.kind = 'worship';

    // Preserve literal prefix from whichever version has one, and prefer longer ZIP/postal code
    const hasPostal = (s) => /\b(?:\d{5}|[A-Z]\d[A-Z]\s?\d[A-Z]\d)\b/i.test(s);
    const exParsed = parseMeetingAddress(existing.address);
    const caParsed = parseMeetingAddress(rawAddr);
    const bestStreet = !hasPostal(exParsed.streetAddress) && hasPostal(caParsed.streetAddress)
      ? caParsed.streetAddress
      : exParsed.streetAddress;
    if (!exParsed.meetingPrefix && caParsed.meetingPrefix) {
      existing.address = `${caParsed.meetingPrefix}, ${bestStreet}`;
      existing.venue = caParsed.venue;
    } else if (bestStreet !== exParsed.streetAddress) {
      existing.address = exParsed.meetingPrefix
        ? `${exParsed.meetingPrefix}, ${bestStreet}`
        : bestStreet;
    }
  }
  return merged;
}

function sortCandidates(list, existingAddress = '') {
  const targetState = extractStateOrProvince(existingAddress);
  return [...list].sort((a, b) => {
    const worshipDiff = (b.kind === 'worship' ? 1 : 0) - (a.kind === 'worship' ? 1 : 0);
    if (worshipDiff !== 0) return worshipDiff;
    if (targetState) {
      const stateA = extractStateOrProvince(a.address) === targetState ? 1 : 0;
      const stateB = extractStateOrProvince(b.address) === targetState ? 1 : 0;
      if (stateB !== stateA) return stateB - stateA;
    }
    return b.confidence - a.confidence;
  });
}

/**
 * Extract candidate worship and mailing addresses from raw church website HTML.
 */
export function extractAddressesFromHtml(html, { churchName = '', existingAddress = '', pageUrl = '' } = {}) {
  if (!html || typeof html !== 'string') return { candidates: [], mailingCandidates: [] };
  const $ = cheerio.load(html);

  const raw = [
    ...extractJsonLdCandidates($),
    ...extractMicrodataCandidates($),
    ...extractMapLinkCandidates($),
    ...extractTextRegionCandidates($, 'address', { method: 'address-tag', baseConfidence: 82 }),
    ...extractTextRegionCandidates($, '[class*="address"], [class*="location"], [id*="address"], [id*="location"]', {
      method: 'semantic',
      baseConfidence: 76,
    }),
    ...extractTextRegionCandidates($, 'footer', { method: 'text', baseConfidence: 68 }),
    ...extractTextRegionCandidates($, 'body', { method: 'text', baseConfidence: 62 }),
  ].map((c) => ({ ...c, pageUrl }));

  const deduped = deduplicateCandidates(raw, existingAddress, churchName);
  const worshipOrGeneral = sortCandidates(deduped.filter((c) => c.kind !== 'mailing'), existingAddress);
  const mailingCandidates = deduped
    .filter((c) => c.kind === 'mailing')
    .sort((a, b) => b.confidence - a.confidence);

  return { candidates: worshipOrGeneral, mailingCandidates };
}

const SUBPAGE_SKIP_EXT_RE = /\.(?:pdf|jpg|jpeg|png|gif|svg|webp|mp3|mp4|wav|zip|doc|docx|xls|xlsx|css|js|xml|ics)$/i;
const SUBPAGE_SKIP_PATH_RE = /\/(?:sermon|sermons|audio|media|podcast|calendar|events|give|donate|login|wp-login|wp-admin|cart|checkout|blog|news)\b/i;

const SUBPAGE_SCORES = [
  [/\b(?:plan-?a-?visit|visit|im-?new|new-?here|where-?we-?meet)\b/i, 12],
  [/\b(?:location|locations|directions|worship|sundays?|times?-?and-?location)\b/i, 10],
  [/\b(?:find-?us|connect)\b/i, 7],
  [/\b(?:contact|contact-?us)\b/i, 6],
  [/\b(?:about|about-?us|welcome)\b/i, 4],
];

/** Discover likely visit/location/contact subpages on the same church domain. */
export function discoverLocationSubpages(html, baseUrl, { maxLinks = 3 } = {}) {
  if (!html || !baseUrl) return [];
  let base;
  try {
    base = new URL(baseUrl);
  } catch {
    return [];
  }
  const baseHost = base.hostname.toLowerCase().replace(/^www\./, '');
  const basePath = base.pathname.replace(/\/+$/, '') || '/';
  const $ = cheerio.load(html);

  const scored = new Map();
  $('a[href]').each((_, el) => {
    const rawHref = ($(el).attr('href') || '').trim();
    if (!rawHref || rawHref.startsWith('#') || /^(?:mailto:|tel:|javascript:)/i.test(rawHref)) return;
    let resolved;
    try {
      resolved = new URL(rawHref, base);
    } catch {
      return;
    }
    if (!['http:', 'https:'].includes(resolved.protocol)) return;
    const host = resolved.hostname.toLowerCase().replace(/^www\./, '');
    if (host !== baseHost) return;

    resolved.hash = '';
    const normPath = resolved.pathname.replace(/\/+$/, '') || '/';
    if (normPath === basePath && !resolved.search) return;
    if (SUBPAGE_SKIP_EXT_RE.test(normPath) || SUBPAGE_SKIP_PATH_RE.test(normPath)) return;

    const label = cleanText($(el).text());
    const haystack = `${normPath} ${label}`;
    let score = 0;
    for (const [re, pts] of SUBPAGE_SCORES) {
      if (re.test(haystack)) score += pts;
    }
    if (score <= 0) return;

    const finalHref = resolved.toString();
    const prev = scored.get(finalHref) || 0;
    if (score > prev) scored.set(finalHref, score);
  });

  return [...scored.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)
    .slice(0, maxLinks)
    .map(([u]) => u);
}

async function fetchHtmlPage(url, fetchImpl, timeoutMs) {
  const res = await fetchImpl(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: BROWSER_HEADERS,
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const contentType = String(res.headers?.get?.('content-type') || '');
  if (contentType && !/html|xhtml|text\/plain/i.test(contentType)) {
    throw new Error(`Unsupported content-type: ${contentType}`);
  }
  return { html: await res.text(), finalUrl: res.url || url };
}

/**
 * Fetch a church's website (homepage + location/contact subpages if needed),
 * extract worship addresses, and compare against `church.worship_address`.
 */
export async function scrapeChurchWebsiteAddress(
  church,
  { fetchImpl = fetch, timeoutMs = 12000, maxSubpages = 2 } = {}
) {
  const website = normalizeUrl(church?.website);
  const existingAddress = cleanText(church?.worship_address || '');
  const stateHintAddress = existingAddress || bestAddress(church);

  const baseResult = {
    church_id: church?.id || '',
    denomination: church?.denomination || '',
    church_name: church?.name || '',
    website,
    existingAddress,
    websiteAddress: '',
    foundOnUrl: '',
    method: '',
    confidence: 0,
    candidates: [],
    comparison: null,
  };

  if (!website) return { ...baseResult, outcome: 'skipped_no_site' };
  const host = urlHost(website);
  if (SOCIAL_ONLY_HOSTS.has(host)) return { ...baseResult, outcome: 'skipped_social' };

  try {
    const home = await fetchHtmlPage(website, fetchImpl, timeoutMs);
    const homeParsed = extractAddressesFromHtml(home.html, {
      churchName: church?.name || '',
      existingAddress: stateHintAddress,
      pageUrl: home.finalUrl,
    });

    let allCandidates = [...homeParsed.candidates];
    const topHome = allCandidates[0];
    const homeAlreadyMatches = Boolean(
      existingAddress && allCandidates.some((c) => compareAddresses(existingAddress, c.address).samePhysicalAddress)
    );

    if ((!topHome || !homeAlreadyMatches) && maxSubpages > 0) {
      const subUrls = discoverLocationSubpages(home.html, home.finalUrl, { maxLinks: maxSubpages });
      for (const subUrl of subUrls) {
        try {
          const sub = await fetchHtmlPage(subUrl, fetchImpl, timeoutMs);
          const subParsed = extractAddressesFromHtml(sub.html, {
            churchName: church?.name || '',
            existingAddress: stateHintAddress,
            pageUrl: sub.finalUrl,
          });
          allCandidates.push(...subParsed.candidates);
        } catch {
          // Ignore single subpage failure
        }
      }
    }

    const merged = sortCandidates(
      deduplicateCandidates(
        allCandidates.map((c) => ({
          raw: c.address,
          venue: c.venue,
          kind: c.kind,
          method: c.method,
          confidence: c.confidence,
          pageUrl: c.pageUrl,
        })),
        stateHintAddress,
        church?.name || ''
      ),
      stateHintAddress
    );

    if (!merged.length) {
      return { ...baseResult, outcome: 'not_found' };
    }

    const matchingExisting = existingAddress
      ? merged.find((c) => compareAddresses(existingAddress, c.address).samePhysicalAddress)
      : null;
    const best = matchingExisting || merged[0];
    const comparison = compareAddresses(existingAddress, best.address);

    let outcome = 'match';
    if (comparison.status === 'missing_existing') outcome = 'missing_filled';
    else if (comparison.status === 'venue_enrichment') outcome = 'venue_enrichment';
    else if (comparison.status === 'mismatch') outcome = 'mismatch';

    return {
      ...baseResult,
      outcome,
      websiteAddress: best.address,
      foundOnUrl: best.pageUrl || home.finalUrl,
      method: best.method,
      confidence: best.confidence,
      candidates: merged,
      comparison,
    };
  } catch (err) {
    return { ...baseResult, outcome: 'error', error: err.message };
  }
}

/** Verify website addresses concurrently for a list of churches. */
export async function verifyWebsiteAddresses(
  churches,
  { concurrency = 8, timeoutMs = 12000, maxSubpages = 2, fetchImpl = fetch, onProgress = null } = {}
) {
  const results = new Array(churches.length);
  let cursor = 0;
  let done = 0;

  async function worker() {
    while (cursor < churches.length) {
      const idx = cursor++;
      const res = await scrapeChurchWebsiteAddress(churches[idx], { fetchImpl, timeoutMs, maxSubpages });
      results[idx] = res;
      done++;
      onProgress?.(res, done, churches.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), churches.length || 1) }, worker));
  return results;
}

/** Build a staged update record for a congregation's `worship_address`, clearing stale coords only on physical moves. */
export function buildAddressChange(
  church,
  newAddress,
  {
    source = 'website_scrape',
    note = '',
    today = new Date().toISOString().slice(0, 10),
    now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
  } = {}
) {
  const cleanNew = cleanText(newAddress);
  const oldAddr = cleanText(church?.worship_address || '');
  if (!cleanNew || cleanNew === oldAddr) return null;

  const diffs = [{ field: 'worship_address', old: oldAddr, new: cleanNew }];
  const proposed = { ...church, worship_address: cleanNew, source, last_verified: today };

  const physicallySame = oldAddr ? compareAddresses(oldAddr, cleanNew).samePhysicalAddress : false;
  if (oldAddr && !physicallySame) {
    if (church.latitude != null) {
      diffs.push({ field: 'latitude', old: church.latitude, new: null });
      proposed.latitude = null;
    }
    if (church.longitude != null) {
      diffs.push({ field: 'longitude', old: church.longitude, new: null });
      proposed.longitude = null;
    }
  }

  return {
    change_id: crypto.randomUUID().slice(0, 10),
    denomination: church.denomination,
    church_id: church.id,
    action: 'update',
    church_name: church.name,
    diffs,
    proposed,
    source,
    created_at: now,
    note: note || `Website address update: ${cleanNew}`,
  };
}

/** Convert `verifyWebsiteAddresses` results into staged changes grouped by denomination. */
export function stageWebsiteAddressChanges(
  results,
  churches,
  { includeMismatches = true, includeMissing = true, includeVenue = true } = {}
) {
  const byId = new Map(churches.map((c) => [c.id, c]));
  const grouped = {};
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  for (const r of results) {
    if (!r.websiteAddress) continue;
    const allow =
      (r.outcome === 'mismatch' && includeMismatches) ||
      (r.outcome === 'missing_filled' && includeMissing) ||
      (r.outcome === 'venue_enrichment' && includeVenue);
    if (!allow) continue;

    const church = byId.get(r.church_id);
    if (!church) continue;
    const note = `Website address check (${r.outcome}, ${r.method}) from ${r.foundOnUrl || r.website}`;
    const change = buildAddressChange(church, r.websiteAddress, { source: 'website_scrape', note, today, now });
    if (!change) continue;
    (grouped[church.denomination] ||= []).push(change);
  }
  return grouped;
}

/**
 * Double-check staged changes that modify or add a `worship_address` against each church's website.
 * Attaches `website_check` metadata and appends a verification note without mutating `proposed`.
 */
export async function verifyStagedAddressChanges(
  stagedChanges,
  { concurrency = 6, timeoutMs = 12000, fetchImpl = fetch, onProgress = null } = {}
) {
  const targets = [];
  for (let i = 0; i < stagedChanges.length; i++) {
    const ch = stagedChanges[i];
    const addrDiff = (ch.diffs || []).find((d) => d.field === 'worship_address');
    if (addrDiff || (ch.action === 'add' && ch.proposed?.worship_address && ch.proposed?.website)) {
      targets.push({ idx: i, ch, addrDiff });
    }
  }

  const annotated = stagedChanges.map((ch) => ({ ...ch }));
  const counts = {
    checked: 0,
    matches_proposed: 0,
    matches_existing: 0,
    matches_both: 0,
    differs_from_both: 0,
    not_found: 0,
    skipped: 0,
    error: 0,
  };

  let cursor = 0;
  let done = 0;
  const checkedAt = new Date().toISOString().slice(0, 10);

  async function worker() {
    while (cursor < targets.length) {
      const { idx, ch, addrDiff } = targets[cursor++];
      const website = ch.proposed?.website || '';
      const existingAddr = cleanText(addrDiff?.old || '');
      const proposedAddr = cleanText(addrDiff?.new || ch.proposed?.worship_address || '');

      const res = await scrapeChurchWebsiteAddress(
        {
          id: ch.church_id,
          denomination: ch.denomination,
          name: ch.church_name,
          website,
          worship_address: proposedAddr || existingAddr,
        },
        { fetchImpl, timeoutMs }
      );

      let verdict = 'not_found';
      if (res.outcome === 'skipped_no_site' || res.outcome === 'skipped_social') verdict = 'skipped';
      else if (res.outcome === 'error') verdict = 'error';
      else if (res.websiteAddress) {
        const foundAddresses = res.candidates?.length ? res.candidates.map((c) => c.address) : [res.websiteAddress];
        const matchProposed = Boolean(
          proposedAddr && foundAddresses.some((addr) => compareAddresses(proposedAddr, addr).samePhysicalAddress)
        );
        const matchExisting = Boolean(
          existingAddr && foundAddresses.some((addr) => compareAddresses(existingAddr, addr).samePhysicalAddress)
        );
        if (matchProposed && matchExisting) verdict = 'matches_both';
        else if (matchProposed) verdict = 'matches_proposed';
        else if (matchExisting) verdict = 'matches_existing';
        else verdict = 'differs_from_both';
      }

      counts.checked++;
      counts[verdict] = (counts[verdict] || 0) + 1;

      const websiteCheck = {
        checked_at: checkedAt,
        website: res.website,
        website_address: res.websiteAddress || '',
        method: res.method || '',
        found_on_url: res.foundOnUrl || '',
        verdict,
        ...(res.error ? { error: res.error } : {}),
      };
      const suffix = res.websiteAddress
        ? `[Website check: ${verdict} -> ${res.websiteAddress}]`
        : `[Website check: ${verdict}${res.error ? ` (${res.error})` : ''}]`;

      annotated[idx] = {
        ...annotated[idx],
        website_check: websiteCheck,
        note: annotated[idx].note ? `${annotated[idx].note} | ${suffix}` : suffix,
      };
      done++;
      onProgress?.(annotated[idx], done, targets.length);
    }
  }

  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), targets.length || 1) }, worker));
  return { changes: annotated, counts };
}

/**
 * Update a staged change's `worship_address` (e.g., after live website verification or
 * adding a "Meeting at <Venue>" prefix), updating diffs and preserving/clearing coords properly.
 */
export function updateStagedChangeAddress(change, newAddress, existingChurch = null) {
  const cleanNew = cleanText(newAddress);
  if (!cleanNew || !change?.proposed) return change;

  const baseChurch = existingChurch || change.proposed;
  const addrDiffOld = (change.diffs || []).find((d) => d.field === 'worship_address')?.old;
  const oldAddr = cleanText(addrDiffOld != null ? addrDiffOld : (existingChurch?.worship_address || ''));

  const otherDiffs = (change.diffs || []).filter(
    (d) => d.field !== 'worship_address' && d.field !== 'latitude' && d.field !== 'longitude'
  );
  const nextProposed = { ...change.proposed, worship_address: cleanNew };
  const nextDiffs = [...otherDiffs];

  if (change.action === 'add') {
    nextDiffs.push({ field: 'worship_address', old: null, new: cleanNew });
    if (change.proposed.latitude != null) {
      nextDiffs.push({ field: 'latitude', old: null, new: change.proposed.latitude });
    }
    if (change.proposed.longitude != null) {
      nextDiffs.push({ field: 'longitude', old: null, new: change.proposed.longitude });
    }
  } else {
    if (cleanNew !== oldAddr) {
      nextDiffs.push({ field: 'worship_address', old: oldAddr, new: cleanNew });
    }
    const physicallySame = oldAddr ? compareAddresses(oldAddr, cleanNew).samePhysicalAddress : false;
    if (oldAddr && !physicallySame) {
      if (baseChurch.latitude != null) {
        nextDiffs.push({ field: 'latitude', old: baseChurch.latitude, new: null });
        nextProposed.latitude = null;
      }
      if (baseChurch.longitude != null) {
        nextDiffs.push({ field: 'longitude', old: baseChurch.longitude, new: null });
        nextProposed.longitude = null;
      }
    } else if (existingChurch) {
      nextProposed.latitude = existingChurch.latitude ?? nextProposed.latitude;
      nextProposed.longitude = existingChurch.longitude ?? nextProposed.longitude;
    }
  }

  return {
    ...change,
    diffs: nextDiffs,
    proposed: nextProposed,
  };
}

