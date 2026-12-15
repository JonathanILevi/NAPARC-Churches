/**
 * Custom scraper for FRCNA (Free Reformed Churches of North America).
 * Source: Vue app JSON API on frcna.org/api/churches/.
 */

import fs from 'node:fs';
import { cleanText } from '../store.js';
import { buildChurch, fetchJson, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://frcna.org/api/churches/';

export function parseFrcnaJson(payload) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload) ? payload : [];
  const usedIds = new Set();
  return rows
    .filter((row) => cleanText(row.name))
    .map((row) => {
      const addrParts = [row.address, row.city, row.state, row.zip].map(cleanText).filter(Boolean);
      const name = cleanText(row.name);
      return buildChurch(
        'FRCNA',
        {
          name: /reformed/i.test(name) ? name : `${name} Free Reformed Church`,
          worship_address: addrParts.join(', '),
          latitude: row.latitude,
          longitude: row.longitude,
          phone: row.phone,
          email: row.email,
          website: pickChurchWebsite([row.website, row.url], { ignoreHosts: ['frcna.org'] }),
        },
        usedIds
      );
    });
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const payload = htmlFile ? JSON.parse(fs.readFileSync(htmlFile, 'utf8')) : await fetchJson(directoryUrl, { fetchImpl });
    const churches = parseFrcnaJson(payload);
    return { denomination: 'FRCNA', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'FRCNA', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
