/**
 * Google My Maps layer partitioning and KML, CSV, GeoJSON, and guide exporters.
 */

import fs from 'node:fs';
import path from 'node:path';
import { stripMeetingPrefix } from './address.js';
import {
  bestAddress,
  ensureDenominations,
  getDenominationMap,
  getPaths,
  isNoMapsListing,
  loadChurches,
  usingMailingFallback,
} from './store.js';

export const MY_MAPS_LIMITS = {
  layers: 10,
  rowsPerLayer: 2000,
  safeLayerSize: 1800,
  features: 10000,
  cells: 20000,
};

export const MY_MAPS_COLUMNS = ['Name', 'Denomination', 'Address', 'Website', 'Details', 'Maps'];
const FULL_CSV_COLUMNS = [
  'id', 'name', 'denomination', 'presbytery', 'worship_address', 'mailing_address',
  'latitude', 'longitude', 'phone', 'email', 'website', 'google_maps_url', 'status', 'source', 'last_verified', 'notes',
];
const PIN_ICON_URL = 'https://www.gstatic.com/mapspro/images/stock/503-wht-blank_maps.png';

const escXml = (s) =>
  String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const csvCell = (val) => {
  const s = String(val ?? '');
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};

const PO_BOX_START_RE = /^(?:p\.?\s*o\.?\s*box|post\s+office\s+box|box\s+\d+)\b/i;
const INLINE_PO_BOX_RE = /,?\s*\b(?:(?:p\.?\s*o\.?\s*|post\s+office\s+)box\s+[a-z0-9-]+|box\s+\d+[a-z0-9-]*)\b\s*(?:,\s*)?/gi;
const PLACEHOLDER_ADDR_RE = /^(?:tbd|n\/a|na|none|unknown|virtual|online|-+)$/i;

export function sanitizeMapAddress(raw) {
  let addr = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const initialStreet = stripMeetingPrefix(addr);
  if (!addr || !initialStreet || PLACEHOLDER_ADDR_RE.test(initialStreet) || PO_BOX_START_RE.test(initialStreet)) return '';
  addr = addr.replace(/\b0\s+0\s+(\d{3})\b/g, '00$1').replace(/\b0\s+(\d{4})\b/g, '0$1');
  addr = addr.replace(INLINE_PO_BOX_RE, ', ');
  addr = addr.replace(/\s*,\s*(?:,\s*)+/g, ', ').replace(/^,\s*|,\s*$/g, '').replace(/\s+/g, ' ').trim();
  const streetOnly = stripMeetingPrefix(addr);
  if (!streetOnly || PLACEHOLDER_ADDR_RE.test(streetOnly) || PO_BOX_START_RE.test(streetOnly)) return '';
  return addr;
}

export function resolveMapLocation(c) {
  const hasCoords = c.latitude != null && c.longitude != null;
  const cleanWorship = sanitizeMapAddress(c.worship_address);
  const cleanMailing = sanitizeMapAddress(c.mailing_address);
  const address = cleanWorship || cleanMailing || (hasCoords ? bestAddress(c) : '');
  if (hasCoords) return { mappable: true, hasCoords: true, address, reason: '' };
  if (address) return { mappable: true, hasCoords: false, address, reason: '' };
  const raw = bestAddress(c);
  const reason = raw && PO_BOX_START_RE.test(raw) ? 'po_box_only' : 'missing_address';
  return { mappable: false, hasCoords: false, address: '', reason };
}

export function filterMappableChurches(churches, { includeAddressOnly = true } = {}) {
  const mappable = [];
  const skipped = [];
  let addressOnlyCount = 0;
  for (const c of churches) {
    if (c.status === 'closed') continue;
    const loc = resolveMapLocation(c);
    if (loc.mappable && !loc.hasCoords) {
      addressOnlyCount += 1;
      if (!includeAddressOnly) {
        skipped.push({ church: c, reason: 'missing_coordinates', raw_address: loc.address });
        continue;
      }
    }
    if (loc.mappable) {
      mappable.push({ ...c, _mapAddress: loc.address });
    } else {
      skipped.push({ church: c, reason: loc.reason, raw_address: bestAddress(c) });
    }
  }
  return { mappable, skipped, addressOnlyCount };
}

export function hexToKmlColor(colorHex = '#1976D2', alpha = 'ff') {
  const clean = String(colorHex).trim().replace(/^#/, '');
  const hex = /^[0-9a-fA-F]{6}$/.test(clean) ? clean : '1976D2';
  return `${alpha.toLowerCase()}${hex.slice(4, 6).toLowerCase()}${hex.slice(2, 4).toLowerCase()}${hex.slice(0, 2).toLowerCase()}`;
}

const AFFINITY_PAIRS = [
  ['FRCNA', 'HRC'],
  ['KAPC', 'KPCA'],
  ['PresRC', 'ERQ'],
];

const LAYER_DISPLAY_NAMES = {
  CanRC: 'CanRC / AmerRC',
};

function displayDenomAcronym(c) {
  return c.denomination === 'CanRC' && /american reformed/i.test(c.name || '') ? 'AmerRC' : c.denomination;
}

function mergeTwoLayers(a, b) {
  return {
    name: `${a.name} / ${b.name}`,
    slug: `${a.slug}_${b.slug}`,
    denoms: [...a.denoms, ...b.denoms],
    churches: [...a.churches, ...b.churches].sort(
      (x, y) => x.denomination.localeCompare(y.denomination) || x.name.localeCompare(y.name) || x.id.localeCompare(y.id)
    ),
  };
}

export function partitionLayers(
  churches,
  { maxLayers = MY_MAPS_LIMITS.layers, maxPerLayer = MY_MAPS_LIMITS.rowsPerLayer } = {}
) {
  const byDenom = new Map();
  for (const c of churches) {
    if (c.status === 'closed') continue;
    if (!byDenom.has(c.denomination)) byDenom.set(c.denomination, []);
    byDenom.get(c.denomination).push(c);
  }

  const chunk = (list) => {
    const n = Math.ceil(list.length / maxPerLayer);
    const size = Math.ceil(list.length / n);
    return Array.from({ length: n }, (_, i) => list.slice(i * size, (i + 1) * size));
  };

  const layers = [];
  for (const denom of [...byDenom.keys()].sort()) {
    const displayName = LAYER_DISPLAY_NAMES[denom] || denom;
    const group = byDenom.get(denom).sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
    if (group.length > maxPerLayer) {
      chunk(group).forEach((part, idx) => {
        const first = (part[0].name[0] || 'A').toUpperCase();
        const last = (part.at(-1).name[0] || 'Z').toUpperCase();
        layers.push({
          name: `${displayName} (${first}-${last})`,
          slug: `${denom.toLowerCase()}_part${idx + 1}`,
          denoms: [denom],
          churches: part,
        });
      });
    } else {
      layers.push({ name: displayName, slug: denom.toLowerCase(), denoms: [denom], churches: group });
    }
  }

  // 1. Merge natural affinity pairs only if needed to fit within maxLayers
  for (const [d1, d2] of AFFINITY_PAIRS) {
    if (layers.length <= maxLayers) break;
    const i1 = layers.findIndex((l) => l.denoms.length === 1 && l.denoms[0] === d1);
    const i2 = layers.findIndex((l) => l.denoms.length === 1 && l.denoms[0] === d2);
    if (i1 !== -1 && i2 !== -1 && layers[i1].churches.length + layers[i2].churches.length <= maxPerLayer) {
      const merged = mergeTwoLayers(layers[i1], layers[i2]);
      const hi = Math.max(i1, i2);
      const lo = Math.min(i1, i2);
      layers.splice(hi, 1);
      layers.splice(lo, 1, merged);
    }
  }

  // 2. If still over maxLayers, merge the two smallest compatible layers until <= maxLayers
  while (layers.length > maxLayers) {
    const bySize = layers
      .map((l, idx) => ({ idx, size: l.churches.length }))
      .sort((a, b) => a.size - b.size);
    let pair = null;
    for (let i = 0; i < bySize.length && !pair; i++) {
      for (let j = i + 1; j < bySize.length; j++) {
        if (bySize[i].size + bySize[j].size <= maxPerLayer) {
          pair = [bySize[i].idx, bySize[j].idx];
          break;
        }
      }
    }
    if (!pair) break;
    const [lo, hi] = pair[0] < pair[1] ? pair : [pair[1], pair[0]];
    const merged = mergeTwoLayers(layers[lo], layers[hi]);
    layers.splice(hi, 1);
    layers.splice(lo, 1, merged);
  }

  return layers
    .sort((a, b) => b.churches.length - a.churches.length || a.name.localeCompare(b.name))
    .map(({ name, slug, churches: list }) => ({ name, slug, churches: list }));
}

function formatDetails(c) {
  const parts = [];
  if (c.presbytery) parts.push(`Presbytery/Classis: ${c.presbytery}`);
  if (usingMailingFallback(c)) parts.push('Note: Mailing address shown (no worship address listed)');
  if (c.phone) parts.push(`Phone: ${c.phone}`);
  if (c.email) parts.push(`Email: ${c.email}`);
  return parts.join(' | ');
}

export function validateDirectory(repoRoot = undefined) {
  ensureDenominations(repoRoot);
  const churches = loadChurches(null, repoRoot);
  const errors = [];
  const warnings = [];
  if (!churches.length) errors.push('No churches loaded in data/churches/. Run sync first.');

  const counts = new Map();
  for (const c of churches) counts.set(c.id, (counts.get(c.id) || 0) + 1);
  const dupes = [...counts.entries()].filter(([, n]) => n > 1).map(([id]) => id);
  if (dupes.length) errors.push(`Duplicate church IDs: ${dupes.slice(0, 10).join(', ')}`);

  const { mappable, skipped } = filterMappableChurches(churches);
  if (skipped.length) {
    const poBoxCount = skipped.filter((s) => s.reason === 'po_box_only').length;
    const missingCount = skipped.length - poBoxCount;
    warnings.push(
      `${skipped.length} church(es) have unmappable addresses (${missingCount} missing, ${poBoxCount} PO-Box-only) and will be excluded from Google My Maps exports.`
    );
  }
  const mailOnly = churches.filter(usingMailingFallback).length;
  if (mailOnly) warnings.push(`${mailOnly} church(es) have blank worship_address (using mailing_address fallback when valid).`);

  const layers = partitionLayers(mappable);
  const totalLayers = layers.length;
  const totalRows = layers.reduce((a, l) => a + l.churches.length, 0);
  const totalCells = totalRows * MY_MAPS_COLUMNS.length;
  if (totalLayers > MY_MAPS_LIMITS.layers) errors.push(`Layer count ${totalLayers} exceeds ${MY_MAPS_LIMITS.layers}.`);
  for (const l of layers) {
    if (l.churches.length > MY_MAPS_LIMITS.rowsPerLayer) {
      errors.push(`Layer "${l.name}" has ${l.churches.length} rows (limit ${MY_MAPS_LIMITS.rowsPerLayer}).`);
    }
  }
  if (totalRows > MY_MAPS_LIMITS.features) errors.push(`Total features ${totalRows} exceeds ${MY_MAPS_LIMITS.features}.`);
  if (totalCells > MY_MAPS_LIMITS.cells) errors.push(`Total CSV cells ${totalCells} exceeds ${MY_MAPS_LIMITS.cells}.`);

  return { churches, mappableCount: mappable.length, skippedCount: skipped.length, totalLayers, warnings, errors, ok: errors.length === 0 };
}

export function exportAll({ includeAddressOnly = true, repoRoot = undefined } = {}) {
  const paths = getPaths(repoRoot);
  const churches = loadChurches(null, repoRoot);
  const denomMap = getDenominationMap(repoRoot);
  const { mappable, skipped } = filterMappableChurches(churches, { includeAddressOnly });
  const layers = partitionLayers(mappable);

  fs.mkdirSync(paths.myMapsBatchDir, { recursive: true });
  fs.mkdirSync(paths.myMapsKmlDir, { recursive: true });
  fs.mkdirSync(paths.myMapsCsvDir, { recursive: true });
  const legacySingleKml = path.join(paths.myMapsDir, 'naparc_churches.kml');
  if (fs.existsSync(legacySingleKml)) fs.unlinkSync(legacySingleKml);
  for (const [dir, ext] of [
    [paths.myMapsBatchDir, '.kml'],
    [paths.myMapsKmlDir, '.kml'],
    [paths.myMapsCsvDir, '.csv'],
  ]) {
    for (const old of fs.readdirSync(dir).filter((f) => f.endsWith(ext))) {
      fs.unlinkSync(path.join(dir, old));
    }
  }

  // 1. Styled KML helpers (inline <Style> directly inside each <Placemark>)
  const buildInlineStyleXml = (denom, indent = '      ') => {
    const color = hexToKmlColor(denomMap[denom]?.color_hex || '#1976D2', 'ff');
    return `${indent}<Style>\n${indent}  <IconStyle><color>${color}</color><scale>1.0</scale><Icon><href>${PIN_ICON_URL}</href></Icon></IconStyle>\n${indent}  <LabelStyle><scale>0.0</scale></LabelStyle>\n${indent}</Style>`;
  };

  const buildPlacemarkXml = (c, indent = '    ') => {
    const addr = c._mapAddress ?? bestAddress(c);
    const mailingDiffers = c.mailing_address && c.mailing_address !== addr ? c.mailing_address : '';
    const extFields = [
      ['Denomination', denomMap[c.denomination]?.name || c.denomination],
      ['Denom Acronym', displayDenomAcronym(c)],
      ['Classis/Presbytery', c.presbytery],
      ['Address', addr],
      ['Mailing Address', mailingDiffers],
      ['Phone', c.phone],
      ['Email', c.email],
      ['Website', c.website],
      ['Last Verified', c.last_verified],
      ['Maps', isNoMapsListing(c.google_maps_url) ? '' : c.google_maps_url],
    ]
      .filter(([, v]) => v)
      .map(([k, v]) => `${indent}    <Data name="${escXml(k)}"><value>${escXml(v)}</value></Data>`)
      .join('\n');
    const point = c.latitude != null && c.longitude != null
      ? `\n${indent}  <Point><coordinates>${c.longitude},${c.latitude},0</coordinates></Point>`
      : '';
    const kmlGeoAddr = stripMeetingPrefix(addr) || addr;
    return `${indent}<Placemark>\n${indent}  <name>${escXml(c.name)}</name>${kmlGeoAddr ? `\n${indent}  <address>${escXml(kmlGeoAddr)}</address>` : ''}\n${buildInlineStyleXml(c.denomination, `${indent}  `)}\n${indent}  <ExtendedData>\n${extFields}\n${indent}  </ExtendedData>${point}\n${indent}</Placemark>`;
  };

  // 1a. Individual per-layer KML files
  const myMapsKmls = layers.map((layer) => {
    const placemarks = layer.churches.map((c) => buildPlacemarkXml(c, '      ')).join('\n');
    const kmlDoc = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n    <name>${escXml(layer.name)}</name>\n    <Folder>\n      <name>${escXml(layer.name)}</name>\n${placemarks}\n    </Folder>\n  </Document>\n</kml>\n`;
    const outPath = path.join(paths.myMapsKmlDir, `${layer.slug}.kml`);
    fs.writeFileSync(outPath, kmlDoc, 'utf8');
    return outPath;
  });

  // 1b. Multi-layer batch KML files packed to <= 2,000 placemarks per file
  const batches = [];
  const bySizeDesc = [...layers].sort((a, b) => b.churches.length - a.churches.length || a.name.localeCompare(b.name));
  for (const layer of bySizeDesc) {
    const target = batches.find((b) => b.count + layer.churches.length <= MY_MAPS_LIMITS.rowsPerLayer);
    if (target) {
      target.layers.push(layer);
      target.count += layer.churches.length;
    } else {
      batches.push({ layers: [layer], count: layer.churches.length });
    }
  }
  const batchKmls = batches.map((batch, idx) => {
    batch.layers.sort((a, b) => b.churches.length - a.churches.length || a.name.localeCompare(b.name));
    const foldersXml = batch.layers
      .map((l) => `    <Folder>\n      <name>${escXml(l.name)}</name>\n${l.churches.map((c) => buildPlacemarkXml(c, '      ')).join('\n')}\n    </Folder>`)
      .join('\n');
    const kmlDoc = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n    <name>NAPARC Churches (Batch ${idx + 1})</name>\n${foldersXml}\n  </Document>\n</kml>\n`;
    const outPath = path.join(paths.myMapsBatchDir, `batch${idx + 1}.kml`);
    fs.writeFileSync(outPath, kmlDoc, 'utf8');
    return outPath;
  });

  // 1c. Lightweight structure template KML (1 placeholder pin per denomination so My Maps creates all 10 styled layers)
  const templateFoldersXml = layers
    .map((layer) => {
      const layerDenoms = [...new Set(layer.churches.map((c) => c.denomination))].sort();
      const placeholders = layerDenoms
        .map((d) =>
          `      <Placemark>\n        <name>[Placeholder - delete] ${escXml(d)}</name>\n        <description>Placeholder pin so Google My Maps creates and styles this layer. Delete after importing.</description>\n${buildInlineStyleXml(d, '        ')}\n        <Point><coordinates>-98.5795,39.8283,0</coordinates></Point>\n      </Placemark>`
        )
        .join('\n');
      return `    <Folder>\n      <name>${escXml(layer.name)}</name>\n${placeholders}\n    </Folder>`;
    })
    .join('\n');
  const templateKmlDoc = `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2">\n  <Document>\n    <name>NAPARC Churches (Layer Template)</name>\n    <description>Styled layer skeleton for NAPARC Churches (1 placeholder pin per denomination).</description>\n${templateFoldersXml}\n  </Document>\n</kml>\n`;
  fs.writeFileSync(paths.myMapsTemplateKml, templateKmlDoc, 'utf8');

  // 2. My Maps-safe 5-column CSVs + skipped unmappable log
  const myMapsCsvs = layers.map((layer) => {
    const rows = [
      MY_MAPS_COLUMNS.map(csvCell).join(','),
      ...layer.churches.map((c) =>
        [
          c.name,
          displayDenomAcronym(c),
          c._mapAddress ?? bestAddress(c),
          c.website || '',
          formatDetails(c),
          isNoMapsListing(c.google_maps_url) ? '' : (c.google_maps_url || ''),
        ].map(csvCell).join(',')
      ),
    ];
    const outPath = path.join(paths.myMapsCsvDir, `${layer.slug}.csv`);
    fs.writeFileSync(outPath, rows.join('\n') + '\n', 'utf8');
    return outPath;
  });

  const skippedRows = [
    ['id', 'denomination', 'name', 'reason', 'raw_address'].map(csvCell).join(','),
    ...skipped.map((s) =>
      [s.church.id, s.church.denomination, s.church.name, s.reason, s.raw_address].map(csvCell).join(',')
    ),
  ];
  fs.writeFileSync(paths.myMapsSkippedCsv, skippedRows.join('\n') + '\n', 'utf8');

  // 3. Full canonical CSV
  const sortedAll = [...churches].sort(
    (a, b) => a.denomination.localeCompare(b.denomination) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
  );
  const fullRows = [
    FULL_CSV_COLUMNS.map(csvCell).join(','),
    ...sortedAll.map((c) => FULL_CSV_COLUMNS.map((col) => csvCell(c[col] ?? '')).join(',')),
  ];
  fs.writeFileSync(paths.fullCsv, fullRows.join('\n') + '\n', 'utf8');

  // 4. GeoJSON
  const features = sortedAll
    .filter((c) => c.status !== 'closed')
    .map((c) => ({
      type: 'Feature',
      id: c.id,
      geometry: c.latitude != null && c.longitude != null ? { type: 'Point', coordinates: [c.longitude, c.latitude] } : null,
      properties: {
        name: c.name,
        denomination: c.denomination,
        presbytery: c.presbytery || '',
        address: bestAddress(c),
        worship_address: c.worship_address || '',
        mailing_address: c.mailing_address || '',
        phone: c.phone || '',
        email: c.email || '',
        website: c.website || '',
        google_maps_url: c.google_maps_url || '',
        status: c.status || 'active',
        last_verified: c.last_verified || null,
      },
    }));
  fs.writeFileSync(paths.geojson, JSON.stringify({ type: 'FeatureCollection', features }, null, 2), 'utf8');

  // 5. Import Guide
  const totalRows = layers.reduce((acc, l) => acc + l.churches.length, 0);
  const maxLayer = Math.max(0, ...layers.map((l) => l.churches.length));
  const totalCells = totalRows * MY_MAPS_COLUMNS.length;
  const guide = `# Google My Maps Import Guide

This export stays inside Google My Maps' hard limits:
- **Layers:** ${layers.length} church layers — limit is **${MY_MAPS_LIMITS.layers}**
- **Max rows per layer:** ${maxLayer} — limit is **${MY_MAPS_LIMITS.rowsPerLayer.toLocaleString()}**
- **Total map features:** ${totalRows.toLocaleString()} — limit is **${MY_MAPS_LIMITS.features.toLocaleString()}**
- **CSV data cells:** ${totalCells.toLocaleString()} (${totalRows} × ${MY_MAPS_COLUMNS.length}) — limit is **${MY_MAPS_LIMITS.cells.toLocaleString()}**

## Option A: Pre-Styled KML Import (Preserves Pin Colors)
Google My Maps only preserves custom KML pin colors when importing into an **empty** layer (not via "Reimport and merge"). Use the layer template first, clear the placeholders, then import each layer's KML:
1. Go to [Google My Maps](https://www.google.com/maps/d/) and click **Create a new map**, then name it **NAPARC Churches**.
2. On the initial empty layer, click **Import** and upload \`dist/google_my_maps/layers_template.kml\`. This creates all ${layers.length} named layers.
3. In each layer, delete the \`[Placeholder - delete]\` item(s) so every layer is empty again.
4. Click **Import** inside each now-empty layer and upload its matching file from \`dist/google_my_maps/kml/\`:
${layers.map((l) => `- \`${l.slug}.kml\` -> **${l.name}** (${l.churches.length} churches)`).join('\n')}

## Option B: CSV Layers + "Style by Data Column"
If you prefer spreadsheets, import each file from \`dist/google_my_maps/csv/\` into an empty layer, choose **Address** for location and **Name** for title, then click **Uniform style -> Group places by -> Style by data column: \`Denomination\`**:
${layers.map((l) => `- \`${l.slug}.csv\` — **${l.name}** (${l.churches.length} churches)`).join('\n')}

## Share the New Map Link
Click **Share** -> enable **Anyone with this link can view** -> copy the link for NAPARC.
`;
  fs.writeFileSync(paths.myMapsGuide, guide, 'utf8');

  return { templateKml: paths.myMapsTemplateKml, batchKmls, myMapsKmls, myMapsCsvs, skippedCsv: paths.myMapsSkippedCsv, skipped, fullCsv: paths.fullCsv, geojson: paths.geojson, guide: paths.myMapsGuide, layers };
}
