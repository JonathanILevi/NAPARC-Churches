/**
 * Shared HTTP/concurrency and normalization helpers for custom denomination scrapers.
 */

import * as cheerio from 'cheerio';
import { cleanText, extractCityStateHint, makeChurchId, normalizeUrl } from '../store.js';

export const BROWSER_HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/125.0 Safari/537.36',
  Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
};

export async function fetchText(url, { fetchImpl = fetch, timeoutMs = 15000, method = 'GET', body = null, headers = {} } = {}) {
  const res = await fetchImpl(url, {
    method,
    body,
    redirect: 'follow',
    signal: AbortSignal.timeout(timeoutMs),
    headers: { ...BROWSER_HEADERS, ...headers },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.text();
}

export async function fetchJson(url, opts = {}) {
  const res = await (opts.fetchImpl || fetch)(url, {
    redirect: 'follow',
    signal: AbortSignal.timeout(opts.timeoutMs || 15000),
    headers: { ...BROWSER_HEADERS, Accept: 'application/json', ...(opts.headers || {}) },
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${url}`);
  return res.json();
}

export async function mapConcurrent(items, concurrency, fn) {
  const results = new Array(items.length);
  let idx = 0;
  async function worker() {
    while (idx < items.length) {
      const i = idx++;
      results[i] = await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), items.length || 1) }, worker));
  return results;
}

export function decodeHtml(str) {
  if (!str) return '';
  return cheerio.load(`<span>${str}</span>`)('span').text();
}

export function buildChurch(denom, fields, usedIds) {
  const name = cleanText(fields.name);
  const worship_address = cleanText(fields.worship_address);
  const mailing_address = cleanText(fields.mailing_address);
  const hint = extractCityStateHint('', worship_address || mailing_address || fields.location_hint || '');
  const lat = Number(fields.latitude);
  const lon = Number(fields.longitude);
  return {
    id: makeChurchId(denom, name, hint, usedIds),
    name,
    denomination: denom,
    presbytery: cleanText(fields.presbytery),
    worship_address,
    mailing_address,
    latitude: fields.latitude != null && Number.isFinite(lat) ? lat : null,
    longitude: fields.longitude != null && Number.isFinite(lon) ? lon : null,
    phone: cleanText(fields.phone),
    email: cleanText(fields.email),
    website: normalizeUrl(fields.website),
    status: 'active',
    source: 'directory_sync',
  };
}
