/**
 * Custom scraper for KPCA (Korean Presbyterian Church in America - Kosin).
 * Source: kosinusa.org public directory board listing (`bo_table=m5_1`).
 * Note: Individual post pages (`wr_id=...`) containing full street addresses require member login.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText, mapConcurrent } from './helpers.js';

export const directoryUrl = 'https://www.kosinusa.org/_chboard/bbs/board.php?bo_table=m5_1';

export function parseKpcaBoardPage(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $('td.subject').each((_, td) => {
    const $td = $(td);
    const presbytery = cleanText($td.find('span.small a').first().text());
    if (!presbytery || presbytery === '총회임원') return;
    const rawName = cleanText($td.find('a[href*="wr_id="]').first().text());
    if (!rawName) return;
    rows.push({ name: rawName.replace(/…$/, ''), presbytery });
  });
  const pages = [...html.matchAll(/bo_table=m5_1[^"']*page=(\d+)/g)].map((m) => Number(m[1]));
  const maxPage = pages.length ? Math.max(...pages) : 1;
  return { rows, maxPage };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const warnings = [
      'kosinusa.org restricts individual post views (street addresses) to logged-in members; scraped public presbytery + church name directory only.',
    ];
    if (htmlFile) {
      const { rows } = parseKpcaBoardPage(fs.readFileSync(htmlFile, 'utf8'));
      const usedIds = new Set();
      return {
        denomination: 'KPCA',
        directoryUrl,
        churches: rows.map((r) => buildChurch('KPCA', r, usedIds)),
        warnings,
        error: null,
      };
    }

    const page1 = await fetchText(directoryUrl, { fetchImpl });
    const { rows: firstRows, maxPage } = parseKpcaBoardPage(page1);
    const restRows = maxPage > 1
      ? (await mapConcurrent(Array.from({ length: maxPage - 1 }, (_, i) => i + 2), 4, async (p) =>
          parseKpcaBoardPage(await fetchText(`${directoryUrl}&page=${p}`, { fetchImpl })).rows
        )).flat()
      : [];

    const usedIds = new Set();
    const seen = new Set();
    const churches = [];
    for (const r of [...firstRows, ...restRows]) {
      const key = `${r.presbytery}|${r.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      churches.push(buildChurch('KPCA', r, usedIds));
    }
    return { denomination: 'KPCA', directoryUrl, churches, warnings, error: null };
  } catch (err) {
    return { denomination: 'KPCA', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
