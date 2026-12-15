#!/usr/bin/env node
/**
 * NAPARC Church Directory CLI.
 */

import { parseArgs } from 'node:util';
import { exportAll, filterMappableChurches, MY_MAPS_COLUMNS, MY_MAPS_LIMITS, partitionLayers, validateDirectory } from '../src/export.js';
import { geocodeChurches } from '../src/geocode.js';
import {
  bestAddress,
  compactChangelog,
  getDenominationMap,
  inferEventCommand,
  loadChurches,
  loadStaged,
  readEvents,
  renderChangelogMd,
  saveStaged,
} from '../src/store.js';
import {
  applyStagedChanges,
  checkWebsites,
  computeStagedChanges,
  rejectStagedChanges,
  SCRAPERS,
  scrapeDirectory,
  stageRedirectFixes,
} from '../src/sync.js';
import { runTui } from '../src/tui.js';

const HELP = `Usage:
  npm start                  Launch the interactive terminal interface
  npm run <command>          Run a command directly (pass flags after --)

Commands:
  stats                      Show denomination counts, data health, and Google My Maps capacity
  validate                   Validate IDs, addresses, and Google My Maps limits
  sync -- [DENOM...]         Sync from official denomination directories (--all, --html-file, --auto-approve, --no-removals)
  geocode -- [DENOM...]      Geocode missing coordinates via US Census + Nominatim (--limit N, --census-only, --dry-run)
  check-sites -- [DENOM...]  Check congregation websites (--limit N, --concurrency N, --stage-redirects)
  review -- [DENOM]          Review staged changes (--approve-all, --tui)
  tui                        Launch interactive terminal menu
  changelog                  Show recent changelog events (--limit N, --denom X, --render)
  compact-changelog          Combine >10 same-day/command/action changelog events (--threshold N, --dry-run)
  export                     Generate Google My Maps KML, CSVs, full CSV, GeoJSON, and guide (--coords-only | --include-ungeocoded)
  help                       Show this help message
`;

const { values: opts, positionals } = parseArgs({
  allowPositionals: true,
  strict: false,
  options: {
    help: { type: 'boolean', short: 'h' },
    all: { type: 'boolean' },
    'html-file': { type: 'string' },
    'auto-approve': { type: 'boolean' },
    'no-removals': { type: 'boolean' },
    limit: { type: 'string' },
    concurrency: { type: 'string' },
    'stage-redirects': { type: 'boolean' },
    'approve-all': { type: 'boolean' },
    tui: { type: 'boolean' },
    denom: { type: 'string' },
    render: { type: 'boolean' },
    threshold: { type: 'string' },
    'census-only': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'coords-only': { type: 'boolean' },
    'include-ungeocoded': { type: 'boolean' },
  },
});

const [cmd, ...args] = positionals;

if (!cmd || opts.help) {
  console.log(HELP);
  process.exit(0);
}

switch (cmd) {
  case 'stats': {
    const denomMap = getDenominationMap();
    const churches = loadChurches();
    const staged = loadStaged();
    const allDenoms = [...new Set([...Object.keys(denomMap), ...churches.map((c) => c.denomination)])].sort();
    const rows = allDenoms
      .map((d) => {
        const sub = churches.filter((c) => c.denomination === d);
        return {
          Denom: d,
          Type: denomMap[d]?.member_type || 'other',
          Total: sub.length,
          NoWorshipAddr: sub.filter((c) => !c.worship_address).length,
          NoAnyAddr: sub.filter((c) => !bestAddress(c)).length,
          NoCoords: sub.filter((c) => c.latitude == null || c.longitude == null).length,
          NoWebsite: sub.filter((c) => !c.website).length,
          Staged: staged.filter((s) => s.denomination === d).length,
        };
      })
      .sort((a, b) => b.Total - a.Total || a.Denom.localeCompare(b.Denom));
    console.table(rows);
    const layers = partitionLayers(filterMappableChurches(churches).mappable);
    const totalRows = layers.reduce((a, l) => a + l.churches.length, 0);
    const maxLayer = Math.max(0, ...layers.map((l) => l.churches.length));
    console.log(
      `Google My Maps Capacity: ${layers.length}/${MY_MAPS_LIMITS.layers} layers | ` +
      `max ${maxLayer}/${MY_MAPS_LIMITS.rowsPerLayer} rows/layer | ` +
      `${totalRows}/${MY_MAPS_LIMITS.features} features | ` +
      `${(totalRows * MY_MAPS_COLUMNS.length).toLocaleString()}/${MY_MAPS_LIMITS.cells.toLocaleString()} CSV cells`
    );
    break;
  }

  case 'validate': {
    const res = validateDirectory();
    res.warnings.forEach((w) => console.warn(`WARN: ${w}`));
    res.errors.forEach((e) => console.error(`ERROR: ${e}`));
    if (!res.ok) process.exit(1);
    console.log(`Validation passed (${res.churches.length} churches across ${res.totalLayers} My Maps layers).`);
    break;
  }

  case 'sync': {
    const targets = opts.all ? Object.keys(SCRAPERS).sort() : args;
    if (!targets.length) {
      console.error('Specify denomination acronym(s) or pass --all.');
      process.exit(2);
    }
    if (opts['html-file'] && targets.length !== 1) {
      console.error('--html-file can only be used with a single denomination.');
      process.exit(2);
    }
    for (const raw of targets) {
      const res = await scrapeDirectory(raw, { htmlFile: opts['html-file'] || null });
      console.log(`Syncing ${res.denomination} from ${res.directoryUrl} ...`);
      if (res.error) {
        console.error(`  Failed: ${res.error}`);
        continue;
      }
      res.warnings.forEach((w) => console.warn(`  Warning: ${w}`));
      if (!res.churches.length) continue;
      const changes = computeStagedChanges(res.denomination, loadChurches(res.denomination), res.churches, {
        source: `directory_sync:${res.denomination.toLowerCase()}`,
        includeRemovals: !opts['no-removals'],
      });
      saveStaged(res.denomination, changes);
      console.log(`  Parsed ${res.churches.length} churches -> staged ${changes.length} change(s).`);
      if (opts['auto-approve'] && changes.length) {
        console.log(`  Auto-approved ${applyStagedChanges(res.denomination)} change(s).`);
      }
    }
    break;
  }

  case 'check-sites': {
    let churches = args.length ? args.flatMap((d) => loadChurches(d)) : loadChurches();
    if (opts.limit) churches = churches.slice(0, Number(opts.limit));
    if (!churches.length) {
      console.log('No churches found to check.');
      break;
    }
    const results = await checkWebsites(churches, { concurrency: Number(opts.concurrency || 15) });
    const counts = { ok: 0, redirect: 0, broken: 0, error: 0, missing: 0 };
    for (const r of results) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
    console.table(Object.entries(counts).map(([Outcome, Count]) => ({ Outcome, Count })));
    if (opts['stage-redirects']) {
      const grouped = stageRedirectFixes(results, churches);
      let total = 0;
      for (const [denom, list] of Object.entries(grouped)) {
        saveStaged(denom, [...loadStaged(denom), ...list]);
        total += list.length;
      }
      console.log(`Staged ${total} redirect URL update(s) for review.`);
    }
    break;
  }

  case 'review': {
    if (opts.tui) {
      await runTui();
      break;
    }
    const staged = loadStaged(args[0] || null);
    if (!staged.length) {
      console.log('No staged changes waiting for review.');
      break;
    }
    if (opts['approve-all']) {
      const total = [...new Set(staged.map((s) => s.denomination))].sort().reduce((s, d) => s + applyStagedChanges(d), 0);
      console.log(`Approved ${total} staged change(s).`);
      break;
    }
    const { select } = await import('@inquirer/prompts');
    for (const ch of staged) {
      console.log(`\n${ch.action.toUpperCase()} [${ch.denomination}] ${ch.church_name} (${ch.source})`);
      for (const d of ch.diffs || []) console.log(`  ${d.field}: ${d.old || '(empty)'} -> ${d.new || '(empty)'}`);
      const choice = await select({
        message: 'Action:',
        choices: [
          { name: 'Approve', value: 'a' },
          { name: 'Reject', value: 'r' },
          { name: 'Skip', value: 's' },
          { name: 'Quit', value: 'q' },
        ],
      });
      if (choice === 'a') applyStagedChanges(ch.denomination, new Set([ch.change_id]));
      else if (choice === 'r') rejectStagedChanges(ch.denomination, new Set([ch.change_id]));
      else if (choice === 'q') break;
    }
    break;
  }

  case 'geocode': {
    let lastStage = null;
    const res = await geocodeChurches({
      denoms: args,
      limit: opts.limit ? Number(opts.limit) : null,
      censusOnly: Boolean(opts['census-only']),
      dryRun: Boolean(opts['dry-run']),
      onProgress: (done, total, _item, stage = 'nominatim') => {
        if (lastStage && lastStage !== stage) process.stdout.write('\n');
        lastStage = stage;
        if (done % 10 === 0 || done === total) {
          const label = stage === 'google' ? 'Google fallback' : stage === 'photon' ? 'Photon fallback' : 'Nominatim fallback';
          process.stdout.write(`\r  ${label}: ${done}/${total}`);
        }
      },
    });
    if (lastStage) console.log('');
    const googlePart = res.googleSubmitted > 0 ? `, Google: ${res.googleMatched}/${res.googleSubmitted}` : '';
    console.log(
      `Geocoding complete: ${res.totalMatched}/${res.candidates} matched ` +
      `(US Census: ${res.censusMatched}/${res.usSubmitted}, Nominatim: ${res.nominatimMatched}/${res.nominatimSubmitted}, Photon: ${res.photonMatched}/${res.photonSubmitted}${googlePart}, unmatched: ${res.unmatched}).`
    );
    if (res.googleError) console.warn(`Google Geocoding stopped: ${res.googleError}`);
    if (Object.keys(res.updatedByDenom).length) console.table(res.updatedByDenom);
    break;
  }

  case 'tui':
    await runTui();
    break;

  case 'changelog': {
    if (opts.render) console.log(`Regenerated ${renderChangelogMd()}`);
    const events = readEvents({ limit: Number(opts.limit || 20), denom: opts.denom || null });
    console.table(events.map((e) => ({
      Time: e.timestamp.slice(0, 19),
      Command: inferEventCommand(e),
      Action: e.action.toUpperCase(),
      Denom: e.denomination,
      Subject: e.church_name || e.church_id || '-',
      Summary: e.summary,
    })));
    break;
  }

  case 'compact-changelog': {
    const threshold = opts.threshold ? Number(opts.threshold) : 10;
    const dryRun = Boolean(opts['dry-run']);
    const res = compactChangelog({ threshold, dryRun });
    const mode = dryRun ? 'Dry run: would compact' : 'Compacted';
    console.log(`${mode} ${res.groupsCompacted} group(s) (${res.beforeCount} -> ${res.afterCount} changelog entry/entries).`);
    if (res.summaries.length) console.table(res.summaries);
    break;
  }

  case 'export': {
    let includeAddressOnly = true;
    const { addressOnlyCount } = filterMappableChurches(loadChurches());
    if (opts['coords-only']) {
      includeAddressOnly = false;
    } else if (opts['include-ungeocoded']) {
      includeAddressOnly = true;
    } else if (addressOnlyCount > 0) {
      console.warn(
        `WARN: ${addressOnlyCount} church(es) have an address but no lat/lon coordinates. ` +
        'Google My Maps may drop pin colors and layer names when geocoding address-only KML entries.'
      );
      if (process.stdin.isTTY) {
        const { confirm } = await import('@inquirer/prompts');
        includeAddressOnly = await confirm({
          message: `Include these ${addressOnlyCount} ungeocoded church(es) in the Google My Maps export anyway?`,
          default: false,
        });
      } else {
        includeAddressOnly = false;
        console.warn('Non-interactive shell: excluding ungeocoded churches (pass --include-ungeocoded to include them).');
      }
    }
    const res = exportAll({ includeAddressOnly });
    console.log('Export complete!');
    console.log(`  Template KML: ${res.templateKml}`);
    console.log(`  Batch KMLs:   ${res.batchKmls.length} file(s) in dist/google_my_maps/kml_batches/`);
    console.log(`  My Maps KMLs: ${res.myMapsKmls.length} file(s) in dist/google_my_maps/kml/`);
    console.log(`  My Maps CSVs: ${res.myMapsCsvs.length} file(s) in dist/google_my_maps/csv/`);
    console.log(`  Skipped:      ${res.skipped.length} unmappable church(es) -> ${res.skippedCsv}`);
    console.log(`  Full CSV:     ${res.fullCsv}`);
    console.log(`  GeoJSON:      ${res.geojson}`);
    console.log(`  Import Guide: ${res.guide}`);
    for (const l of res.layers) console.log(`    - ${l.name}: ${l.churches.length} churches`);
    break;
  }

  default:
    console.error(`Unknown command: ${cmd}\n`);
    console.log(HELP);
    process.exit(2);
}
