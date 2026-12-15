/**
 * Custom scraper for HRC (Heritage Reformed Congregations).
 * Source: heritagereformed.com/locations/ cards + per-congregation detail pages.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText, mapConcurrent, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://heritagereformed.com/locations/';

export function parseHrcIndexHtml(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $('h2.maranatha-entry-short-title a').each((_, el) => {
    const raw = cleanText($(el).text()).replace(/^[\u{1F1E6}-\u{1F1FF}]{2}\s*/u, '');
    const href = $(el).attr('href') || '';
    if (raw && href) rows.push({ name: `${raw} Heritage Reformed Congregation`, location_hint: raw, detailUrl: href });
  });
  return rows;
}

export function parseHrcDetailHtml(html, base = {}) {
  const $ = cheerio.load(html);
  const $scope = $('main, article, .maranatha-entry-full-content, .maranatha-entry-content').first();
  const root = $scope.length ? $scope : $.root();
  const mainText = root.text().replace(/\s+/g, ' ');
  const addrMatch = mainText.match(/(\d{1,6}\s+[A-Za-z0-9.\s'#-]+,\s*[A-Za-z.\s-]+,\s*[A-Za-z]{2,}\s+(?:\d{5}(?:-\d{4})?|[A-Z]\d[A-Z]\s?\d[A-Z]\d))/);
  const phoneMatch = mainText.match(/Phone\s*([+\d()\s.-]{7,20})/i);
  const email = (root.find('a[href^="mailto:"]').first().attr('href') || '').replace(/^mailto:/i, '') ||
    (mainText.match(/Email\s*([^\s]+@[^\s]+)/i) || [])[1] || '';
  const links = root.find('a[href^="http"]')
    .filter((_, el) => $(el).closest('header, nav, footer').length === 0)
    .map((_, el) => $(el).attr('href'))
    .get();
  const website = pickChurchWebsite(links, { ignoreHosts: ['heritagereformed.com'] });
  return {
    ...base,
    worship_address: addrMatch ? cleanText(addrMatch[1]) : base.location_hint,
    phone: phoneMatch ? cleanText(phoneMatch[1]) : '',
    email,
    website,
  };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const indexHtml = htmlFile ? fs.readFileSync(htmlFile, 'utf8') : await fetchText(directoryUrl, { fetchImpl });
    const rows = parseHrcIndexHtml(indexHtml);
    const enriched = htmlFile
      ? rows.map((r) => ({ ...r, worship_address: r.location_hint }))
      : await mapConcurrent(rows, 8, async (row) => {
          try {
            return parseHrcDetailHtml(await fetchText(row.detailUrl, { fetchImpl }), row);
          } catch {
            return { ...row, worship_address: row.location_hint };
          }
        });
    const usedIds = new Set();
    const churches = enriched.map((r) => buildChurch('HRC', r, usedIds));
    return { denomination: 'HRC', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'HRC', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
