/**
 * Interactive terminal menu (TUI) powered by @inquirer/prompts.
 */

import { checkbox, confirm, input, select } from '@inquirer/prompts';
import { exportAll, filterMappableChurches, MY_MAPS_LIMITS, partitionLayers, validateDirectory } from './export.js';
import { geocodeChurches } from './geocode.js';
import { bestAddress, compactChangelog, getDenominationMap, inferEventCommand, loadChurches, loadStaged, readEvents, saveStaged } from './store.js';
import {
  applyStagedChanges,
  checkWebsites,
  computeStagedChanges,
  rejectStagedChanges,
  SCRAPERS,
  scrapeDirectory,
  stageRedirectFixes,
} from './sync.js';

async function syncMenu(repoRoot) {
  const mode = await select({
    message: 'Sync from official denomination directories:',
    choices: [
      { name: 'All 13 NAPARC denominations', value: 'all' },
      { name: 'Select specific denomination(s)', value: 'pick' },
      { name: 'Parse a saved local HTML/JSON file', value: 'file' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (mode === 'back') return;

  const allDenoms = Object.keys(SCRAPERS).sort();
  let targets = allDenoms;
  let htmlFile = null;

  if (mode === 'pick') {
    targets = await checkbox({
      message: 'Select denomination(s) to sync (Space to toggle, Enter to run):',
      choices: allDenoms.map((d) => ({ name: d, value: d })),
    });
    if (!targets.length) return;
  } else if (mode === 'file') {
    const denom = await select({
      message: 'Which denomination is this file for?',
      choices: allDenoms.map((d) => ({ name: d, value: d })),
    });
    htmlFile = (await input({ message: 'Path to saved HTML/JSON file:' })).trim();
    if (!htmlFile) return;
    targets = [denom];
  }

  const includeRemovals = await confirm({
    message: 'Stage removals for existing churches missing from the scraped directory?',
    default: true,
  });

  for (const denom of targets) {
    console.log(`\nSyncing ${denom} from ${SCRAPERS[denom].directoryUrl} ...`);
    const res = await scrapeDirectory(denom, { htmlFile });
    if (res.error) {
      console.error(`  Failed: ${res.error}`);
      continue;
    }
    res.warnings.forEach((w) => console.warn(`  Warning: ${w}`));
    if (!res.churches.length) continue;

    const changes = computeStagedChanges(res.denomination, loadChurches(res.denomination, repoRoot), res.churches, {
      source: `directory_sync:${res.denomination.toLowerCase()}`,
      includeRemovals,
    });
    saveStaged(res.denomination, changes, repoRoot);
    console.log(`  Parsed ${res.churches.length} churches -> staged ${changes.length} change(s).`);
  }
  console.log('');
}

async function checkSitesMenu(repoRoot) {
  const allChurches = loadChurches(null, repoRoot);
  const allDenoms = [...new Set(allChurches.map((c) => c.denomination))].sort();
  const scope = await select({
    message: 'Which congregations should be checked?',
    choices: [
      { name: `All denominations (${allChurches.length} churches)`, value: 'all' },
      { name: 'Select specific denomination(s)', value: 'pick' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (scope === 'back') return;

  let churches = allChurches;
  if (scope === 'pick') {
    const picked = await checkbox({
      message: 'Select denomination(s) to check:',
      choices: allDenoms.map((d) => ({ name: d, value: d })),
    });
    if (!picked.length) return;
    const set = new Set(picked);
    churches = allChurches.filter((c) => set.has(c.denomination));
  }

  const limitStr = (await input({ message: 'Max churches to check (leave blank for all):' })).trim();
  const limit = Number(limitStr);
  if (limitStr && Number.isFinite(limit) && limit > 0) churches = churches.slice(0, limit);

  const stageRedirects = await confirm({
    message: 'Stage website URL updates when a redirect is detected?',
    default: true,
  });

  console.log(`Checking ${churches.length} website(s)...`);
  let checked = 0;
  const results = await checkWebsites(churches, {
    onProgress: () => {
      checked += 1;
      if (checked % 25 === 0 || checked === churches.length) {
        process.stdout.write(`\r  Progress: ${checked}/${churches.length}`);
      }
    },
  });
  console.log('\n');

  const counts = { ok: 0, redirect: 0, broken: 0, error: 0, missing: 0 };
  for (const r of results) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
  console.table(Object.entries(counts).map(([Outcome, Count]) => ({ Outcome, Count })));

  if (stageRedirects) {
    const grouped = stageRedirectFixes(results, churches);
    let total = 0;
    for (const [denom, list] of Object.entries(grouped)) {
      saveStaged(denom, [...loadStaged(denom, repoRoot), ...list], repoRoot);
      total += list.length;
    }
    console.log(`Staged ${total} redirect URL update(s) for review.\n`);
  }
}

async function geocodeMenu(repoRoot) {
  const scope = await select({
    message: 'Geocode missing latitude/longitude coordinates:',
    choices: [
      { name: 'All denominations (US Census batch + Nominatim fallback)', value: 'all' },
      { name: 'All denominations (fast US Census batch only)', value: 'census' },
      { name: 'Select specific denomination(s)', value: 'pick' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (scope === 'back') return;

  let denoms = [];
  if (scope === 'pick') {
    const allDenoms = Object.keys(SCRAPERS).sort();
    denoms = await checkbox({ message: 'Select denomination(s):', choices: allDenoms.map((d) => ({ name: d, value: d })) });
    if (!denoms.length) return;
  }

  console.log('Running geocoder...');
  let lastStage = null;
  const res = await geocodeChurches({
    denoms,
    censusOnly: scope === 'census',
    repoRoot,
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
    `Geocoded ${res.totalMatched}/${res.candidates} congregation(s) ` +
    `(Census: ${res.censusMatched}/${res.usSubmitted}, Nominatim: ${res.nominatimMatched}/${res.nominatimSubmitted}, Photon: ${res.photonMatched}/${res.photonSubmitted}${googlePart}, unmatched: ${res.unmatched}).\n`
  );
  if (res.googleError) console.warn(`Google Geocoding stopped: ${res.googleError}\n`);
}

export async function runTui(repoRoot = undefined) {
  while (true) {
    const staged = loadStaged(null, repoRoot);
    const action = await select({
      message: `NAPARC Church Directory (${staged.length} staged change(s))`,
      choices: [
        { name: 'Overview & Google My Maps Capacity', value: 'overview' },
        { name: 'Search & Inspect Churches', value: 'search' },
        { name: 'Sync / Scrape Denomination Directories', value: 'sync' },
        { name: 'Geocode Missing Coordinates', value: 'geocode' },
        { name: 'Check Church Websites', value: 'check-sites' },
        { name: `Review Staged Changes (${staged.length})`, value: 'review' },
        { name: 'Validate Data & My Maps Limits', value: 'validate' },
        { name: 'View Recent Changelog', value: 'changelog' },
        { name: 'Compact Changelog (>10/day)', value: 'compact-changelog' },
        { name: 'Export Google My Maps (KML, CSV, GeoJSON)', value: 'export' },
        { name: 'Exit', value: 'exit' },
      ],
    });

    if (action === 'exit') break;

    if (action === 'overview') {
      const churches = loadChurches(null, repoRoot);
      const denomMap = getDenominationMap(repoRoot);
      const allDenoms = [...new Set([...Object.keys(denomMap), ...churches.map((c) => c.denomination)])].sort();
      const rows = allDenoms
        .map((d) => {
          const sub = churches.filter((c) => c.denomination === d);
          return {
            Denom: d,
            Type: denomMap[d]?.member_type || 'other',
            Total: sub.length,
            NoWorshipAddr: sub.filter((c) => !c.worship_address).length,
            NoWebsite: sub.filter((c) => !c.website).length,
            Staged: staged.filter((s) => s.denomination === d).length,
          };
        })
        .sort((a, b) => b.Total - a.Total || a.Denom.localeCompare(b.Denom));
      console.table(rows);
      const layers = partitionLayers(filterMappableChurches(churches).mappable);
      const totalRows = layers.reduce((a, l) => a + l.churches.length, 0);
      console.log(
        `My Maps: ${layers.length}/${MY_MAPS_LIMITS.layers} layers | ` +
        `max ${Math.max(0, ...layers.map((l) => l.churches.length))}/${MY_MAPS_LIMITS.rowsPerLayer} rows/layer | ` +
        `${totalRows}/${MY_MAPS_LIMITS.features} features\n`
      );
    } else if (action === 'search') {
      const q = (await input({ message: 'Filter by name, denomination, presbytery, or address:' })).trim().toLowerCase();
      const matches = loadChurches(null, repoRoot).filter(
        (c) => !q || [c.name, c.denomination, c.presbytery, bestAddress(c)].some((v) => String(v || '').toLowerCase().includes(q))
      );
      if (!matches.length) {
        console.log('No matching churches found.\n');
        continue;
      }
      const pickedId = await select({
        message: `Found ${matches.length} church(es) (showing up to 25):`,
        choices: [
          ...matches.slice(0, 25).map((c) => ({ name: `[${c.denomination}] ${c.name} — ${bestAddress(c) || '(no address)'}`, value: c.id })),
          { name: '<- Back', value: '__back__' },
        ],
      });
      if (pickedId !== '__back__') {
        console.log(matches.find((c) => c.id === pickedId), '\n');
      }
    } else if (action === 'sync') {
      await syncMenu(repoRoot);
    } else if (action === 'geocode') {
      await geocodeMenu(repoRoot);
    } else if (action === 'check-sites') {
      await checkSitesMenu(repoRoot);
    } else if (action === 'review') {
      if (!staged.length) {
        console.log('No staged changes waiting for review.\n');
        continue;
      }
      if (await confirm({ message: `Approve all ${staged.length} staged change(s) at once?`, default: false })) {
        const denoms = [...new Set(staged.map((s) => s.denomination))].sort();
        const total = denoms.reduce((sum, d) => sum + applyStagedChanges(d, null, repoRoot), 0);
        console.log(`Approved ${total} change(s).\n`);
        continue;
      }
      for (const ch of staged) {
        console.log(`\n${ch.action.toUpperCase()} [${ch.denomination}] ${ch.church_name} (${ch.source})`);
        for (const d of ch.diffs || []) console.log(`  ${d.field}: ${d.old || '(empty)'} -> ${d.new || '(empty)'}`);
        const decision = await select({
          message: 'Decision:',
          choices: [
            { name: 'Approve', value: 'approve' },
            { name: 'Reject', value: 'reject' },
            { name: 'Skip', value: 'skip' },
            { name: 'Stop reviewing', value: 'stop' },
          ],
        });
        if (decision === 'approve') applyStagedChanges(ch.denomination, new Set([ch.change_id]), repoRoot);
        else if (decision === 'reject') rejectStagedChanges(ch.denomination, new Set([ch.change_id]), repoRoot);
        else if (decision === 'stop') break;
      }
    } else if (action === 'validate') {
      const res = validateDirectory(repoRoot);
      res.warnings.forEach((w) => console.warn(`WARN: ${w}`));
      res.errors.forEach((e) => console.error(`ERROR: ${e}`));
      if (res.ok) console.log(`Validation passed (${res.churches.length} churches across ${res.totalLayers} My Maps layers).\n`);
      else console.log('');
    } else if (action === 'changelog') {
      const events = readEvents({ limit: 20, repoRoot });
      console.table(events.map((e) => ({
        Time: e.timestamp.slice(0, 19),
        Command: inferEventCommand(e),
        Action: e.action.toUpperCase(),
        Denom: e.denomination,
        Subject: e.church_name || e.church_id || '-',
        Summary: e.summary,
      })));
    } else if (action === 'compact-changelog') {
      const preview = compactChangelog({ dryRun: true, repoRoot });
      if (!preview.groupsCompacted) {
        console.log('No day/command/action groups have more than 10 changelog entries to compact.\n');
        continue;
      }
      console.table(preview.summaries);
      if (await confirm({ message: `Compact ${preview.beforeCount} -> ${preview.afterCount} changelog entry/entries?`, default: true })) {
        const res = compactChangelog({ dryRun: false, repoRoot });
        console.log(`Compacted ${res.groupsCompacted} group(s) (${res.beforeCount} -> ${res.afterCount} entries).\n`);
      }
    } else if (action === 'export') {
      let includeAddressOnly = true;
      const { addressOnlyCount } = filterMappableChurches(loadChurches(null, repoRoot));
      if (addressOnlyCount > 0) {
        console.warn(
          `WARN: ${addressOnlyCount} church(es) have an address but no lat/lon coordinates. ` +
          'Google My Maps may drop pin colors and layer names when geocoding address-only KML entries.'
        );
        includeAddressOnly = await confirm({
          message: `Include these ${addressOnlyCount} ungeocoded church(es) in the Google My Maps export anyway?`,
          default: false,
        });
      }
      const res = exportAll({ includeAddressOnly, repoRoot });
      console.log(`Exported ${res.myMapsKmls.length} KML + CSV layer files into dist/google_my_maps/ (${res.skipped.length} skipped).\n`);
    }
  }
}
