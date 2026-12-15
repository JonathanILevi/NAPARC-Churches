/**
 * Custom scraper for ARPC (Associate Reformed Presbyterian Church).
 * Source: WP Store Locator AJAX (`store_search` JSON across a North American grid)
 * combined with `/wp-json/wp/v2/wpsl_stores` post list + `.entry-content` fallback.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, decodeHtml, fetchJson, fetchText, mapConcurrent, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://arpchurch.org/find-a-church/';
const API_BASE = 'https://arpchurch.org/wp-json/wp/v2/wpsl_stores';
const AJAX_URL = 'https://arpchurch.org/wp-admin/admin-ajax.php';

const NORTH_AMERICA_GRID = [
  [35.2, -80.8], [34.0, -81.0], [34.85, -82.4], [33.75, -84.4], [35.8, -78.6],
  [37.5, -77.4], [36.16, -86.78], [35.96, -83.92], [33.52, -86.8], [32.3, -90.18],
  [28.54, -81.38], [30.33, -81.65], [40.71, -74.0], [42.36, -71.06], [40.44, -80.0],
  [41.88, -87.63], [32.78, -96.8], [39.74, -104.99], [34.05, -118.24], [47.61, -122.33],
  [43.65, -79.38], [32.5, -117.0],
];

export function parseArpcStoreRecord(s) {
  const name = cleanText(decodeHtml(s.store || ''));
  const worship_address = [s.address, s.address2, s.city, s.state, s.zip]
    .map((v) => cleanText(decodeHtml(String(v || ''))))
    .filter(Boolean)
    .join(', ');
  const lat = Number(s.lat);
  const lon = Number(s.lng);
  const hasCoords = Boolean(s.lat && s.lng && Number.isFinite(lat) && Number.isFinite(lon) && (lat !== 0 || lon !== 0));
  const rawUrl = cleanText(decodeHtml(s.url || ''));
  const website = pickChurchWebsite(rawUrl, { ignoreHosts: ['arpchurch.org'] });
  return {
    name,
    worship_address,
    latitude: hasCoords ? lat : null,
    longitude: hasCoords ? lon : null,
    phone: cleanText(decodeHtml(s.phone || '')),
    email: cleanText(decodeHtml(s.email || '')),
    website,
  };
}

export function parseArpcDetailHtml(html, base = {}) {
  const $ = cheerio.load(html);
  const $content = $('.entry-content, .wpsl-locations-details').first();
  const $scope = $content.length ? $content : $('article, main').first();
  const addrParts = $scope.find('.wpsl-location-address span').map((_, s) => cleanText($(s).text())).get().filter(Boolean);
  const worship_address = addrParts.join(', ').replace(/,\s*United States$/i, '');
  const fullText = $scope.text();
  const phone = (fullText.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}/) || [])[0] || '';
  const email = ($scope.find('a[href^="mailto:"]').first().attr('href') || '').replace(/^mailto:/i, '');
  const links = $scope.find('a[href^="http"]').map((_, el) => $(el).attr('href')).get();
  const website = pickChurchWebsite(links, { ignoreHosts: ['arpchurch.org'] });
  return { ...base, worship_address, phone, email, website };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    if (htmlFile) {
      const items = JSON.parse(fs.readFileSync(htmlFile, 'utf8'));
      const usedIds = new Set();
      const churches = (Array.isArray(items) ? items : []).map((p) => {
        const fields = p.store
          ? parseArpcStoreRecord(p)
          : { name: decodeHtml(p.title?.rendered || p.name || ''), worship_address: p.address || '', website: p.link || '' };
        return buildChurch('ARPC', fields, usedIds);
      });
      return { denomination: 'ARPC', directoryUrl, churches, warnings: [], error: null };
    }

    const firstRes = await fetchImpl(`${API_BASE}?per_page=100&page=1`, { headers: { Accept: 'application/json' } });
    if (!firstRes.ok) throw new Error(`HTTP ${firstRes.status} from ${API_BASE}`);
    const totalPages = Number(firstRes.headers.get('x-wp-totalpages') || 1);
    const firstItems = await firstRes.json();
    const restPages = totalPages > 1
      ? await mapConcurrent(Array.from({ length: totalPages - 1 }, (_, i) => i + 2), 4, (page) =>
          fetchJson(`${API_BASE}?per_page=100&page=${page}`, { fetchImpl })
        )
      : [];

    const posts = [firstItems, ...restPages].flat();
    const storeById = new Map();
    await mapConcurrent(NORTH_AMERICA_GRID, 2, async ([lat, lng]) => {
      try {
        const res = await fetchImpl(`${AJAX_URL}?action=store_search&lat=${lat}&lng=${lng}&autoload=1`, {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) return;
        const text = await res.text();
        if (!text.trim().startsWith('[')) return;
        for (const store of JSON.parse(text)) {
          if (store?.id != null) storeById.set(Number(store.id), store);
        }
      } catch {
        // Skip transient AJAX rate-limit/timeout errors cleanly
      }
    });

    const enriched = await mapConcurrent(posts, 6, async (post) => {
      const store = storeById.get(Number(post.id));
      if (store) return parseArpcStoreRecord(store);
      const base = { name: decodeHtml(post.title?.rendered || ''), detailUrl: post.link || '' };
      if (!base.detailUrl) return base;
      try {
        return parseArpcDetailHtml(await fetchText(base.detailUrl, { fetchImpl }), base);
      } catch {
        return base;
      }
    });

    const usedIds = new Set();
    const churches = enriched.filter((r) => r.name).map((r) => buildChurch('ARPC', r, usedIds));
    return { denomination: 'ARPC', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'ARPC', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
