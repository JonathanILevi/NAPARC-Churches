/**
 * Custom scraper for URCNA (United Reformed Churches in North America).
 * Source: ColdFusion report page embedding `mapList.push({...})` JS objects.
 */

import fs from 'node:fs';
import { cleanText } from '../store.js';
import { buildChurch, decodeHtml, fetchText } from './helpers.js';

export const directoryUrl = 'https://www.urcna.org/sysfiles/member/family/urcna_report.cfm?memberid=1651&public=1';

export function parseUrcnaHtml(html) {
  const usedIds = new Set();
  const churches = [];
  const pushRe = /mapList\.push\(\{([\s\S]*?)\}\);/g;
  const fieldRe = /(\w+)\s*:\s*"((?:\\.|[^"\\])*)"/g;

  for (const match of html.matchAll(pushRe)) {
    const fields = {};
    for (const fm of match[1].matchAll(fieldRe)) {
      fields[fm[1]] = decodeHtml(fm[2].replace(/\\"/g, '"'));
    }
    const name = cleanText(fields.name);
    if (!name) continue;
    const address = cleanText(String(fields.address || '').replace(/\s+(?:United States|Canada)$/i, ''));
    churches.push(
      buildChurch(
        'URCNA',
        {
          name,
          worship_address: address,
          latitude: fields.lat,
          longitude: fields.lng,
          phone: fields.phone,
          email: fields.email,
          website: fields.website,
        },
        usedIds
      )
    );
  }
  return churches;
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const html = htmlFile ? fs.readFileSync(htmlFile, 'utf8') : await fetchText(directoryUrl, { fetchImpl });
    const churches = parseUrcnaHtml(html);
    return { denomination: 'URCNA', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'URCNA', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
