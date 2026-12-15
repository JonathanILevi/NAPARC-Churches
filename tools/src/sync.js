/**
 * Diff staging, review application, concurrent website checker, and scraper entry points.
 */

import crypto from 'node:crypto';
import { compareAddresses, preserveMeetingPrefix } from './address.js';
import {
  SCRAPERS,
  resolveDenomAcronym,
  scrapeDirectory,
} from './scrapers/index.js';
import {
  appendEvents,
  bestAddress,
  cleanText,
  extractCityStateHint,
  inferEventCommand,
  loadChurches,
  loadStaged,
  makeChurchId,
  normalizeUrl,
  saveChurches,
  saveStaged,
  slugify,
  urlHost,
} from './store.js';

export { SCRAPERS, resolveDenomAcronym, scrapeDirectory };

const DIFF_FIELDS = ['name', 'presbytery', 'worship_address', 'mailing_address', 'phone', 'email', 'website', 'latitude', 'longitude'];
const matchKey = (c) => `${slugify(c.name)}|${slugify(extractCityStateHint('', bestAddress(c)))}`;

export function computeStagedChanges(denom, existing, fetched, { source = 'directory_sync', includeRemovals = true } = {}) {
  const byId = new Map(existing.map((c) => [c.id, c]));
  const byNameLoc = new Map(existing.map((c) => [matchKey(c), c]));
  const byHost = new Map(existing.filter((c) => urlHost(c.website)).map((c) => [urlHost(c.website), c]));
  const usedIds = new Set(existing.map((c) => c.id));
  const matchedIds = new Set();
  const staged = [];
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  for (const incoming of fetched) {
    const match = byId.get(incoming.id) || byNameLoc.get(matchKey(incoming)) || byHost.get(urlHost(incoming.website));
    if (!match) {
      const newId = incoming.id && !usedIds.has(incoming.id)
        ? (usedIds.add(incoming.id), incoming.id)
        : makeChurchId(denom, incoming.name, extractCityStateHint('', bestAddress(incoming)), usedIds);
      const proposed = { ...incoming, id: newId, denomination: denom, source, last_verified: today };
      const diffs = DIFF_FIELDS.filter((f) => proposed[f] != null && proposed[f] !== '').map((f) => ({ field: f, old: null, new: proposed[f] }));
      staged.push({ change_id: crypto.randomUUID().slice(0, 10), denomination: denom, church_id: newId, action: 'add', church_name: proposed.name, diffs, proposed, source, created_at: now });
      continue;
    }

    matchedIds.add(match.id);
    const diffs = [];
    for (const f of DIFF_FIELDS) {
      const oldV = match[f] ?? null;
      let newV = incoming[f] ?? null;
      if (newV == null || newV === '') continue;
      if (f === 'worship_address' && oldV) {
        newV = preserveMeetingPrefix(oldV, newV);
        if (cleanText(oldV) === cleanText(newV)) continue;
      }
      if (typeof oldV === 'number' && typeof newV === 'number' && Math.abs(oldV - newV) < 1e-5) continue;
      if (oldV !== newV) diffs.push({ field: f, old: oldV, new: newV });
    }
    const worshipDiff = diffs.find((d) => d.field === 'worship_address');
    const addrChanged = Boolean(
      (worshipDiff && !compareAddresses(worshipDiff.old || '', worshipDiff.new || '').samePhysicalAddress) ||
      diffs.some((d) => d.field === 'mailing_address' && !match.worship_address && !incoming.worship_address)
    );
    const incomingHasCoords = incoming.latitude != null && incoming.longitude != null;
    if (addrChanged && !incomingHasCoords) {
      for (const coordField of ['latitude', 'longitude']) {
        if (match[coordField] != null) {
          diffs.push({ field: coordField, old: match[coordField], new: null });
        }
      }
    }
    if (diffs.length) {
      const patch = Object.fromEntries(diffs.map((d) => [d.field, d.new]));
      staged.push({
        change_id: crypto.randomUUID().slice(0, 10),
        denomination: denom,
        church_id: match.id,
        action: 'update',
        church_name: match.name,
        diffs,
        proposed: { ...match, ...patch, source, last_verified: today },
        source,
        created_at: now,
      });
    }
  }

  if (includeRemovals && fetched.length) {
    for (const oldC of existing) {
      if (!matchedIds.has(oldC.id) && (oldC.status || 'active') === 'active') {
        staged.push({
          change_id: crypto.randomUUID().slice(0, 10),
          denomination: denom,
          church_id: oldC.id,
          action: 'remove',
          church_name: oldC.name,
          diffs: [{ field: 'status', old: oldC.status || 'active', new: 'closed' }],
          proposed: { ...oldC, status: 'closed', last_verified: today },
          source,
          created_at: now,
          note: 'Not found in latest directory sync',
        });
      }
    }
  }
  return staged;
}

export function applyStagedChanges(denom, changeIds = null, repoRoot = undefined, command = null) {
  const staged = loadStaged(denom, repoRoot);
  if (!staged.length) return 0;
  const byId = new Map(loadChurches(denom, repoRoot).map((c) => [c.id, c]));
  const remaining = [];
  const events = [];
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');

  for (const ch of staged) {
    if (changeIds && !changeIds.has(ch.change_id)) {
      remaining.push(ch);
      continue;
    }
    if ((ch.action === 'add' || ch.action === 'update') && ch.proposed) {
      byId.set(ch.church_id, ch.proposed);
    } else if (ch.action === 'remove') {
      byId.delete(ch.church_id);
    }
    events.push({
      timestamp: now,
      action: ch.action,
      command: command || inferEventCommand({ source: ch.source, action: ch.action }),
      denomination: denom,
      church_id: ch.church_id,
      church_name: ch.church_name,
      diffs: ch.diffs,
      source: ch.source,
      summary: ch.note || (ch.action === 'add' ? 'Added congregation' : ch.action === 'remove' ? 'Removed congregation' : `Updated ${ch.diffs.length} field(s)`),
    });
  }
  if (events.length) {
    saveChurches(denom, [...byId.values()], repoRoot);
    saveStaged(denom, remaining, repoRoot);
    appendEvents(events, repoRoot);
  }
  return events.length;
}

export function rejectStagedChanges(denom, changeIds, repoRoot = undefined) {
  const staged = loadStaged(denom, repoRoot);
  const remaining = staged.filter((ch) => !changeIds.has(ch.change_id));
  saveStaged(denom, remaining, repoRoot);
  return staged.length - remaining.length;
}

function urlsEquivalent(a, b) {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    return ua.protocol === ub.protocol && ua.hostname.toLowerCase() === ub.hostname.toLowerCase() && (ua.pathname.replace(/\/+$/, '') || '/') === (ub.pathname.replace(/\/+$/, '') || '/');
  } catch {
    return a === b;
  }
}

export async function checkWebsites(churches, { concurrency = 15, timeoutMs = 10000, fetchImpl = fetch, onProgress = null } = {}) {
  const results = new Array(churches.length);
  let cursor = 0;

  async function worker() {
    while (cursor < churches.length) {
      const idx = cursor++;
      const church = churches[idx];
      const url = normalizeUrl(church.website);
      if (!url) {
        results[idx] = { church_id: church.id, denomination: church.denomination, church_name: church.name, url: '', outcome: 'missing' };
      } else {
        try {
          const opts = (method) => ({ method, redirect: 'follow', signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'NAPARC-Churches-LinkChecker/0.1' } });
          let res = await fetchImpl(url, opts('HEAD'));
          if ([403, 405, 501].includes(res.status)) res = await fetchImpl(url, opts('GET'));
          const finalUrl = res.url || url;
          const outcome = res.status >= 400 ? 'broken' : !urlsEquivalent(url, finalUrl) ? 'redirect' : 'ok';
          results[idx] = { church_id: church.id, denomination: church.denomination, church_name: church.name, url, status_code: res.status, final_url: finalUrl, outcome };
        } catch (err) {
          results[idx] = { church_id: church.id, denomination: church.denomination, church_name: church.name, url, outcome: 'error', error: err.message };
        }
      }
      onProgress?.(results[idx]);
    }
  }

  await Promise.all(Array.from({ length: Math.min(Math.max(1, concurrency), churches.length || 1) }, worker));
  return results;
}

export function stageRedirectFixes(results, churches) {
  const byId = new Map(churches.map((c) => [c.id, c]));
  const grouped = {};
  const today = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
  for (const res of results) {
    if (res.outcome !== 'redirect' || !res.final_url) continue;
    const church = byId.get(res.church_id);
    if (!church) continue;
    (grouped[church.denomination] ||= []).push({
      change_id: crypto.randomUUID().slice(0, 10),
      denomination: church.denomination,
      church_id: church.id,
      action: 'update',
      church_name: church.name,
      diffs: [{ field: 'website', old: church.website || '', new: res.final_url }],
      proposed: { ...church, website: res.final_url, source: 'website_check', last_verified: today },
      source: 'website_check',
      created_at: now,
      note: `Redirected (${res.status_code}) to ${res.final_url}`,
    });
  }
  return grouped;
}
