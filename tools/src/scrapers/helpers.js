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

const NON_CHURCH_HOSTS = [
  'sermonaudio.com', 'youtube.com', 'youtu.be', 'vimeo.com',
  'churchsocial.com', 'compasscreative.ca', 'arp365.org', 'mukhanyo.ac.za',
  'naparc.org', 'goo.gl', 'maps.app.goo.gl', 'maps.google.com', 'calendar.google.com',
];
const SOCIAL_ONLY_HOSTS = ['facebook.com', 'fb.com', 'instagram.com', 'twitter.com', 'x.com'];

function matchesHost(host, target) {
  const cleanTarget = target.toLowerCase().replace(/^www\./, '');
  return host === cleanTarget || host.endsWith(`.${cleanTarget}`);
}

/** Pick the first real church website from candidate URLs, rejecting audio/calendar/CMS links and preferring non-social URLs. */
export function pickChurchWebsite(candidates, { ignoreHosts = [], ignoreExactHosts = [] } = {}) {
  const list = Array.isArray(candidates) ? candidates : [candidates];
  const exactSet = new Set(ignoreExactHosts.map((h) => h.toLowerCase().replace(/^www\./, '')));
  let socialFallback = '';
  for (const raw of list) {
    const url = normalizeUrl(raw);
    if (!url) continue;
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      continue;
    }
    const host = parsed.hostname.toLowerCase().replace(/^www\./, '');
    if (NON_CHURCH_HOSTS.some((h) => matchesHost(host, h))) continue;
    if (host === 'google.com' && /^\/(?:maps|calendar)\b/i.test(parsed.pathname)) continue;
    if (exactSet.has(host) || ignoreHosts.some((h) => matchesHost(host, h))) continue;
    if (SOCIAL_ONLY_HOSTS.some((h) => matchesHost(host, h))) {
      if (!socialFallback) socialFallback = url;
      continue;
    }
    return url;
  }
  return socialFallback;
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
