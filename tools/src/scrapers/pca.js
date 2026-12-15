/**
 * Custom scraper for PCA (Presbyterian Church in America).
 * Source: pcaac.org/church-directory/ embeds a BatchGeo map (https://batchgeo.com/map/fed353c376144b1fed2f5e29150c2531).
 * BatchGeo blocks automated HTTP requests with HTTP 403/anti-bot protection; this scraper
 * does not bypass that gate and instead supports parsing a saved local HTML/CSV export via --html-file.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText } from './helpers.js';

export const directoryUrl = 'https://www.pcaac.org/church-directory/';

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    if (htmlFile) {
      const raw = fs.readFileSync(htmlFile, 'utf8');
      const $ = cheerio.load(raw);
      const usedIds = new Set();
      const churches = [];
      $('table tr').each((_, tr) => {
        const tds = $(tr).find('td');
        if (tds.length < 2) return;
        const name = cleanText($(tds[0]).text());
        const worship_address = cleanText($(tds[1]).text());
        const website = $(tr).find('a[href^="http"]').first().attr('href') || '';
        if (name) churches.push(buildChurch('PCA', { name, worship_address, website }, usedIds));
      });
      return { denomination: 'PCA', directoryUrl, churches, warnings: [], error: null };
    }

    const html = await fetchText(directoryUrl, { fetchImpl });
    const batchGeoUrl = (html.match(/https:\/\/batchgeo\.com\/map\/[a-zA-Z0-9]+/) || [])[0] || 'https://batchgeo.com/';
    return {
      denomination: 'PCA',
      directoryUrl,
      churches: [],
      warnings: [
        `pcaac.org embeds its directory in BatchGeo (${batchGeoUrl}), which blocks automated HTTP clients (HTTP 403). Export or save the directory locally and pass --html-file.`,
      ],
      error: null,
    };
  } catch (err) {
    return { denomination: 'PCA', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
