/**
 * Batch geocoding via US Census Geocoder (free, US addresses) and
 * OpenStreetMap Nominatim (fallback for Canadian/international/unmatched addresses).
 */

import { sanitizeMapAddress } from './export.js';
import { appendEvents, cleanText, loadChurches, saveChurches } from './store.js';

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
  let s = cleanText(addr);
  // Strip inline venue notes like ", Meets at Harmon Memorial Church..."
  s = s.replace(/,?\s*\bmeets\s+at\b[^,]*/gi, '');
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
          const hit = features.find((f) => {
            const code = String(f?.properties?.countrycode || '').toUpperCase();
            const [lon, lat] = f?.geometry?.coordinates || [];
            return NORTH_AMERICA_CODES.has(code) && Number.isFinite(Number(lat)) && Number.isFinite(Number(lon));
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
  const updatedByDenom = new Map();
  const today = new Date().toISOString().slice(0, 10);

  if (!dryRun && allMatches.size) {
    const byDenom = new Map();
    for (const c of allChurches) {
      if (!byDenom.has(c.denomination)) byDenom.set(c.denomination, []);
      const coord = allMatches.get(c.id);
      if (coord) {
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
        summary: `Geocoded coordinates for ${count} congregation(s)`,
      });
    }
    appendEvents(events, repoRoot);
  }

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
