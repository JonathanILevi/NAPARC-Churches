/**
 * Custom scraper for CanRC (Canadian Reformed Churches).
 * Source: canrc.org/churches (embedded `var churches = [...]` JSON + /churches/<slug> detail pages).
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText, mapConcurrent, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://canrc.org/churches';

export function parseCanrcListHtml(html) {
  const m = html.match(/var\s+churches\s*=\s*(\[[\s\S]*?\])\s*(?:;|\n|<\/script>)/);
  if (!m) return [];
  const list = JSON.parse(m[1]);
  const $ = cheerio.load(html);
  const classisBySlug = new Map();
  let currentClassis = '';
  $('a[href*="/churches/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    if (href.includes('/churches/classis/')) {
      currentClassis = cleanText($(el).text());
    } else if (currentClassis) {
      const slug = href.split('/churches/')[1]?.split(/[?#]/)[0];
      if (slug) classisBySlug.set(slug, currentClassis);
    }
  });
  return list.map((item) => ({
    name: cleanText(item.name),
    slug: item.slug,
    presbytery: classisBySlug.get(item.slug) || '',
    latitude: item.worship_latitude,
    longitude: item.worship_longitude,
    detailUrl: item.slug ? `https://canrc.org/churches/${item.slug}` : '',
  }));
}

export function parseCanrcDetailHtml(html, base = {}) {
  const $ = cheerio.load(html);
  const text = $('main, .content, body').first().text().replace(/\s+/g, ' ');
  const worshipMatch = text.match(/Worship Address:\s*(.+?)\s*(?:Mailing Address:|Clerk:|Bulletin Editor:|Email:|Ministers|$)/i);
  const mailingMatch = text.match(/Mailing Address:\s*(.+?)\s*(?:Clerk:|Bulletin Editor:|Email:|Ministers|$)/i);
  const emailMatch = text.match(/Email:\s*([^\s]+@[^\s]+)/i);
  const collectLinks = (selector) =>
    $(selector)
      .filter((_, a) => {
        if ($(a).closest('header, nav, footer').length) return false;
        const href = $(a).attr('href') || '';
        const label = cleanText($(a).text());
        if (/\/(?:news|ministers|assemblies|churches\/classis)\b/i.test(href)) return false;
        if (/watch live|sermon archive|livestream/i.test(label)) return false;
        return true;
      })
      .map((_, a) => $(a).attr('href'))
      .get();
  const candidates = [...collectLinks('.mt-2 a[href^="http"]'), ...collectLinks('a[href^="http"]')];
  const website = pickChurchWebsite(candidates, { ignoreExactHosts: ['canrc.org'] });
  return {
    ...base,
    worship_address: worshipMatch ? cleanText(worshipMatch[1]) : '',
    mailing_address: mailingMatch ? cleanText(mailingMatch[1]) : '',
    email: emailMatch ? emailMatch[1] : '',
    website,
  };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const html = htmlFile ? fs.readFileSync(htmlFile, 'utf8') : await fetchText(directoryUrl, { fetchImpl });
    const rows = parseCanrcListHtml(html);
    const enriched = htmlFile
      ? rows
      : await mapConcurrent(rows, 8, async (row) => {
          if (!row.detailUrl) return row;
          try {
            return parseCanrcDetailHtml(await fetchText(row.detailUrl, { fetchImpl }), row);
          } catch {
            return row;
          }
        });
    const usedIds = new Set();
    const churches = enriched.map((r) => buildChurch('CanRC', r, usedIds));
    return { denomination: 'CanRC', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'CanRC', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
