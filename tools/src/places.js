/**
 * Find Google Maps listings and sync congregation data via Google Places API (New).
 */

import crypto from 'node:crypto';
import { extractStateOrProvince, preserveMeetingPrefix, stripMeetingPrefix } from './address.js';
import { sanitizeMapAddress } from './export.js';
import { pickChurchWebsite } from './scrapers/helpers.js';
import { bestAddress, cleanText, extractCityStateHint, isNoMapsListing, loadChurches, loadStaged, NO_MAPS_LISTING, saveStaged } from './store.js';
import { applyStagedChanges } from './sync.js';

export { extractStateOrProvince, isNoMapsListing, NO_MAPS_LISTING };
export const isStudyGroupName = (name) => /\bstudy\b/i.test(String(name || ''));

const PLACES_SEARCH_URL = 'https://places.googleapis.com/v1/places:searchText';
const PLACES_DETAILS_BASE = 'https://places.googleapis.com/v1/places';
export const PLACES_FIELDS = ['website', 'address', 'phone', 'coords'];

const BASE_PRO_FIELDS = ['id', 'displayName', 'formattedAddress', 'location', 'googleMapsUri'];

const GENERIC_WORDS = new Set([
  'the', 'and', 'of', 'in', 'at', 'on', 'for', 'a', 'an', 'church',
  'presbyterian', 'reformed', 'congregation', 'fellowship', 'mission', 'chapel',
  'opc', 'pca', 'arp', 'arpc', 'urc', 'urcna', 'canrc', 'rcus', 'rpc', 'rpcna',
  'frc', 'frcna', 'hrc', 'erq', 'kpca', 'kapc', 'orthodox', 'associate',
  'canadian', 'american', 'free', 'heritage', 'united',
]);

const CONFLICT_TRADITIONS = new Set([
  'baptist', 'methodist', 'catholic', 'lutheran', 'episcopal', 'episcopalian',
  'pentecostal', 'nazarene', 'adventist', 'mormon', 'apostolic', 'unitarian',
  'quaker', 'synagogue', 'mosque', 'temple',
]);

const DENOM_MARKERS = [
  ['pca', /\b(?:pca|presbyterian church in america)\b/i],
  ['opc', /\b(?:opc|orthodox presbyterian)\b/i],
  ['arp', /\b(?:arpc?|associate reformed presbyterian)\b/i],
  ['urc', /\b(?:urc(?:na)?|united reformed)\b/i],
  ['rp', /\b(?:rpc(?:na)?|rp|reformed presbyterian)\b/i],
  ['canrc', /\b(?:canrc|amerrc|canadian(?: and american)? reformed|american reformed)\b/i],
  ['rcus', /\b(?:rcus|reformed church in the united states)\b/i],
  ['frc', /\b(?:frc(?:na)?|free reformed)\b/i],
  ['hrc', /\b(?:hrc|heritage reformed)\b/i],
  ['presrc', /\bpresbyterian reformed\b/i],
  ['erq', /\b(?:erq|eglise reformee du quebec)\b/i],
  ['kpca', /\bkpca\b/i],
  ['kapc', /\bkapc\b/i],
];

/** Normalize a church name by stripping denomination acronyms, spelled-out denominations, and generic suffixes. */
export function canonicalChurchName(name) {
  let s = String(name || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const phrases = [
    /\bpresbyterian church in america\b/g,
    /\borthodox presbyterian(?: churches?)?\b/g,
    /\bassociate reformed presbyterian(?: churches?)?\b/g,
    /\bunited reformed(?: churches?)?(?: in north america)?\b/g,
    /\breformed presbyterian(?: churches?)?(?: of north america)?\b/g,
    /\bcanadian(?: and american)? reformed(?: churches?)?\b/g,
    /\bamerican reformed(?: churches?)?\b/g,
    /\bfree reformed(?: churches?)?(?: of north america)?\b/g,
    /\bheritage reformed(?: congregations?| churches?)?\b/g,
    /\bpresbyterian reformed(?: churches?)?\b/g,
    /\breformed church in the united states\b/g,
    /\bkorean(?: american)? presbyterian(?: churches?)?\b/g,
  ];
  for (const re of phrases) s = s.replace(re, ' ');
  s = s.replace(/\b(?:pca|opc|arpc|arp|urcna|urc|rpcna|rpc|rp|rcus|canrc|amerrc|frcna|frc|hrc|erq|kpca|kapc)\b/g, ' ');
  s = s.replace(/\b(?:church|churches|congregation|congregations|presbyterian|reformed)\b/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

function shareDenomMarker(nameA, nameB) {
  const a = String(nameA || '');
  const b = String(nameB || '');
  return DENOM_MARKERS.some(([, re]) => re.test(a) && re.test(b));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const normalizeWords = (s) =>
  String(s || '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean);

/** Build the minimal Google Places FieldMask (keeps Pro SKU unless website/phone requested). */
export function buildPlacesFieldMask(fields = [], { details = false } = {}) {
  const mask = [...BASE_PRO_FIELDS];
  const set = new Set(fields);
  if (set.has('website')) mask.push('websiteUri');
  if (set.has('phone')) mask.push('nationalPhoneNumber');
  return details ? mask.join(',') : mask.map((f) => `places.${f}`).join(',');
}

/** Compute great-circle distance in kilometers between two coordinates. */
export function haversineKm(lat1, lon1, lat2, lon2) {
  const toRad = (deg) => (deg * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 6371 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/** Normalize a phone number to its last 10 digits for reliable matching (returns '' if <10 digits). */
export function normalizePhoneDigits(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits.length >= 10 ? digits.slice(-10) : '';
}

const GENERIC_SITE_HOSTS = new Set([
  'facebook.com', 'fb.com', 'instagram.com', 'twitter.com', 'x.com',
  'presbyterianreformed.org', 'pcaac.org', 'opc.org', 'arpchurch.org', 'canrc.org',
  'urcna.org', 'reformedpresbyterian.org', 'frcna.org', 'heritagereformed.com',
  'rcus.org', 'erq.ca',
]);

/** Normalize a congregation website to its unique hostname (skipping generic/social/directory hosts). */
export function normalizeWebsiteHost(url) {
  const site = pickChurchWebsite(url || '');
  if (!site) return '';
  try {
    const host = new URL(site).hostname.toLowerCase().replace(/^www\./, '');
    return GENERIC_SITE_HOSTS.has(host) ? '' : host;
  } catch {
    return '';
  }
}

/** Verify a Google Places candidate matches by phone/website, same-state canonical name, or proximity + name. */
export function matchPlaceToChurch(church, place, { maxDistanceKm = 2.0, requireIdentifierMatch = false } = {}) {
  const cPhone = normalizePhoneDigits(church?.phone);
  const pPhone = normalizePhoneDigits(place?.nationalPhoneNumber);
  if (cPhone && pPhone && cPhone === pPhone) return true;

  const cHost = normalizeWebsiteHost(church?.website);
  const pHost = normalizeWebsiteHost(place?.websiteUri);
  if (cHost && pHost && cHost === pHost) return true;

  if (requireIdentifierMatch) return false;

  const pLat = place?.location?.latitude;
  const pLon = place?.location?.longitude;
  const hasBothCoords =
    church?.latitude != null &&
    church?.longitude != null &&
    pLat != null &&
    pLon != null &&
    Number.isFinite(Number(pLat)) &&
    Number.isFinite(Number(pLon));
  const distKm = hasBothCoords
    ? haversineKm(Number(church.latitude), Number(church.longitude), Number(pLat), Number(pLon))
    : null;

  const wordsA = normalizeWords(church?.name);
  const wordsB = normalizeWords(place?.displayName?.text);
  if (!wordsA.length || !wordsB.length) return false;

  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  if (wordsB.some((w) => CONFLICT_TRADITIONS.has(w) && !setA.has(w))) return false;

  // Same state/province + exact canonical name (ignoring denomination acronym / spelled-out differences)
  const stateA = extractStateOrProvince(bestAddress(church)) || extractStateOrProvince(church?.name);
  const stateB = extractStateOrProvince(place?.formattedAddress);
  const coreA = canonicalChurchName(church?.name);
  const coreB = canonicalChurchName(place?.displayName?.text);
  if (stateA && stateB && stateA === stateB && coreA && coreA === coreB) {
    const coreWordCount = coreA.split(' ').length;
    if (coreWordCount >= 2 || (distKm != null && distKm <= 40) || shareDenomMarker(church?.name, place?.displayName?.text)) {
      return true;
    }
  }

  if (distKm != null && distKm > maxDistanceKm) return false;

  const addrWords = new Set(normalizeWords(bestAddress(church)));
  const distinctA = wordsA.filter((w) => !GENERIC_WORDS.has(w) && w.length >= 2);
  const nonAddrDistinctA = distinctA.filter((w) => !addrWords.has(w));
  const checkWords = nonAddrDistinctA.length > 0 ? nonAddrDistinctA : distinctA;
  if (checkWords.length > 0) {
    const joinedB = wordsB.join('');
    return checkWords.some((w) => setB.has(w) || (w.length >= 4 && joinedB.includes(w)));
  }

  const fallbackA = wordsA.filter((w) => w.length >= 3);
  return fallbackA.some((w) => setB.has(w));
}

function parsePlacesError(res, data) {
  const apiStatus = data?.error?.status || '';
  if (res.status === 401 || res.status === 403 || res.status === 429 || apiStatus === 'PERMISSION_DENIED' || apiStatus === 'RESOURCE_EXHAUSTED') {
    const code = apiStatus || `HTTP_${res.status}`;
    const msg = data?.error?.message || res.statusText || 'Places API error';
    if ((res.status === 429 || apiStatus === 'RESOURCE_EXHAUSTED') && /per\s+minute/i.test(msg)) {
      return { rateLimited: true, error: `${code}: ${msg}` };
    }
    return { fatalError: `${code}: ${msg}` };
  }
  return res.ok ? null : { error: `HTTP_${res.status}` };
}

function extractPlaceFields(place, fields = []) {
  const set = new Set(fields);
  const lat = place.location?.latitude;
  const lon = place.location?.longitude;
  const hasCoords = set.has('coords') && lat != null && lon != null && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
  return {
    place,
    place_id: cleanText(place.id || ''),
    google_maps_url: cleanText(place.googleMapsUri || ''),
    website: set.has('website') ? pickChurchWebsite(place.websiteUri || '') : '',
    worship_address: set.has('address') ? cleanText(String(place.formattedAddress || '').replace(/,\s*(?:USA|United States)$/i, '')) : '',
    phone: set.has('phone') ? cleanText(place.nationalPhoneNumber || '') : '',
    latitude: hasCoords ? Number(Number(lat).toFixed(6)) : null,
    longitude: hasCoords ? Number(Number(lon).toFixed(6)) : null,
  };
}

/** Format a raw Google Place object into a candidate entry with distanceKm. */
export function formatCandidate(church, place, fields = []) {
  const ext = extractPlaceFields(place, [...new Set([...fields, 'address', 'coords'])]);
  const dist =
    church?.latitude != null && church?.longitude != null && ext.latitude != null && ext.longitude != null
      ? Number(haversineKm(Number(church.latitude), Number(church.longitude), ext.latitude, ext.longitude).toFixed(2))
      : null;
  return {
    place,
    place_id: ext.place_id,
    name: cleanText(place.displayName?.text || ''),
    address: ext.worship_address,
    worship_address: ext.worship_address,
    latitude: ext.latitude,
    longitude: ext.longitude,
    google_maps_url: ext.google_maps_url,
    website: ext.website,
    phone: ext.phone,
    distanceKm: dist,
  };
}

/** Fetch updated fields directly from Google Place Details using a saved `google_place_id`. */
export async function fetchPlaceDetails(placeId, { apiKey, fields = [], fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const res = await fetchImpl(`${PLACES_DETAILS_BASE}/${encodeURIComponent(placeId)}`, {
    method: 'GET',
    headers: {
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': buildPlacesFieldMask(fields, { details: true }),
    },
    signal: AbortSignal.timeout(timeoutMs),
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  const err = parsePlacesError(res, data);
  if (err) return err;
  if (!data || (!data.id && !data.displayName && !data.googleMapsUri)) return { place: null };
  return extractPlaceFields(data, fields);
}

/** Query Google Places API (New) Text Search for a single congregation and filter results safely. */
export async function lookupChurchPlace(
  church,
  { apiKey, fields = [], requireIdentifierMatch = false, fetchImpl = fetch, timeoutMs = 10000 } = {}
) {
  const mappableAddr = stripMeetingPrefix(sanitizeMapAddress(bestAddress(church)));
  const textQuery = mappableAddr
    ? cleanText(`${church.name}, ${mappableAddr}`)
    : cleanText(`${church.name} ${church.phone || church.presbytery || ''}`);
  const body = {
    textQuery,
    maxResultCount: 3,
  };
  if (church.latitude != null && church.longitude != null) {
    body.locationBias = {
      circle: {
        center: { latitude: Number(church.latitude), longitude: Number(church.longitude) },
        radius: 2000.0,
      },
    };
  }

  const res = await fetchImpl(PLACES_SEARCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': buildPlacesFieldMask(fields, { details: false }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  const err = parsePlacesError(res, data);
  if (err) return err;

  const places = Array.isArray(data?.places) ? data.places : [];
  const formatted = places.map((p) => formatCandidate(church, p, fields));
  const matchedCand = formatted.find((cand) => matchPlaceToChurch(church, cand.place, { requireIdentifierMatch })) || null;
  if (!matchedCand) return { place: null, candidates: formatted };
  return matchedCand;
}

function applyCoordsDiff(c, res, allowOverwrite, diffs, proposed, fieldsUpdated) {
  if (res.latitude == null || res.longitude == null) return;
  const missingCoords = c.latitude == null || c.longitude == null;
  const changedCoords = Number(c.latitude) !== res.latitude || Number(c.longitude) !== res.longitude;
  if (!missingCoords && !(allowOverwrite && changedCoords)) return;
  if (Number(c.latitude) !== res.latitude) {
    diffs.push({ field: 'latitude', old: c.latitude ?? null, new: res.latitude });
  }
  if (Number(c.longitude) !== res.longitude) {
    diffs.push({ field: 'longitude', old: c.longitude ?? null, new: res.longitude });
  }
  if (diffs.some((d) => d.field === 'latitude' || d.field === 'longitude')) {
    proposed.latitude = res.latitude;
    proposed.longitude = res.longitude;
    fieldsUpdated.coords++;
  }
}

function isMissingPlaceField(c, field) {
  if (field === 'website') return !c.website;
  if (field === 'address') return !c.worship_address;
  if (field === 'phone') return !c.phone;
  if (field === 'coords') return c.latitude == null || c.longitude == null;
  return false;
}

/** Normalize per-field update policy ('missing' | 'overwrite') from an explicit map or legacy flags. */
export function normalizeFieldPolicies(
  fieldPolicies = null,
  fields = ['website'],
  preferPlaces = false,
  { allowEmpty = false } = {}
) {
  const defaultPolicy = preferPlaces ? 'overwrite' : 'missing';
  const out = {};
  if (fieldPolicies && typeof fieldPolicies === 'object' && !Array.isArray(fieldPolicies)) {
    for (const [rawKey, rawVal] of Object.entries(fieldPolicies)) {
      const key = String(rawKey || '').trim().toLowerCase();
      if (!PLACES_FIELDS.includes(key)) continue;
      out[key] = rawVal === 'overwrite' ? 'overwrite' : 'missing';
    }
  } else {
    for (const rawKey of Array.isArray(fields) ? fields : []) {
      const key = String(rawKey || '').trim().toLowerCase();
      if (PLACES_FIELDS.includes(key)) out[key] = defaultPolicy;
    }
  }
  if (!Object.keys(out).length && !allowEmpty) out.website = defaultPolicy;
  return out;
}

/** Return the subset of selected fields that actually need fetching for this congregation. */
export function neededFieldsForChurch(c, policies) {
  return Object.entries(policies)
    .filter(([field, mode]) => mode === 'overwrite' || isMissingPlaceField(c, field))
    .map(([field]) => field);
}

/**
 * Find Google Maps listings (`mode: 'find'`, storing `google_place_id` + `google_maps_url`)
 * or sync selected fields (`mode: 'sync'`, using Place Details directly when `google_place_id` is saved).
 */
export async function syncPlaces({
  mode = 'sync',
  fields = null,
  fieldPolicies = null,
  preferPlaces = false,
  all = false,
  matchContact = false,
  denoms = [],
  limit = null,
  autoApprove = false,
  dryRun = false,
  apiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY || '',
  delayMs = 350,
  concurrency = 3,
  repoRoot = undefined,
  fetchImpl = fetch,
  onProgress = null,
  onUncertain = null,
  transformStaged = null,
} = {}) {
  const policies = normalizeFieldPolicies(
    fieldPolicies,
    fields ?? (mode === 'find' ? [] : ['website']),
    preferPlaces,
    { allowEmpty: mode === 'find' }
  );
  const selectedFields = Object.keys(policies);

  const emptyResult = (err = null) => ({
    ...(err ? { error: err } : {}),
    mode,
    fields: selectedFields,
    policies,
    candidates: 0,
    matched: 0,
    detailsCalls: 0,
    searchCalls: 0,
    staged: 0,
    applied: 0,
    uncertain: [],
    fieldsUpdated: Object.fromEntries([...PLACES_FIELDS, 'place_id', 'maps'].map((f) => [f, 0])),
    updatedByDenom: {},
  });

  if (!apiKey) {
    return emptyResult('Missing GOOGLE_MAPS_API_KEY (or GOOGLE_GEOCODING_API_KEY) environment variable.');
  }

  const targetDenoms = denoms.length ? new Set(denoms.map((d) => d.toUpperCase())) : null;
  let candidates = [];
  for (const c of loadChurches(null, repoRoot)) {
    if (c.status === 'closed') continue;
    if (targetDenoms && !targetDenoms.has(c.denomination.toUpperCase())) continue;
    const hasAddr = Boolean(sanitizeMapAddress(bestAddress(c)));
    if (mode === 'find') {
      if (!hasAddr && !c.phone && !c.website) continue;
      if (!all && (c.google_maps_url || isStudyGroupName(c.name))) continue;
    } else {
      if (!all && isNoMapsListing(c.google_maps_url)) continue;
      if (!all && !c.google_place_id && isStudyGroupName(c.name)) continue;
      if (!hasAddr && !c.google_place_id) continue;
      if (!neededFieldsForChurch(c, policies).length) continue;
    }
    candidates.push(c);
  }
  if (limit != null && limit > 0) candidates = candidates.slice(0, limit);

  const stagedByDenom = new Map();
  const updatedByDenom = new Map();
  const uncertain = [];
  const fieldsUpdated = Object.fromEntries([...PLACES_FIELDS, 'place_id', 'maps'].map((f) => [f, 0]));
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  let matched = 0;
  let detailsCalls = 0;
  let searchCalls = 0;
  let error = null;
  let cursor = 0;
  let done = 0;
  let aborted = false;
  let totalStaged = 0;
  let applied = 0;

  async function worker() {
    while (!aborted && cursor < candidates.length) {
      const i = cursor++;
      const c = candidates[i];
      if (i >= concurrency && delayMs > 0) await sleep(delayMs);
      if (aborted) break;
      try {
        const hasAddr = Boolean(sanitizeMapAddress(bestAddress(c)));
        const useDetails = mode === 'sync' && Boolean(c.google_place_id);
        const needed = neededFieldsForChurch(c, policies);
        let reqFields = needed;
        if (mode === 'find') {
          const reqSet = new Set(needed);
          if (!hasAddr || matchContact) {
            if (c.phone) reqSet.add('phone');
            if (c.website) reqSet.add('website');
          }
          reqFields = [...reqSet];
        }
        const requireIdentifierMatch = mode === 'find' && !hasAddr;
        const callLookup = () => {
          if (useDetails) {
            detailsCalls++;
            return fetchPlaceDetails(c.google_place_id, { apiKey, fields: reqFields, fetchImpl });
          }
          searchCalls++;
          return lookupChurchPlace(c, { apiKey, fields: reqFields, requireIdentifierMatch, fetchImpl });
        };

        let res = await callLookup();
        for (let attempt = 0; res.rateLimited && attempt < 2 && !aborted; attempt++) {
          if (delayMs > 0) await sleep(15000);
          if (aborted) break;
          res = await callLookup();
        }
        if (res.rateLimited && !res.fatalError) res = { fatalError: res.error };

        if (res.fatalError) {
          if (!error) error = res.fatalError;
          aborted = true;
        } else if (res.place) {
          matched++;
          const diffs = [];
          const proposed = { ...c, last_verified: today };
          const overwriteIds = mode === 'find' && all;
          const applyText = (logicalField, propKey, newVal, allowOverwrite = overwriteIds) => {
            if (!newVal) return;
            const oldVal = cleanText(c[propKey] || '');
            if (!oldVal || (allowOverwrite && cleanText(newVal) !== oldVal)) {
              diffs.push({ field: propKey, old: oldVal, new: newVal });
              proposed[propKey] = newVal;
              fieldsUpdated[logicalField]++;
            }
          };

          // Always store/backfill listing identifiers when matched
          applyText('place_id', 'google_place_id', res.place_id, overwriteIds);
          applyText('maps', 'google_maps_url', res.google_maps_url, overwriteIds || isNoMapsListing(c.google_maps_url));

          if (policies.website) applyText('website', 'website', res.website, policies.website === 'overwrite');
          if (policies.address) {
            applyText('address', 'worship_address', preserveMeetingPrefix(c.worship_address, res.worship_address), policies.address === 'overwrite');
          }
          if (policies.phone) applyText('phone', 'phone', res.phone, policies.phone === 'overwrite');
          if (policies.coords) applyCoordsDiff(c, res, policies.coords === 'overwrite', diffs, proposed, fieldsUpdated);

          if (diffs.length) {
            const change = {
              change_id: crypto.randomUUID().slice(0, 10),
              denomination: c.denomination,
              church_id: c.id,
              action: 'update',
              church_name: c.name,
              diffs,
              proposed,
              source: 'google_places',
              created_at: now,
              note: `Google Places match: ${res.place.displayName?.text || c.name}`,
            };
            if (onUncertain) {
              // Persist auto-matches immediately so quitting mid-review never loses prior finds
              const finalChange = transformStaged ? (await transformStaged([change]))[0] : change;
              if (!dryRun) {
                const existingStaged = loadStaged(c.denomination, repoRoot);
                saveStaged(c.denomination, [...existingStaged, finalChange], repoRoot);
                if (autoApprove) applied += applyStagedChanges(c.denomination, new Set([finalChange.change_id]), repoRoot, 'places');
              }
              totalStaged++;
            } else {
              if (!stagedByDenom.has(c.denomination)) stagedByDenom.set(c.denomination, []);
              stagedByDenom.get(c.denomination).push(change);
            }
            updatedByDenom.set(c.denomination, (updatedByDenom.get(c.denomination) || 0) + 1);
          }
        } else if (mode === 'find' && !res.error) {
          const item = { church: c, candidates: res.candidates || [] };
          if (onUncertain) {
            const reply = await onUncertain({ church: c, candidates: item.candidates, index: i + 1, total: candidates.length });
            if (reply?.quit) aborted = true;
          } else {
            uncertain.push(item);
          }
        }
      } catch {
        // Skip transient single-church lookup failures cleanly
      }
      onProgress?.(++done, candidates.length, c);
    }
  }

  // Interactive inline prompts require sequential execution to avoid mangling stdin/stdout
  const workerCount = onUncertain ? 1 : Math.min(Math.max(1, concurrency), candidates.length || 1);
  await Promise.all(Array.from({ length: workerCount }, worker));

  if (!dryRun && stagedByDenom.size) {
    for (const [denom, list] of [...stagedByDenom.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const finalList = transformStaged ? await transformStaged(list) : list;
      const existingStaged = loadStaged(denom, repoRoot);
      const newIds = new Set(finalList.map((s) => s.change_id));
      saveStaged(denom, [...existingStaged, ...finalList], repoRoot);
      totalStaged += finalList.length;
      if (autoApprove) {
        applied += applyStagedChanges(denom, newIds, repoRoot, 'places');
      }
    }
  } else {
    for (const list of stagedByDenom.values()) totalStaged += list.length;
  }

  return {
    mode,
    fields: selectedFields,
    policies,
    candidates: candidates.length,
    matched,
    detailsCalls,
    searchCalls,
    staged: totalStaged,
    applied,
    uncertain,
    fieldsUpdated,
    updatedByDenom: Object.fromEntries(updatedByDenom),
    ...(error ? { error } : {}),
  };
}

/** Search Google Places (Pro tier, 25km radius) for top candidate matches for interactive review. */
export async function searchPlaceCandidates(
  church,
  { apiKey, query = null, radiusMeters = 25000, maxResultCount = 3, fetchImpl = fetch, timeoutMs = 10000 } = {}
) {
  const mappableAddr = stripMeetingPrefix(sanitizeMapAddress(bestAddress(church)));
  const hint = mappableAddr ? (extractCityStateHint('', mappableAddr) || mappableAddr) : '';
  const textQuery = cleanText(
    query || (hint ? `${church.name}, ${hint}` : `${church.name} ${church.phone || church.presbytery || ''}`)
  );
  const body = { textQuery, maxResultCount };
  if (church.latitude != null && church.longitude != null) {
    body.locationBias = {
      circle: {
        center: { latitude: Number(church.latitude), longitude: Number(church.longitude) },
        radius: radiusMeters,
      },
    };
  }

  const res = await fetchImpl(PLACES_SEARCH_URL, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Goog-Api-Key': apiKey,
      'X-Goog-FieldMask': buildPlacesFieldMask([], { details: false }),
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
  });

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  const err = parsePlacesError(res, data);
  if (err) return { candidates: [], ...err };

  const places = Array.isArray(data?.places) ? data.places : [];
  const candidates = places.map((p) => formatCandidate(church, p, []));
  return { candidates };
}

/** Stage (and optionally apply) a user-accepted Google Places candidate onto a congregation record. */
export function applyPlaceCandidate(
  church,
  candidate,
  { updateLocation = false, details = null, pullDetails = false, preferDetails = false, fieldPolicies = {}, autoApprove = false, repoRoot = undefined } = {}
) {
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const diffs = [];
  const proposed = { ...church, last_verified: today };

  const setText = (field, val, overwrite = false) => {
    if (!val) return;
    const oldVal = cleanText(church[field] || '');
    if (!oldVal || (overwrite && cleanText(val) !== oldVal)) {
      diffs.push({ field, old: oldVal, new: val });
      proposed[field] = val;
    }
  };

  setText('google_place_id', candidate.place_id, false);
  setText('google_maps_url', candidate.google_maps_url, isNoMapsListing(church.google_maps_url));

  if (updateLocation || fieldPolicies.address) {
    const incomingAddr = preserveMeetingPrefix(church.worship_address, candidate.address || candidate.worship_address);
    setText('worship_address', incomingAddr, updateLocation || fieldPolicies.address === 'overwrite');
  }
  if ((updateLocation || fieldPolicies.coords) && candidate.latitude != null && candidate.longitude != null) {
    const overwriteCoords = updateLocation || fieldPolicies.coords === 'overwrite';
    const missingCoords = church.latitude == null || church.longitude == null;
    const changedCoords = Number(church.latitude) !== candidate.latitude || Number(church.longitude) !== candidate.longitude;
    if (missingCoords || (overwriteCoords && changedCoords)) {
      if (Number(church.latitude) !== candidate.latitude) {
        diffs.push({ field: 'latitude', old: church.latitude ?? null, new: candidate.latitude });
      }
      if (Number(church.longitude) !== candidate.longitude) {
        diffs.push({ field: 'longitude', old: church.longitude ?? null, new: candidate.longitude });
      }
      proposed.latitude = candidate.latitude;
      proposed.longitude = candidate.longitude;
    }
  }

  if (pullDetails || fieldPolicies.phone) {
    const phoneVal = (pullDetails ? details?.phone : '') || candidate.phone || details?.phone || '';
    setText('phone', phoneVal, preferDetails || fieldPolicies.phone === 'overwrite');
  }
  if (pullDetails || fieldPolicies.website) {
    const siteVal = (pullDetails ? details?.website : '') || candidate.website || details?.website || '';
    setText('website', siteVal, preferDetails || fieldPolicies.website === 'overwrite');
  }

  if (!diffs.length) return { staged: 0, applied: 0 };

  const change = {
    change_id: crypto.randomUUID().slice(0, 10),
    denomination: church.denomination,
    church_id: church.id,
    action: 'update',
    church_name: church.name,
    diffs,
    proposed,
    source: 'google_places',
    created_at: now,
    note: `Google Places manual review: ${candidate.name || church.name}${updateLocation ? ' (updated location)' : ''}`,
  };
  saveStaged(church.denomination, [...loadStaged(church.denomination, repoRoot), change], repoRoot);

  if (autoApprove) {
    const applied = applyStagedChanges(church.denomination, new Set([change.change_id]), repoRoot, 'places');
    return { staged: 1, applied };
  }
  return { staged: 1, applied: 0 };
}

/** Explicitly mark a congregation as having no Google Maps listing so future Places runs skip it. */
export function markNoMapsListing(church, { autoApprove = false, repoRoot = undefined } = {}) {
  if (isNoMapsListing(church.google_maps_url)) return { staged: 0, applied: 0 };
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const oldVal = cleanText(church.google_maps_url || '');
  const proposed = { ...church, google_maps_url: NO_MAPS_LISTING, last_verified: today };
  const change = {
    change_id: crypto.randomUUID().slice(0, 10),
    denomination: church.denomination,
    church_id: church.id,
    action: 'update',
    church_name: church.name,
    diffs: [{ field: 'google_maps_url', old: oldVal, new: NO_MAPS_LISTING }],
    proposed,
    source: 'google_places',
    created_at: now,
    note: 'Google Places review: marked as No Maps Listing',
  };
  saveStaged(church.denomination, [...loadStaged(church.denomination, repoRoot), change], repoRoot);

  if (autoApprove) {
    const applied = applyStagedChanges(church.denomination, new Set([change.change_id]), repoRoot, 'places');
    return { staged: 1, applied };
  }
  return { staged: 1, applied: 0 };
}
