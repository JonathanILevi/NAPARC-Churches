/**
 * Custom scraper for ARPC (Associate Reformed Presbyterian Church).
 * Source: WordPress REST API `/wp-json/wp/v2/wpsl_stores` + `.wpsl-location-address` detail pages.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, decodeHtml, fetchJson, fetchText, mapConcurrent } from './helpers.js';

export const directoryUrl = 'https://arpchurch.org/find-a-church/';
const API_BASE = 'https://arpchurch.org/wp-json/wp/v2/wpsl_stores';

function parseArpcDetailHtml(html, base) {
  const $ = cheerio.load(html);
  const addrParts = $('.wpsl-location-address span').map((_, s) => cleanText($(s).text())).get().filter(Boolean);
  const worship_address = addrParts.join(', ').replace(/,\s*United States$/i, '');
  const fullText = $('.et_pb_post, article, main').first().text();
  const phone = (fullText.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}/) || [])[0] || '';
  const email = ($('a[href^="mailto:"]').first().attr('href') || '').replace(/^mailto:/i, '');
  const website = $('a[href^="http"]').not('[href*="arpchurch.org"],[href*="maps.google.com"]').first().attr('href') || '';
  return { ...base, worship_address, phone, email, website };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    if (htmlFile) {
      const items = JSON.parse(fs.readFileSync(htmlFile, 'utf8'));
      const usedIds = new Set();
      const churches = (Array.isArray(items) ? items : []).map((p) =>
        buildChurch('ARPC', { name: decodeHtml(p.title?.rendered || p.name || ''), worship_address: p.address || '', website: p.link || '' }, usedIds)
      );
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
    const enriched = await mapConcurrent(posts, 10, async (post) => {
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
