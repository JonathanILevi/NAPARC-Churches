/**
 * Canonical YAML/JSONL store, path resolution, normalization, and changelog rendering.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import YAML from 'yaml';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..', '..');

export const DEFAULT_DENOMINATIONS = [
  { acronym: 'PCA', name: 'Presbyterian Church in America', member_type: 'naparc', color_hex: '#000000', directory_url: 'https://www.pcaac.org/church-directory/', website: 'https://www.pcaac.org/' },
  { acronym: 'OPC', name: 'Orthodox Presbyterian Church', member_type: 'naparc', color_hex: '#F57C00', directory_url: 'https://www.opc.org/locator.html', website: 'https://www.opc.org/' },
  { acronym: 'ARPC', name: 'Associate Reformed Presbyterian Church', member_type: 'naparc', color_hex: '#0288D1', directory_url: 'https://arpchurch.org/find-a-church/', website: 'https://arpchurch.org/' },
  { acronym: 'KPCA', name: 'Korean Presbyterian Church in America (Kosin)', member_type: 'naparc', color_hex: '#0097A7', directory_url: 'https://www.kosinusa.org/_chboard/bbs/board.php?bo_table=m5_1', website: 'https://www.kosinusa.org/', notes: 'Official NAPARC member.' },
  { acronym: 'URCNA', name: 'United Reformed Churches in North America', member_type: 'naparc', color_hex: '#C2185B', directory_url: 'https://www.urcna.org/sysfiles/member/family/urcna_report.cfm?memberid=1651&public=1', website: 'https://www.urcna.org/' },
  { acronym: 'RPCNA', name: 'Reformed Presbyterian Church of North America', member_type: 'naparc', color_hex: '#7CB342', directory_url: 'https://www.reformedpresbyterian.org/congregations/list', website: 'https://www.reformedpresbyterian.org/' },
  { acronym: 'CanRC', name: 'Canadian and American Reformed Churches', member_type: 'naparc', color_hex: '#BDBDBD', directory_url: 'https://canrc.org/churches', website: 'https://canrc.org/' },
  { acronym: 'RCUS', name: 'Reformed Church in the United States', member_type: 'naparc', color_hex: '#FFEA00', directory_url: 'https://rcus.org/wp-json/wpgmza/v1/markers', website: 'https://rcus.org/' },
  { acronym: 'FRCNA', name: 'Free Reformed Churches of North America', member_type: 'naparc', color_hex: '#9C27B0', directory_url: 'https://frcna.org/api/churches/', website: 'https://frcna.org/' },
  { acronym: 'HRC', name: 'Heritage Reformed Congregations', member_type: 'naparc', color_hex: '#BA68C8', directory_url: 'https://heritagereformed.com/locations/', website: 'https://heritagereformed.com/' },
  { acronym: 'PresRC', name: 'Presbyterian Reformed Church', member_type: 'naparc', color_hex: '#795548', directory_url: 'https://www.presbyterianreformed.org/', website: 'https://www.presbyterianreformed.org/' },
  { acronym: 'ERQ', name: "L'Église Réformée du Québec (Reformed Church of Quebec)", member_type: 'naparc', color_hex: '#D32F2F', directory_url: 'https://erq.ca/eglises', website: 'https://erq.ca/', notes: 'Official NAPARC member.' },
  { acronym: 'KAPC', name: 'Korean American Presbyterian Church', member_type: 'naparc', color_hex: '#3949AB', directory_url: 'https://kapc.org/%eb%85%b8%ed%9a%8c-%ec%95%88%eb%82%b4/', website: 'https://kapc.org/', notes: 'Official NAPARC member.' },
];

export function getPaths(repoRoot) {
  const root = path.resolve(repoRoot || process.env.NAPARC_REPO_ROOT || DEFAULT_REPO_ROOT);
  const dataDir = path.join(root, 'data');
  const distDir = path.join(root, 'dist');
  const myMapsDir = path.join(distDir, 'google_my_maps');
  return {
    repoRoot: root,
    dataDir,
    churchesDir: path.join(dataDir, 'churches'),
    stagedDir: path.join(dataDir, 'staged'),
    denominationsFile: path.join(dataDir, 'denominations.yaml'),
    changelogJsonl: path.join(dataDir, 'changelog.jsonl'),
    changelogMd: path.join(root, 'CHANGELOG.md'),
    distDir,
    myMapsDir,
    myMapsTemplateKml: path.join(myMapsDir, 'layers_template.kml'),
    myMapsBatchDir: path.join(myMapsDir, 'kml_batches'),
    myMapsKmlDir: path.join(myMapsDir, 'kml'),
    myMapsCsvDir: path.join(myMapsDir, 'csv'),
    myMapsSkippedCsv: path.join(myMapsDir, 'skipped.csv'),
    myMapsGuide: path.join(myMapsDir, 'IMPORT_GUIDE.md'),
    fullCsv: path.join(distDir, 'naparc_churches_full.csv'),
    geojson: path.join(distDir, 'naparc_churches.geojson'),
  };
}

export const cleanText = (val) => (val == null ? '' : String(val).replace(/\s+/g, ' ').trim());

export const NO_MAPS_LISTING = 'No Maps Listing';
export const isNoMapsListing = (val) => cleanText(val || '') === NO_MAPS_LISTING;

export function normalizeUrl(url) {
  const val = cleanText(url);
  if (!val || ['none', 'n/a', 'na', '-'].includes(val.toLowerCase())) return '';
  return /^https?:\/\//i.test(val) ? val : `https://${val}`;
}

export function urlHost(url) {
  const norm = normalizeUrl(url);
  if (!norm) return '';
  try {
    return new URL(norm).hostname.toLowerCase().replace(/^www\./, '');
  } catch {
    return '';
  }
}

export function slugify(text) {
  return (
    String(text || '')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'church'
  );
}

export function extractCityStateHint(churchLabel = '', address = '') {
  const match = String(churchLabel).match(/\(([^)]+)\)\s*$/);
  if (match) return match[1];
  const parts = String(address || '').split(/[,\t]+/).map((p) => p.trim()).filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join(' ') : String(address || '');
}

export function makeChurchId(denom, name, cityStateHint = '', usedIds = null) {
  const parts = [slugify(denom), slugify(name)];
  const hintSlug = cityStateHint ? slugify(cityStateHint) : '';
  if (hintSlug && hintSlug !== 'church') parts.push(hintSlug);
  const base = parts.join('-').slice(0, 80).replace(/-+$/, '');
  if (!usedIds) return base;
  let candidate = base;
  let i = 2;
  while (usedIds.has(candidate)) {
    candidate = `${base}-${i++}`;
  }
  usedIds.add(candidate);
  return candidate;
}

export const bestAddress = (c) => cleanText(c.worship_address) || cleanText(c.mailing_address);
export const usingMailingFallback = (c) => !cleanText(c.worship_address) && Boolean(cleanText(c.mailing_address));

const denomFilename = (acronym) => `${acronym.trim().toLowerCase()}.yaml`;

function compactChurch(c) {
  const out = { id: c.id, name: c.name, denomination: c.denomination };
  if (c.presbytery) out.presbytery = c.presbytery;
  if (c.worship_address) out.worship_address = c.worship_address;
  if (c.mailing_address) out.mailing_address = c.mailing_address;
  if (c.latitude != null && c.longitude != null) {
    out.latitude = Number(Number(c.latitude).toFixed(6));
    out.longitude = Number(Number(c.longitude).toFixed(6));
  }
  if (c.phone) out.phone = c.phone;
  if (c.email) out.email = c.email;
  if (c.website) out.website = c.website;
  if (c.google_place_id) out.google_place_id = c.google_place_id;
  if (c.google_maps_url) out.google_maps_url = c.google_maps_url;
  out.status = c.status || 'active';
  if (c.source) out.source = c.source;
  if (c.last_verified) out.last_verified = c.last_verified;
  if (c.notes) out.notes = c.notes;
  return out;
}

const dumpYaml = (obj) => YAML.stringify(obj, { lineWidth: 120 });

export function ensureDenominations(repoRoot) {
  const paths = getPaths(repoRoot);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  if (!fs.existsSync(paths.denominationsFile)) {
    const header =
      '# Canonical NAPARC and affiliated denomination registry.\n' +
      '# Edit colors (#RRGGBB) or directory_url values here as needed.\n\n';
    fs.writeFileSync(paths.denominationsFile, header + dumpYaml({ denominations: DEFAULT_DENOMINATIONS }), 'utf8');
    return structuredClone(DEFAULT_DENOMINATIONS);
  }
  const parsed = YAML.parse(fs.readFileSync(paths.denominationsFile, 'utf8')) || {};
  return parsed.denominations || [];
}

export function getDenominationMap(repoRoot) {
  return Object.fromEntries(ensureDenominations(repoRoot).map((d) => [d.acronym, d]));
}

export function loadChurches(denom = null, repoRoot = undefined) {
  const paths = getPaths(repoRoot);
  if (!fs.existsSync(paths.churchesDir)) return [];
  const files = denom
    ? [path.join(paths.churchesDir, denomFilename(denom))].filter((f) => fs.existsSync(f))
    : fs.readdirSync(paths.churchesDir).filter((f) => f.endsWith('.yaml')).sort().map((f) => path.join(paths.churchesDir, f));

  const churches = [];
  for (const file of files) {
    const parsed = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
    for (const item of parsed.churches || []) {
      churches.push({ status: 'active', source: 'manual', ...item });
    }
  }
  return churches;
}

export function saveChurches(denom, churches, repoRoot = undefined, comment = '') {
  const paths = getPaths(repoRoot);
  fs.mkdirSync(paths.churchesDir, { recursive: true });
  const sorted = [...churches].sort((a, b) => a.id.localeCompare(b.id));
  const payload = { denomination: denom, churches: sorted.map(compactChurch) };
  let header = `# ${denom} congregations (${sorted.length} total)\n`;
  if (comment) header += `# ${comment}\n`;
  const outPath = path.join(paths.churchesDir, denomFilename(denom));
  fs.writeFileSync(outPath, `${header}\n${dumpYaml(payload)}`, 'utf8');
  return outPath;
}

export function loadStaged(denom = null, repoRoot = undefined) {
  const paths = getPaths(repoRoot);
  if (!fs.existsSync(paths.stagedDir)) return [];
  const files = denom
    ? [path.join(paths.stagedDir, denomFilename(denom))].filter((f) => fs.existsSync(f))
    : fs.readdirSync(paths.stagedDir).filter((f) => f.endsWith('.yaml')).sort().map((f) => path.join(paths.stagedDir, f));

  const changes = [];
  for (const file of files) {
    const parsed = YAML.parse(fs.readFileSync(file, 'utf8')) || {};
    for (const ch of parsed.changes || []) changes.push(ch);
  }
  return changes;
}

export function saveStaged(denom, changes, repoRoot = undefined) {
  const paths = getPaths(repoRoot);
  const target = path.join(paths.stagedDir, denomFilename(denom));
  if (!changes.length) {
    if (fs.existsSync(target)) fs.unlinkSync(target);
    return null;
  }
  fs.mkdirSync(paths.stagedDir, { recursive: true });
  fs.writeFileSync(target, dumpYaml({ denomination: denom, changes }), 'utf8');
  return target;
}

export function appendEvents(events, repoRoot) {
  if (!events?.length) return null;
  const paths = getPaths(repoRoot);
  fs.mkdirSync(paths.dataDir, { recursive: true });
  const lines = events.map((ev) => JSON.stringify(ev)).join('\n') + '\n';
  fs.appendFileSync(paths.changelogJsonl, lines, 'utf8');
  renderChangelogMd(repoRoot);
  return paths.changelogJsonl;
}

export function inferEventCommand(ev) {
  if (ev?.command) return ev.command;
  if (ev?.source === 'geocoder') return 'geocode';
  if (ev?.source === 'google_places') return 'places';
  if (ev?.source?.startsWith('directory_sync:')) return 'sync';
  if (ev?.source === 'website_check' || ev?.source === 'website_checker') return 'check-websites';
  if (ev?.source === 'website_scrape') return 'verify-addresses';
  if (ev?.action === 'import') return 'import';
  return ev?.source || 'manual';
}

export function readEvents({ limit = null, denom = null, repoRoot = undefined } = {}) {
  const { changelogJsonl } = getPaths(repoRoot);
  if (!fs.existsSync(changelogJsonl)) return [];
  const target = denom ? denom.toUpperCase() : null;
  const events = fs
    .readFileSync(changelogJsonl, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((ev) => !target || ev.denomination?.toUpperCase() === target || (Array.isArray(ev.denominations) && ev.denominations.some((d) => d.toUpperCase() === target)))
    .reverse();
  return limit != null ? events.slice(0, limit) : events;
}

export function compactChangelog({ threshold = 10, dryRun = false, repoRoot = undefined } = {}) {
  const paths = getPaths(repoRoot);
  if (!fs.existsSync(paths.changelogJsonl)) {
    return { beforeCount: 0, afterCount: 0, groupsCompacted: 0, summaries: [] };
  }
  const raw = fs
    .readFileSync(paths.changelogJsonl, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l));

  const groups = new Map();
  for (const ev of raw) {
    const dateStr = String(ev.timestamp || '').slice(0, 10);
    const command = inferEventCommand(ev);
    const key = `${dateStr}|${command}|${ev.action}`;
    if (!groups.has(key)) groups.set(key, { dateStr, command, action: ev.action, events: [] });
    groups.get(key).events.push(ev);
  }

  const nextEvents = [];
  const summaries = [];
  for (const group of groups.values()) {
    if (group.events.length <= threshold) {
      nextEvents.push(...group.events);
      continue;
    }

    const denomSet = new Set();
    const fieldSet = new Set();
    let eventCount = 0;
    for (const ev of group.events) {
      eventCount += ev.event_count || 1;
      if (Array.isArray(ev.denominations)) {
        for (const d of ev.denominations) if (d && d !== 'ALL') denomSet.add(d);
      } else if (ev.denomination && ev.denomination !== 'ALL') {
        denomSet.add(ev.denomination);
      }
      for (const d of ev.diffs || []) if (d.field) fieldSet.add(d.field);
      for (const f of ev.fields_touched || []) if (f) fieldSet.add(f);
    }
    if (group.command === 'geocode' && !fieldSet.size) {
      fieldSet.add('latitude');
      fieldSet.add('longitude');
    }

    const denoms = [...denomSet].sort();
    const fields = [...fieldSet].sort();
    const summaryText =
      `Compacted ${eventCount} ${group.action} change(s) via ${group.command}` +
      (denoms.length ? ` across ${denoms.length} denomination(s) (${denoms.join(', ')})` : '') +
      (fields.length ? `; fields: ${fields.join(', ')}` : '');

    const summaryEvent = {
      timestamp: group.events.at(-1).timestamp,
      action: group.action,
      command: group.command,
      denomination: denoms.length === 1 ? denoms[0] : 'ALL',
      denominations: denoms,
      fields_touched: fields,
      event_count: eventCount,
      compacted: true,
      source: `changelog_compact:${group.command}`,
      summary: summaryText,
    };
    nextEvents.push(summaryEvent);
    summaries.push({
      Date: group.dateStr,
      Command: group.command,
      Action: group.action,
      Events: eventCount,
      Denominations: denoms.join(', '),
      Fields: fields.join(', ') || '-',
    });
  }

  if (!dryRun && summaries.length > 0) {
    fs.writeFileSync(paths.changelogJsonl, nextEvents.map((ev) => JSON.stringify(ev)).join('\n') + (nextEvents.length ? '\n' : ''), 'utf8');
    renderChangelogMd(repoRoot);
  }

  return {
    beforeCount: raw.length,
    afterCount: nextEvents.length,
    groupsCompacted: summaries.length,
    summaries,
  };
}

export function renderChangelogMd(repoRoot) {
  const paths = getPaths(repoRoot);
  const events = readEvents({ repoRoot });
  const lines = ['# NAPARC Churches Directory Changelog', '', 'Generated automatically from `data/changelog.jsonl`.', ''];
  if (!events.length) {
    lines.push('_No changes recorded yet._', '');
    fs.writeFileSync(paths.changelogMd, lines.join('\n'), 'utf8');
    return paths.changelogMd;
  }

  const byDate = new Map();
  for (const ev of events) {
    const dateStr = ev.timestamp.slice(0, 10);
    if (!byDate.has(dateStr)) byDate.set(dateStr, new Map());
    const section = ev.denomination === 'ALL' ? 'Summary' : ev.denomination;
    const byDenom = byDate.get(dateStr);
    if (!byDenom.has(section)) byDenom.set(section, []);
    byDenom.get(section).push(ev);
  }

  for (const dateStr of [...byDate.keys()].sort().reverse()) {
    lines.push(`## ${dateStr}`, '');
    const byDenom = byDate.get(dateStr);
    const sections = [...byDenom.keys()].sort((a, b) => (a === 'Summary' ? -1 : b === 'Summary' ? 1 : a.localeCompare(b)));
    for (const denom of sections) {
      lines.push(`### ${denom}`, '');
      for (const ev of byDenom.get(denom)) {
        const cmd = inferEventCommand(ev);
        const summary = ev.summary ? ` — ${ev.summary}` : '';
        if (ev.compacted) {
          lines.push(`- **${ev.action.toUpperCase()}** (\`${cmd}\`)${summary}`);
        } else {
          const subject = ev.church_name || ev.church_id || denom;
          lines.push(`- **${ev.action.toUpperCase()}** (\`${cmd}\`) \`${subject}\`${summary}`);
          for (const d of ev.diffs || []) {
            lines.push(`  - \`${d.field}\`: \`${d.old || '(empty)'}\` → \`${d.new || '(empty)'}\``);
          }
        }
      }
      lines.push('');
    }
  }
  fs.writeFileSync(paths.changelogMd, lines.join('\n'), 'utf8');
  return paths.changelogMd;
}
