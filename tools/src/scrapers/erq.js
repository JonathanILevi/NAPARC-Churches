/**
 * Custom scraper for ERQ (L'Église Réformée du Québec).
 * Source: Next.js SSR congregation cards on erq.ca/eglises.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText } from './helpers.js';

export const directoryUrl = 'https://erq.ca/eglises';

export function parseErqHtml(html) {
  const $ = cheerio.load(html);
  const usedIds = new Set();
  const churches = [];

  $('a[href^="http"]').each((_, el) => {
    const $a = $(el);
    const name = cleanText($a.find('h3').first().text());
    const address = cleanText($a.find('p').first().text());
    if (!name || !address) return;
    churches.push(
      buildChurch(
        'ERQ',
        {
          name,
          worship_address: address,
          website: $a.attr('href'),
        },
        usedIds
      )
    );
  });
  return churches;
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const html = htmlFile ? fs.readFileSync(htmlFile, 'utf8') : await fetchText(directoryUrl, { fetchImpl });
    const churches = parseErqHtml(html);
    return { denomination: 'ERQ', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'ERQ', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
