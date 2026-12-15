/**
 * Custom scraper for OPC (Orthodox Presbyterian Church).
 * Source: opc.org/locator.html queried per presbytery (POST search_go=Y&presbytery_id=<id>),
 * extracting AddPointQ(...) calls from the returned Google Maps script.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText, mapConcurrent, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://www.opc.org/locator.html';

export function parseOpcPoints(html, presbytery = '', usedIds = new Set()) {
  const churches = [];
  const pointRe = /AddPointQ\('([^']*)','([^']*)','((?:\\'|[^'])*)','((?:\\'|[^'])*)'/g;

  for (const m of html.matchAll(pointRe)) {
    const [, lat, lng, rawAddr, rawPopup] = m;
    const popupHtml = rawPopup.replace(/\\'/g, "'").replace(/\\"/g, '"');
    const $ = cheerio.load(popupHtml);
    const shortName = cleanText($('h5').first().text());
    if (!shortName) continue;
    const name = /orthodox presbyterian|opc/i.test(shortName)
      ? shortName
      : `${shortName} Orthodox Presbyterian Church`;

    const sections = {};
    $('h6').each((_, h6) => {
      const label = cleanText($(h6).text()).toLowerCase();
      sections[label] = $(h6).next('p').html() || '';
    });

    const meetingHtml = sections['meeting at'] || '';
    const worship_address = meetingHtml
      ? cleanText(cheerio.load(meetingHtml.replace(/<br\s*\/?>/gi, ', ')).text().replace(/\(at [^)]+\)/gi, ''))
      : cleanText(rawAddr.replace(/\\'/g, "'"));

    const contactText = sections.contact ? cheerio.load(sections.contact.replace(/<br\s*\/?>/gi, '\n')).text() : '';
    const phone = (contactText.match(/Phone:\s*([^\n\r]+)/i) || [])[1] || '';
    const email = (contactText.match(/Email:\s*([^\s\n\r]+@[^\s\n\r]+)/i) || [])[1] || '';
    const links = $('a[href^="http"]').map((_, el) => $(el).attr('href')).get();
    const website = pickChurchWebsite(links, { ignoreHosts: ['opc.org'] });

    churches.push(
      buildChurch(
        'OPC',
        { name, presbytery, worship_address, latitude: lat, longitude: lng, phone, email, website },
        usedIds
      )
    );
  }
  return churches;
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    if (htmlFile) {
      const churches = parseOpcPoints(fs.readFileSync(htmlFile, 'utf8'));
      return { denomination: 'OPC', directoryUrl, churches, warnings: [], error: null };
    }

    const landingHtml = await fetchText(directoryUrl, { fetchImpl });
    const $ = cheerio.load(landingHtml);
    const presbyteries = $('select[name="presbytery_id"] option')
      .map((_, opt) => ({ id: $(opt).attr('value')?.trim(), name: cleanText($(opt).text()) }))
      .get()
      .filter((p) => p.id);

    const usedIds = new Set();
    const batches = await mapConcurrent(presbyteries, 6, async (presb) => {
      const html = await fetchText(directoryUrl, {
        fetchImpl,
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: `search_go=Y&presbytery_id=${encodeURIComponent(presb.id)}`,
      });
      return parseOpcPoints(html, presb.name, usedIds);
    });

    const deduped = [];
    const seen = new Set();
    for (const church of batches.flat()) {
      const key = `${church.name}|${church.latitude}|${church.longitude}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deduped.push(church);
    }
    return { denomination: 'OPC', directoryUrl, churches: deduped, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'OPC', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
