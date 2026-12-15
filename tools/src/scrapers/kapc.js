/**
 * Custom scraper for KAPC (Korean American Presbyterian Church).
 * Note: kapc.org publishes presbytery pages/links rather than a central congregation table;
 * supports offline HTML/JSON import via --html-file while reporting site coverage clearly.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText } from './helpers.js';

export const directoryUrl = 'https://kapc.org/%eb%85%b8%ed%9a%8c-%ec%95%88%eb%82%b4/';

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
        if (name) churches.push(buildChurch('KAPC', { name, worship_address }, usedIds));
      });
      return { denomination: 'KAPC', directoryUrl, churches, warnings: [], error: null };
    }

    await fetchText(directoryUrl, { fetchImpl });
    return {
      denomination: 'KAPC',
      directoryUrl,
      churches: [],
      warnings: [
        'kapc.org only publishes presbytery introductions/links without a central church directory API or table. Supply an exported HTML table via --html-file.',
      ],
      error: null,
    };
  } catch (err) {
    return { denomination: 'KAPC', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
