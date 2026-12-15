/**
 * Custom scraper for RCUS (Reformed Church in the United States).
 * Source: WP Go Maps JSON endpoint on rcus.org.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchJson, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://rcus.org/wp-json/wpgmza/v1/markers';

export function parseRcusMarkers(markers) {
  const usedIds = new Set();
  const churches = [];
  for (const m of Array.isArray(markers) ? markers : []) {
    const name = cleanText(m.title);
    if (!name) continue;
    const $ = cheerio.load(m.description || '');
    const text = $.text();
    const phone = (text.match(/Tel:\s*([^\n\r]+)/i) || [])[1] || '';
    const email = (text.match(/Email:\s*([^\s\n\r]+@[^\s\n\r]+)/i) || [])[1] || '';
    const links = $('a[href^="http"]').map((_, el) => $(el).attr('href')).get();
    const website = pickChurchWebsite([...links, m.link || ''], { ignoreHosts: ['rcus.org'] });
    churches.push(
      buildChurch(
        'RCUS',
        {
          name,
          worship_address: cleanText(String(m.address || '').replace(/,\s*USA$/, '')),
          latitude: m.lat,
          longitude: m.lng,
          phone,
          email,
          website,
        },
        usedIds
      )
    );
  }
  return churches;
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const data = htmlFile ? JSON.parse(fs.readFileSync(htmlFile, 'utf8')) : await fetchJson(directoryUrl, { fetchImpl });
    const churches = parseRcusMarkers(data);
    return { denomination: 'RCUS', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'RCUS', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
