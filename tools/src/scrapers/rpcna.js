/**
 * Custom scraper for RPCNA (Reformed Presbyterian Church of North America).
 * Source: reformedpresbyterian.org/congregations/list HTML table + EE email decoding + detail pages.
 */

import fs from 'node:fs';
import * as cheerio from 'cheerio';
import { cleanText } from '../store.js';
import { buildChurch, fetchText, mapConcurrent, pickChurchWebsite } from './helpers.js';

export const directoryUrl = 'https://www.reformedpresbyterian.org/congregations/list';

function decodeEeEmail(scriptText) {
  const arrMatch = scriptText.match(/l\s*=\s*\[([^\]]+)\]/);
  if (!arrMatch) return '';
  const tokens = [...arrMatch[1].matchAll(/'([^']*)'/g)].map((m) => m[1]);
  const decoded = tokens
    .reverse()
    .map((tok) => {
      const trimmed = tok.trim();
      return /^\d+$/.test(trimmed) ? String.fromCharCode(Number(trimmed)) : tok;
    })
    .join('');
  return (decoded.match(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/) || [])[0] || '';
}

export function parseRpcnaListHtml(html) {
  const $ = cheerio.load(html);
  const rows = [];
  $('table.table tbody tr').each((_, tr) => {
    const tds = $(tr).find('td');
    if (tds.length < 2) return;
    const linkEl = $(tds[0]).find('a[href]').first();
    const name = cleanText(linkEl.text() || $(tds[0]).text());
    if (!name) return;
    const href = linkEl.attr('href') || '';
    const cityState = cleanText($(tds[1]).text());
    const contactHtml = $(tds[2]).html() || '';
    const contactText = cleanText($(tds[2]).text());
    const phone = (contactText.match(/(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}/) || [])[0] || '';
    const email = decodeEeEmail(contactHtml);
    rows.push({
      name,
      cityState,
      phone,
      email,
      detailUrl: href ? new URL(href, 'https://www.reformedpresbyterian.org').href : '',
    });
  });
  return rows;
}

function parseRpcnaDetailHtml(html, baseRow) {
  const $ = cheerio.load(html);
  const crumbs = $('.breadcrumb a, nav[aria-label="breadcrumb"] a').map((_, a) => cleanText($(a).text())).get();
  const presbytery = crumbs.find((c) => c && !/home|congregations/i.test(c)) || '';
  const $scope = $('main, .content').first();
  const root = $scope.length ? $scope : $.root();
  const text = root.text();
  const explicitLinks = root.find('a[href^="http"]').filter((_, a) => /Website:/i.test($(a).parent().text())).map((_, a) => $(a).attr('href')).get();
  const regexMatch = (text.match(/Website:\s*([A-Za-z0-9.-]+\.[A-Za-z]{2,}[^\s]*)/i) || [])[1] || '';
  const website = pickChurchWebsite([...explicitLinks, regexMatch], { ignoreHosts: ['reformedpresbyterian.org'] });
  const email = decodeEeEmail(html) || baseRow.email;
  const addrMatch = text.match(/(\d{1,6}\s+[A-Za-z0-9.\s'#-]+,\s*[A-Za-z.\s-]+,\s*[A-Z]{2}\s+\d{5}(?:-\d{4})?)/);
  return {
    ...baseRow,
    presbytery,
    worship_address: addrMatch ? cleanText(addrMatch[1]) : baseRow.cityState,
    website,
    email,
  };
}

export async function scrape({ htmlFile = null, fetchImpl = fetch } = {}) {
  try {
    const listHtml = htmlFile ? fs.readFileSync(htmlFile, 'utf8') : await fetchText(directoryUrl, { fetchImpl });
    const rows = parseRpcnaListHtml(listHtml);
    const enriched = htmlFile
      ? rows.map((r) => ({ ...r, worship_address: r.cityState }))
      : await mapConcurrent(rows, 10, async (row) => {
          if (!row.detailUrl) return { ...row, worship_address: row.cityState };
          try {
            return parseRpcnaDetailHtml(await fetchText(row.detailUrl, { fetchImpl }), row);
          } catch {
            return { ...row, worship_address: row.cityState };
          }
        });

    const usedIds = new Set();
    const churches = enriched.map((r) => buildChurch('RPCNA', r, usedIds));
    return { denomination: 'RPCNA', directoryUrl, churches, warnings: [], error: null };
  } catch (err) {
    return { denomination: 'RPCNA', directoryUrl, churches: [], warnings: [], error: err.message };
  }
}
