/**
 * Find Google Maps listings and sync congregation data via Google Places API (New).
 */

import crypto from 'node:crypto';
import { sanitizeMapAddress } from './export.js';
import { pickChurchWebsite } from './scrapers/helpers.js';
import { bestAddress, cleanText, loadChurches, loadStaged, saveStaged } from './store.js';
import { applyStagedChanges } from './sync.js';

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

/** Verify a Google Places candidate is geographically close and matches the congregation name. */
export function matchPlaceToChurch(church, place, { maxDistanceKm = 2.0 } = {}) {
  const pLat = place?.location?.latitude;
  const pLon = place?.location?.longitude;
  if (
    church?.latitude != null &&
    church?.longitude != null &&
    pLat != null &&
    pLon != null &&
    Number.isFinite(Number(pLat)) &&
    Number.isFinite(Number(pLon))
  ) {
    if (haversineKm(Number(church.latitude), Number(church.longitude), Number(pLat), Number(pLon)) > maxDistanceKm) {
      return false;
    }
  }

  const wordsA = normalizeWords(church?.name);
  const wordsB = normalizeWords(place?.displayName?.text);
  if (!wordsA.length || !wordsB.length) return false;

  const setA = new Set(wordsA);
  const setB = new Set(wordsB);
  if (wordsB.some((w) => CONFLICT_TRADITIONS.has(w) && !setA.has(w))) return false;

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
export async function lookupChurchPlace(church, { apiKey, fields = [], fetchImpl = fetch, timeoutMs = 10000 } = {}) {
  const addr = bestAddress(church);
  const body = {
    textQuery: cleanText(`${church.name}, ${addr}`),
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
  const place = places.find((p) => matchPlaceToChurch(church, p)) || null;
  if (!place) return { place: null };
  return extractPlaceFields(place, fields);
}

function isMissingPlaceField(c, field) {
  if (field === 'website') return !c.website;
  if (field === 'address') return !c.worship_address;
  if (field === 'phone') return !c.phone;
  if (field === 'coords') return c.latitude == null || c.longitude == null;
  return false;
}

/** Normalize per-field update policy ('missing' | 'overwrite') from an explicit map or legacy flags. */
export function normalizeFieldPolicies(fieldPolicies = null, fields = ['website'], preferPlaces = false) {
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
  if (!Object.keys(out).length) out.website = defaultPolicy;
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
  fields = ['website'],
  fieldPolicies = null,
  preferPlaces = false,
  all = false,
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
} = {}) {
  const policies = mode === 'find' ? {} : normalizeFieldPolicies(fieldPolicies, fields, preferPlaces);
  const selectedFields = mode === 'find' ? [] : Object.keys(policies);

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
    if (!sanitizeMapAddress(bestAddress(c))) continue;
    if (mode === 'find') {
      if (!all && c.google_place_id && c.google_maps_url) continue;
    } else if (!neededFieldsForChurch(c, policies).length) {
      continue;
    }
    candidates.push(c);
  }
  if (limit != null && limit > 0) candidates = candidates.slice(0, limit);

  const stagedByDenom = new Map();
  const updatedByDenom = new Map();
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

  async function worker() {
    while (!aborted && cursor < candidates.length) {
      const i = cursor++;
      const c = candidates[i];
      if (i >= concurrency && delayMs > 0) await sleep(delayMs);
      if (aborted) break;
      try {
        const useDetails = mode === 'sync' && Boolean(c.google_place_id);
        const reqFields = mode === 'find' ? [] : neededFieldsForChurch(c, policies);
        const callLookup = () => {
          if (useDetails) {
            detailsCalls++;
            return fetchPlaceDetails(c.google_place_id, { apiKey, fields: reqFields, fetchImpl });
          }
          searchCalls++;
          return lookupChurchPlace(c, { apiKey, fields: reqFields, fetchImpl });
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
          applyText('maps', 'google_maps_url', res.google_maps_url, overwriteIds);

          if (mode === 'sync') {
            if (policies.website) applyText('website', 'website', res.website, policies.website === 'overwrite');
            if (policies.address) applyText('address', 'worship_address', res.worship_address, policies.address === 'overwrite');
            if (policies.phone) applyText('phone', 'phone', res.phone, policies.phone === 'overwrite');

            if (policies.coords && res.latitude != null && res.longitude != null) {
              const missingCoords = c.latitude == null || c.longitude == null;
              const changedCoords = Number(c.latitude) !== res.latitude || Number(c.longitude) !== res.longitude;
              if (missingCoords || (policies.coords === 'overwrite' && changedCoords)) {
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
            }
          }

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
            if (!stagedByDenom.has(c.denomination)) stagedByDenom.set(c.denomination, []);
            stagedByDenom.get(c.denomination).push(change);
            updatedByDenom.set(c.denomination, (updatedByDenom.get(c.denomination) || 0) + 1);
          }
        }
      } catch {
        // Skip transient single-church lookup failures cleanly
      }
      onProgress?.(++done, candidates.length, c);
    }
  }

  const workerCount = Math.min(Math.max(1, concurrency), candidates.length || 1);
  await Promise.all(Array.from({ length: workerCount }, worker));

  let totalStaged = 0;
  let applied = 0;
  if (!dryRun && stagedByDenom.size) {
    for (const [denom, list] of [...stagedByDenom.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      const existingStaged = loadStaged(denom, repoRoot);
      const newIds = new Set(list.map((s) => s.change_id));
      saveStaged(denom, [...existingStaged, ...list], repoRoot);
      totalStaged += list.length;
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
    fieldsUpdated,
    updatedByDenom: Object.fromEntries(updatedByDenom),
    ...(error ? { error } : {}),
  };
}
