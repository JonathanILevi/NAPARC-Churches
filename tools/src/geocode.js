/**
 * Batch geocoding via US Census Geocoder (free, US addresses) and
 * OpenStreetMap Nominatim (fallback for Canadian/international/unmatched addresses).
 */

import { extractStateOrProvince, stripMeetingPrefix } from './address.js';
import { sanitizeMapAddress } from './export.js';
import { haversineKm } from './places.js';
import { appendEvents, bestAddress, cleanText, loadChurches, readEvents, saveChurches } from './store.js';

const US_STATES = new Set([
  'AL', 'AK', 'AZ', 'AR', 'CA', 'CO', 'CT', 'DE', 'FL', 'GA',
  'HI', 'ID', 'IL', 'IN', 'IA', 'KS', 'KY', 'LA', 'ME', 'MD',
  'MA', 'MI', 'MN', 'MS', 'MO', 'MT', 'NE', 'NV', 'NH', 'NJ',
  'NM', 'NY', 'NC', 'ND', 'OH', 'OK', 'OR', 'PA', 'RI', 'SC',
  'SD', 'TN', 'TX', 'UT', 'VT', 'VA', 'WA', 'WV', 'WI', 'WY',
  'DC', 'PR', 'GU', 'VI', 'AS', 'MP',
]);

const CENSUS_URL = 'https://geocoding.geo.census.gov/geocoder/locations/addressbatch';
const NOMINATIM_URL = 'https://nominatim.openstreetmap.org/search';
const PHOTON_URL = 'https://photon.komoot.io/api/';
const GOOGLE_GEOCODE_URL = 'https://maps.googleapis.com/maps/api/geocode/json';
const NORTH_AMERICA_CODES = new Set(['US', 'CA', 'MX', 'PR', 'GU']);

const CA_POSTAL_RE = /\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b/i;

export function simplifyForGeocode(addr) {
  let s = cleanText(String(addr || '').replace(/[\u200B-\u200D\uFEFF]/g, ''));
  if (!s) return '';
  // If multiple worship times/locations are listed, geocode the primary location
  s = s.replace(/\s+-\s+(?:afternoons?|evenings?|pm)\b.*$/i, '');
  // Strip parenthetical venue/room/direction notes
  s = s.replace(/\s*\([^)]*\)/g, '');
  // Strip trailing non-ASCII tokens and country names
  s = s.replace(/(?:,\s*|\s+)[^\x00-\x7F]+$/g, '');
  s = s.replace(/,?\s*\b(?:United States(?: of America)?|USA|Canada)\s*$/i, '');
  // Strip leading time-of-day prefixes and "Meeting at <Venue>" prefixes
  s = s.replace(/^(?:mornings?|afternoons?|evenings?)\s+at\s+/i, '');
  s = stripMeetingPrefix(cleanText(s));
  // Drop any remaining leading non-street venue comma segments before a numbered street segment
  const commaParts = s.split(',').map((p) => p.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    const streetIdx = commaParts.findIndex((p) => /^\d+(?:-[A-Za-z0-9]+)?[A-Za-z]?\s+[A-Za-z0-9]/.test(p));
    if (streetIdx > 0 && streetIdx < commaParts.length - 1 && !/^\d+$/.test(commaParts[0])) {
      s = commaParts.slice(streetIdx).join(', ');
    }
  }
  // Simplify letter-suffixed house numbers (e.g. 800-A -> 800) while preserving numeric Queens hyphens (43-29)
  s = s.replace(/(^|[,\s])(\d+)-[A-Za-z]\b/g, '$1$2');
  // Strip suite/unit/apt/room/bldg/# designators
  s = s.replace(/,?\s*\b(?:suite|ste\.?|unit|apt\.?|apartment|room|rm\.?|bldg\.?|building)\s+[A-Za-z0-9-]+/gi, '');
  s = s.replace(/\s+#[A-Za-z0-9-]+/g, '');
  // Expand common highway/county road abbreviations
  s = s.replace(/\bCo\.?\s*Rd\.?(?=\s|$)/gi, 'County Road').replace(/\bHwy\.?(?=\s|$)/gi, 'Highway');
  return s.replace(/\s*,\s*(?:,\s*)+/g, ', ').replace(/^,\s*|,\s*$/g, '').replace(/\s+/g, ' ').trim();
}

export function splitUsAddress(addr) {
  const clean = simplifyForGeocode(addr);
  const stateZipMatch = clean.match(/\b([A-Za-z]{2})[,\s]+(\d{5})(?:-\d{4})?\s*$/);
  if (!stateZipMatch) return null;
  const state = stateZipMatch[1].toUpperCase();
  if (!US_STATES.has(state)) return null;

  const zip = stateZipMatch[2];
  const prefix = clean.slice(0, stateZipMatch.index).replace(/[,\s]+$/, '');

  const commaParts = prefix.split(',').map((p) => p.trim()).filter(Boolean);
  if (commaParts.length >= 2) {
    return {
      street: commaParts.slice(0, -1).join(', '),
      city: commaParts.at(-1),
      state,
      zip,
    };
  }

  // Space-separated format: split after the last street suffix or unit designator
  const suffixRe = /\b(?:St\.?|Street|Ave\.?|Avenue|Rd\.?|Road|Dr\.?|Drive|Blvd\.?|Boulevard|Ln\.?|Lane|Ct\.?|Court|Way|Pkwy\.?|Parkway|Cir\.?|Circle|Hwy\.?|Highway|Pl\.?|Place|Trl\.?|Trail|Pike|Sq\.?|Square|Loop|Ter\.?|Terrace|Ste\.?\s+[A-Za-z0-9-]+|Suite\s+[A-Za-z0-9-]+|#[A-Za-z0-9-]+)\b\.?/gi;
  let lastEnd = -1;
  for (const m of prefix.matchAll(suffixRe)) {
    const end = m.index + m[0].length;
    if (end < prefix.length - 1) lastEnd = end;
  }
  if (lastEnd > 0) {
    return {
      street: prefix.slice(0, lastEnd).trim(),
      city: prefix.slice(lastEnd).trim(),
      state,
      zip,
    };
  }

  const words = prefix.split(/\s+/);
  if (words.length >= 3) {
    return {
      street: words.slice(0, -1).join(' '),
      city: words.at(-1),
      state,
      zip,
    };
  }
  return { street: prefix, city: '', state, zip };
}

function parseCsvLine(line) {
  const cols = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      cols.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  cols.push(cur);
  return cols;
}

const csvField = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;

export async function geocodeCensusBatch(items, { chunkSize = 500, fetchImpl = fetch, timeoutMs = 45000 } = {}) {
  const coords = new Map();
  for (let i = 0; i < items.length; i += chunkSize) {
    const chunk = items.slice(i, i + chunkSize);
    const csvBody = chunk
      .map((item) => [item.id, item.parts.street, item.parts.city, item.parts.state, item.parts.zip].map(csvField).join(','))
      .join('\n');

    const form = new FormData();
    form.append('addressFile', new Blob([csvBody], { type: 'text/csv' }), 'addresses.csv');
    form.append('benchmark', 'Public_AR_Current');

    const res = await fetchImpl(CENSUS_URL, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`Census geocoder HTTP ${res.status}`);

    const text = await res.text();
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      const cols = parseCsvLine(line);
      if (cols.length < 6) continue;
      const [id, , status, , , lonLat] = cols;
      if (status !== 'Match' || !lonLat) continue;
      const [lonStr, latStr] = lonLat.split(',');
      const longitude = Number(lonStr);
      const latitude = Number(latStr);
      if (Number.isFinite(latitude) && Number.isFinite(longitude)) {
        coords.set(id, { latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)) });
      }
    }
  }
  return coords;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function queryNominatim(query, fetchImpl, timeoutMs) {
  const url = `${NOMINATIM_URL}?format=json&limit=1&q=${encodeURIComponent(query)}`;
  const res = await fetchImpl(url, {
    headers: { 'User-Agent': 'NAPARC-Churches-Directory-Tools/0.1', Accept: 'application/json' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!res.ok) return null;
  const data = await res.json();
  if (!Array.isArray(data) || !data[0]) return null;
  const latitude = Number(data[0].lat);
  const longitude = Number(data[0].lon);
  if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) return null;
  return { latitude: Number(latitude.toFixed(6)), longitude: Number(longitude.toFixed(6)) };
}

export async function geocodeNominatim(items, { delayMs = 1100, fetchImpl = fetch, timeoutMs = 10000, onProgress = null } = {}) {
  const coords = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    try {
      const simplified = simplifyForGeocode(item.address);
      let hit = await queryNominatim(simplified, fetchImpl, timeoutMs);
      if (!hit && CA_POSTAL_RE.test(simplified)) {
        if (delayMs > 0) await sleep(delayMs);
        const withoutPostal = cleanText(simplified.replace(CA_POSTAL_RE, '').replace(/,\s*$/g, ''));
        if (withoutPostal) hit = await queryNominatim(withoutPostal, fetchImpl, timeoutMs);
      }
      if (hit) coords.set(item.id, hit);
    } catch {
      // Skip transient single-address errors cleanly
    }
    onProgress?.(i + 1, items.length, item, 'nominatim');
  }
  return coords;
}

/** Geocode remaining addresses with Komoot's fuzzy Photon API, filtered to North America. */
export async function geocodePhoton(items, { delayMs = 300, fetchImpl = fetch, timeoutMs = 10000, onProgress = null } = {}) {
  const coords = new Map();
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    try {
      const simplified = simplifyForGeocode(item.address);
      const query = simplified || cleanText(item.address);
      if (query) {
        const url = `${PHOTON_URL}?limit=3&q=${encodeURIComponent(query)}`;
        const res = await fetchImpl(url, {
          headers: { 'User-Agent': 'naparc-directory-tools/1.0' },
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (res.ok) {
          const payload = await res.json();
          const features = Array.isArray(payload?.features) ? payload.features : [];
          const targetState = extractStateOrProvince(item.address);
          const hit = features.find((f) => {
            const code = String(f?.properties?.countrycode || '').toUpperCase();
            const [lon, lat] = f?.geometry?.coordinates || [];
            if (!NORTH_AMERICA_CODES.has(code) || !Number.isFinite(Number(lat)) || !Number.isFinite(Number(lon))) {
              return false;
            }
            if (targetState && f?.properties?.state) {
              const featState = extractStateOrProvince(f.properties.state);
              if (featState && featState !== targetState) return false;
            }
            return true;
          });
          if (hit) {
            const [lon, lat] = hit.geometry.coordinates;
            coords.set(item.id, {
              latitude: Number(Number(lat).toFixed(6)),
              longitude: Number(Number(lon).toFixed(6)),
            });
          }
        }
      }
    } catch {
      // Skip transient single-address errors cleanly
    }
    onProgress?.(i + 1, items.length, item, 'photon');
  }
  return coords;
}

async function queryGoogle(query, apiKey, fetchImpl, timeoutMs) {
  const url = `${GOOGLE_GEOCODE_URL}?address=${encodeURIComponent(query)}&key=${encodeURIComponent(apiKey)}`;
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) return { status: `HTTP_${res.status}` };
  const data = await res.json();
  if (data?.status === 'REQUEST_DENIED' || data?.status === 'OVER_DAILY_LIMIT') {
    return { fatalError: `${data.status}${data.error_message ? `: ${data.error_message}` : ''}` };
  }
  if (data?.status === 'OK') {
    const loc = data.results?.[0]?.geometry?.location;
    if (loc && Number.isFinite(Number(loc.lat)) && Number.isFinite(Number(loc.lng))) {
      return {
        hit: {
          latitude: Number(Number(loc.lat).toFixed(6)),
          longitude: Number(Number(loc.lng).toFixed(6)),
        },
      };
    }
  }
  return { status: data?.status || 'UNKNOWN' };
}

/** Geocode remaining addresses with Google Geocoding API (requires an API key). */
export async function geocodeGoogle(items, { apiKey = '', delayMs = 100, fetchImpl = fetch, timeoutMs = 10000, onProgress = null } = {}) {
  const coords = new Map();
  if (!apiKey) return coords;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (i > 0 && delayMs > 0) await sleep(delayMs);
    let stopped = false;
    try {
      const rawQuery = cleanText(item.address);
      let res = rawQuery ? await queryGoogle(rawQuery, apiKey, fetchImpl, timeoutMs) : {};
      if (!res.hit && !res.fatalError && res.status === 'ZERO_RESULTS') {
        const simplified = simplifyForGeocode(item.address);
        if (simplified && simplified !== rawQuery) {
          if (delayMs > 0) await sleep(delayMs);
          res = await queryGoogle(simplified, apiKey, fetchImpl, timeoutMs);
        }
      }
      if (res.fatalError) {
        coords.error = res.fatalError;
        stopped = true;
      } else if (res.hit) {
        coords.set(item.id, res.hit);
      }
    } catch {
      // Skip transient single-address errors cleanly
    }
    onProgress?.(i + 1, items.length, item, 'google');
    if (stopped) break;
  }
  return coords;
}

async function runGeocodePipeline(
  candidates,
  { censusOnly = false, fetchImpl = fetch, delayMs = 1100, googleApiKey = '', onProgress = null } = {}
) {
  const usItems = candidates.filter((item) => item.parts !== null).map((item) => ({ id: item.church.id, parts: item.parts }));
  const censusMatches = usItems.length ? await geocodeCensusBatch(usItems, { fetchImpl }) : new Map();

  const remaining = candidates
    .filter((item) => !censusMatches.has(item.church.id))
    .map((item) => ({ id: item.church.id, address: item.address }));
  const nominatimMatches = !censusOnly && remaining.length
    ? await geocodeNominatim(remaining, { delayMs, fetchImpl, onProgress })
    : new Map();

  const afterNominatim = remaining.filter((item) => !nominatimMatches.has(item.id));
  const photonDelayMs = delayMs === 0 ? 0 : Math.min(delayMs, 300);
  const photonMatches = !censusOnly && afterNominatim.length
    ? await geocodePhoton(afterNominatim, { delayMs: photonDelayMs, fetchImpl, onProgress })
    : new Map();

  const afterPhoton = afterNominatim.filter((item) => !photonMatches.has(item.id));
  const googleDelayMs = delayMs === 0 ? 0 : Math.min(delayMs, 100);
  const googleMatches = !censusOnly && googleApiKey && afterPhoton.length
    ? await geocodeGoogle(afterPhoton, { apiKey: googleApiKey, delayMs: googleDelayMs, fetchImpl, onProgress })
    : new Map();

  const allMatches = new Map([...censusMatches, ...nominatimMatches, ...photonMatches, ...googleMatches]);
  return {
    usItems,
    censusMatches,
    remaining,
    nominatimMatches,
    afterNominatim,
    photonMatches,
    afterPhoton,
    googleMatches,
    allMatches,
  };
}

function persistGeocodedCoords(allChurches, coordById, repoRoot, summaryPrefix = 'Geocoded coordinates') {
  const updatedByDenom = new Map();
  const today = new Date().toISOString().slice(0, 10);
  const byDenom = new Map();

  for (const c of allChurches) {
    if (!byDenom.has(c.denomination)) byDenom.set(c.denomination, []);
    const coord = coordById.get(c.id);
    if (coord && (Number(c.latitude) !== coord.latitude || Number(c.longitude) !== coord.longitude)) {
      byDenom.get(c.denomination).push({ ...c, ...coord, last_verified: today });
      updatedByDenom.set(c.denomination, (updatedByDenom.get(c.denomination) || 0) + 1);
    } else {
      byDenom.get(c.denomination).push(c);
    }
  }

  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  const events = [];
  for (const [denom, count] of [...updatedByDenom.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    saveChurches(denom, byDenom.get(denom), repoRoot);
    events.push({
      timestamp: now,
      action: 'verify',
      command: 'geocode',
      denomination: denom,
      source: 'geocoder',
      summary: `${summaryPrefix} for ${count} congregation(s)`,
    });
  }
  appendEvents(events, repoRoot);
  return updatedByDenom;
}

export async function geocodeChurches({
  denoms = [],
  limit = null,
  all = false,
  censusOnly = false,
  dryRun = false,
  repoRoot = undefined,
  fetchImpl = fetch,
  delayMs = 1100,
  googleApiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY || '',
  onProgress = null,
} = {}) {
  const targetDenoms = denoms.length ? new Set(denoms.map((d) => d.toUpperCase())) : null;
  const allChurches = loadChurches(null, repoRoot);

  let candidates = [];
  for (const c of allChurches) {
    if (targetDenoms && !targetDenoms.has(c.denomination.toUpperCase())) continue;
    if (!all && c.latitude != null && c.longitude != null) continue;
    const addr = sanitizeMapAddress(c.worship_address) || sanitizeMapAddress(c.mailing_address);
    if (!addr) continue;
    candidates.push({ church: c, address: addr, parts: splitUsAddress(addr) });
  }
  if (limit != null && limit > 0) candidates = candidates.slice(0, limit);

  const {
    usItems,
    censusMatches,
    remaining,
    nominatimMatches,
    afterNominatim,
    photonMatches,
    afterPhoton,
    googleMatches,
    allMatches,
  } = await runGeocodePipeline(candidates, { censusOnly, fetchImpl, delayMs, googleApiKey, onProgress });

  const updatedByDenom = !dryRun && allMatches.size
    ? persistGeocodedCoords(allChurches, allMatches, repoRoot)
    : new Map();

  return {
    candidates: candidates.length,
    usSubmitted: usItems.length,
    censusMatched: censusMatches.size,
    nominatimSubmitted: censusOnly ? 0 : remaining.length,
    nominatimMatched: nominatimMatches.size,
    photonSubmitted: censusOnly ? 0 : afterNominatim.length,
    photonMatched: photonMatches.size,
    googleSubmitted: !censusOnly && googleApiKey ? afterPhoton.length : 0,
    googleMatched: googleMatches.size,
    ...(googleMatches.error ? { googleError: googleMatches.error } : {}),
    totalMatched: allMatches.size,
    unmatched: candidates.length - allMatches.size,
    updatedByDenom: Object.fromEntries(updatedByDenom),
  };
}

/**
 * Re-geocode churches whose addresses were updated via `verify-addresses`:
 * - Keeps/restores the previous (Google Places) coordinates if the newly geocoded pin is within `maxKeepKm`.
 * - Updates to the new coordinates if the address moved farther than `maxKeepKm` (or had no prior coords).
 * - Emits a warning if the new address could not be geocoded.
 */
export async function recheckVerifyAddressCoords({
  denoms = [],
  limit = null,
  maxKeepKm = 0.5,
  dryRun = false,
  repoRoot = undefined,
  fetchImpl = fetch,
  delayMs = 1100,
  googleApiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY || '',
  onProgress = null,
} = {}) {
  const targetDenoms = denoms.length ? new Set(denoms.map((d) => d.toUpperCase())) : null;
  const allChurches = loadChurches(null, repoRoot);
  const byId = new Map(allChurches.map((c) => [c.id, c]));

  const verifyEvents = readEvents({ repoRoot }).reverse().filter((ev) => ev.command === 'verify-addresses');
  const oldCoordsById = new Map();
  const targetIds = [];
  const seenIds = new Set();

  for (const ev of verifyEvents) {
    if (!ev.church_id) continue;
    if (!seenIds.has(ev.church_id)) {
      seenIds.add(ev.church_id);
      targetIds.push(ev.church_id);
    }
    if (!oldCoordsById.has(ev.church_id)) {
      const latDiff = (ev.diffs || []).find((d) => d.field === 'latitude' && d.old != null);
      const lonDiff = (ev.diffs || []).find((d) => d.field === 'longitude' && d.old != null);
      if (latDiff && lonDiff && Number.isFinite(Number(latDiff.old)) && Number.isFinite(Number(lonDiff.old))) {
        oldCoordsById.set(ev.church_id, { latitude: Number(latDiff.old), longitude: Number(lonDiff.old) });
      }
    }
  }

  let targets = [];
  for (const id of targetIds) {
    const church = byId.get(id);
    if (!church) continue;
    if (targetDenoms && !targetDenoms.has(church.denomination.toUpperCase())) continue;
    const oldCoord = oldCoordsById.get(id) || (
      church.latitude != null && church.longitude != null
        ? { latitude: Number(church.latitude), longitude: Number(church.longitude) }
        : null
    );
    const addr = sanitizeMapAddress(church.worship_address) || sanitizeMapAddress(church.mailing_address);
    targets.push({ church, oldCoord, address: addr, parts: addr ? splitUsAddress(addr) : null });
  }
  if (limit != null && limit > 0) targets = targets.slice(0, limit);

  const geocodable = targets.filter((t) => t.address);
  const { googleMatches, allMatches } = await runGeocodePipeline(geocodable, {
    censusOnly: false,
    fetchImpl,
    delayMs,
    googleApiKey,
    onProgress,
  });

  const coordToSave = new Map();
  const details = [];
  const warnings = [];
  let restoredOld = 0;
  let keptOld = 0;
  let updated = 0;
  let filled = 0;
  let notFound = 0;

  for (const t of targets) {
    const c = t.church;
    const newCoord = allMatches.get(c.id) || null;
    if (!newCoord) {
      notFound++;
      const warnItem = {
        church_id: c.id,
        denomination: c.denomination,
        name: c.name,
        address: bestAddress(c),
        simplified: t.address ? simplifyForGeocode(t.address) : '',
        hadOldCoords: Boolean(t.oldCoord),
      };
      warnings.push(warnItem);
      details.push({ ...warnItem, outcome: 'not_found', distanceKm: null, chosenCoord: null });
      continue;
    }

    let chosenCoord = newCoord;
    let outcome = 'filled';
    let distanceKm = null;

    if (t.oldCoord) {
      distanceKm = Number(haversineKm(t.oldCoord.latitude, t.oldCoord.longitude, newCoord.latitude, newCoord.longitude).toFixed(3));
      if (distanceKm <= maxKeepKm) {
        chosenCoord = t.oldCoord;
        const alreadySame =
          c.latitude != null &&
          c.longitude != null &&
          Number(c.latitude) === t.oldCoord.latitude &&
          Number(c.longitude) === t.oldCoord.longitude;
        if (alreadySame) {
          outcome = 'kept_old';
          keptOld++;
        } else {
          outcome = 'restored_old';
          restoredOld++;
        }
      } else {
        outcome = 'updated';
        updated++;
      }
    } else {
      filled++;
    }

    coordToSave.set(c.id, chosenCoord);
    details.push({
      church_id: c.id,
      denomination: c.denomination,
      name: c.name,
      address: bestAddress(c),
      outcome,
      distanceKm,
      oldCoord: t.oldCoord,
      newCoord,
      chosenCoord,
    });
  }

  const updatedByDenom = !dryRun && coordToSave.size
    ? persistGeocodedCoords(allChurches, coordToSave, repoRoot, 'Verified/updated coordinates after verify-addresses for')
    : new Map();

  return {
    total: targets.length,
    matched: targets.length - notFound,
    restoredOld,
    keptOld,
    updated,
    filled,
    notFound,
    maxKeepKm,
    details,
    warnings,
    updatedByDenom: Object.fromEntries(updatedByDenom),
    ...(googleMatches.error ? { googleError: googleMatches.error } : {}),
  };
}
