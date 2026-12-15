/**
 * Custom scraper for PresRC (Presbyterian Reformed Church).
 * Source: presbyterianreformed.org Churches navigation menu + individual congregation pages.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText, mapConcurrent } from './helpers.js';

export const directoryUrl = 'https://www.presbyterianreformed.org/';

const NON_CHURCH_SLUGS = new Set([
  '', 'seminary', 'about-us', 'practice', 'basis-of-union', 'history', 'government',
  'presbytery-minutes', 'disclaimer', 'privacy', 'doctrine', 'westminster-confession',
  'larger-catechism', 'shorter-catechism', 'worship', 'directory-worship', 'articles', 'papers',
]);

export function parsePresrcNavHtml(html) {
  const $ = cheerio.load(html);
  const seen = new Set();
  const rows = [];
  $('nav a[href*="presbyterianreformed.org/"], header a[href*="presbyterianreformed.org/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const label = cleanText($(el).text());
    const slug = href.replace(/^https?:\/\/[^/]+\/?/, '').replace(/\/$/, '');
    if (!slug || NON_CHURCH_SLUGS.has(slug) || !/[A-Z]{2}$/.test(label)) return;
    if (seen.has(href)) return;
    seen.add(href);
    rows.push({ name: `Presbyterian Reformed Church (${label})`, location_hint: label, detailUrl: href });
  });
  return rows;
}

function parsePresrcDetailHtml(html, base) {
  const $ = cheerio.load(html);
  const h1 = cleanText($('h1, h2').first().text());
  const text = $('main, body').first().text().replace(/\s+/g, ' ');
  const addrMatch = text.match(/(\d{1,6}\s+[A-Za-z0-9.\s'#-]+,\s*[A-Za-z.\s-]+,\s*[A-Z]{2}(?:\s+[A-Z0-9\s-]{4,10})?)/);
  const phoneMatch = text.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}/);
  const email = ($('a[href^="mailto:"]').first().attr('href') || '').replace(/^mailto:/i, '');
  return {
    ...base,
    name: /presbyterian reformed/i.test(h1) ? h1 : base.name,
    worship_address: addrMatch ? cleanText(addrMatch[1]) : base.location_hint,
    phone: phoneMatch ? phoneMatch[0] : '',
    email,
    website: base.detailUrl,
  };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const homeHtml = htmlFile ? fs.readFileSync(htmlFile, 'utf8') : await fetchText(directoryUrl, { fetchImpl });
    const rows = parsePresrcNavHtml(homeHtml);
    const enriched = htmlFile
      ? rows.map((r) => ({ ...r, worship_address: r.location_hint, website: r.detailUrl }))
      : await mapConcurrent(rows, 6, async (row) => {
          try {
            return parsePresrcDetailHtml(await fetchText(row.detailUrl, { fetchImpl }), row);
          } catch {
            return { ...row, worship_address: row.location_hint, website: row.detailUrl };
          }
        });
    const usedIds = new Set();
    const churches = enriched.map((r) => buildChurch('PresRC', r, usedIds));
    return { denomination: 'PresRC', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'PresRC', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
