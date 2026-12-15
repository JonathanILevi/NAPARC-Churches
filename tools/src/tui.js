/**
 * Interactive terminal menu (TUI) powered by @inquirer/prompts.
 */

import { checkbox, confirm, input, select } from '@inquirer/prompts';
import { exportAll, filterMappableChurches, MY_MAPS_LIMITS, partitionLayers, validateDirectory } from './export.js';
import { geocodeChurches } from './geocode.js';
import { syncPlaces } from './places.js';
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
} from './store.js';
import {
  applyStagedChanges,
  checkWebsites,
  computeStagedChanges,
  rejectStagedChanges,
  SCRAPERS,
  scrapeDirectory,
  stageRedirectFixes,
} from './sync.js';

async function chooseDenoms(allDenoms, message = 'Select denomination(s):') {
  const scope = await select({
    message,
    choices: [
      { name: 'All denominations', value: 'all' },
      { name: 'Select specific denomination(s)', value: 'pick' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (scope === 'back') return null;
  if (scope === 'all') return [];
  const picked = await checkbox({
    message: 'Select denomination(s) (Space to toggle, Enter to confirm):',
    choices: allDenoms.map((d) => ({ name: d, value: d })),
  });
  return picked.length ? picked : null;
}

async function directoryMenu(repoRoot) {
  while (true) {
    const staged = loadStaged(null, repoRoot);
    const sub = await select({
      message: 'Directory — inspect & validate',
      choices: [
        { name: 'Overview & Google My Maps Capacity', value: 'overview' },
        { name: 'Search & Inspect Churches', value: 'search' },
        { name: 'Validate Data & My Maps Limits', value: 'validate' },
        { name: '<- Back', value: 'back' },
      ],
    });
    if (sub === 'back') return;

    if (sub === 'overview') {
      const churches = loadChurches(null, repoRoot);
      const denomMap = getDenominationMap(repoRoot);
      const allDenoms = [...new Set([...Object.keys(denomMap), ...churches.map((c) => c.denomination)])].sort();
      const rows = allDenoms
        .map((d) => {
          const s = churches.filter((c) => c.denomination === d);
          return {
            Denom: d,
            Type: denomMap[d]?.member_type || 'other',
            Total: s.length,
            NoWorshipAddr: s.filter((c) => !c.worship_address).length,
            NoCoords: s.filter((c) => bestAddress(c) && (c.latitude == null || c.longitude == null)).length,
            NoWebsite: s.filter((c) => !c.website).length,
            MapsLinks: s.filter((c) => c.google_maps_url).length,
            Staged: staged.filter((st) => st.denomination === d).length,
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
    } else if (sub === 'search') {
      const q = (await input({ message: 'Filter by name, denomination, presbytery, or address:' })).trim().toLowerCase();
      const matches = loadChurches(null, repoRoot).filter(
        (c) => !q || [c.name, c.denomination, c.presbytery, bestAddress(c)].some((v) => String(v || '').toLowerCase().includes(q))
      );
      if (!matches.length) {
        console.log('No matches.\n');
        continue;
      }
      console.table(matches.slice(0, 25).map((c) => ({
        Denom: c.denomination,
        Name: c.name,
        Address: bestAddress(c),
        Website: c.website || '-',
        Maps: c.google_maps_url ? 'yes' : '-',
      })));
      if (matches.length > 25) console.log(`Showing 25 of ${matches.length} matches.\n`);
    } else if (sub === 'validate') {
      const res = validateDirectory(repoRoot);
      res.warnings.forEach((w) => console.warn(`WARN: ${w}`));
      res.errors.forEach((e) => console.error(`ERROR: ${e}`));
      if (res.ok) console.log(`Validation passed (${res.churches.length} churches across ${res.totalLayers} My Maps layers).\n`);
      else console.log('');
    }
  }
}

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
    message: 'Track missing churches as staged removals?',
    default: true,
  });
  const autoApprove = await confirm({
    message: 'Auto-approve changes immediately (skip review queue)?',
    default: false,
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
    if (autoApprove && changes.length) {
      console.log(`  Auto-approved ${applyStagedChanges(res.denomination, null, repoRoot, 'sync')} change(s).`);
    }
  }
  console.log('');
}

async function placesMenu(repoRoot) {
  if (!(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY)) {
    console.log('\nGoogle Places requires a Google Maps API key with "Places API (New)" enabled.');
    console.log('Set it in your terminal before launching the TUI:');
    console.log('  export GOOGLE_MAPS_API_KEY="your-key" && npm start');
    console.log('  # or: GOOGLE_MAPS_API_KEY="your-key" npm start\n');
    await input({ message: 'Press Enter to return to the main menu...' });
    return;
  }

  const sub = await select({
    message: 'Google Places:',
    choices: [
      { name: 'Find Maps Listings (google_place_id & google_maps_url)', value: 'find' },
      { name: 'Sync Data from Places (website, address, phone, coords)', value: 'sync' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (sub === 'back') return;

  const allDenoms = Object.keys(SCRAPERS).sort();
  let fieldPolicies = null;
  let all = false;

  if (sub === 'find') {
    const target = await select({
      message: 'Which churches should be matched?',
      choices: [
        { name: 'Missing Place ID or Maps URL only (default)', value: 'missing' },
        { name: 'All active mappable churches', value: 'all' },
        { name: '<- Back', value: 'back' },
      ],
    });
    if (target === 'back') return;
    all = target === 'all';
  } else {
    const fieldChoices = [
      { name: 'Website (websiteUri — Enterprise SKU)', value: 'website', checked: true },
      { name: 'Address (formattedAddress)', value: 'address' },
      { name: 'Phone (nationalPhoneNumber — Enterprise SKU)', value: 'phone' },
      { name: 'Coordinates (lat/lng)', value: 'coords' },
    ];
    const pickedFields = await checkbox({
      message: 'Select data fields to sync via Place Details (Space to toggle):',
      choices: fieldChoices,
    });
    if (!pickedFields.length) return;

    fieldPolicies = {};
    const labelMap = { website: 'Website', address: 'Address', phone: 'Phone', coords: 'Coordinates' };
    for (const f of pickedFields) {
      fieldPolicies[f] = await select({
        message: `${labelMap[f]}:`,
        choices: [
          { name: 'Fill if missing only (default, skips API call if already filled)', value: 'missing' },
          { name: 'Overwrite with Google Places data', value: 'overwrite' },
        ],
      });
    }
  }

  const denoms = await chooseDenoms(allDenoms, 'Which denominations?');
  if (denoms === null) return;

  const autoApprove = await confirm({
    message: 'Auto-approve found updates immediately?',
    default: false,
  });

  console.log(`Running Google Places (${sub})...`);
  const res = await syncPlaces({
    mode: sub,
    fieldPolicies,
    all,
    denoms,
    autoApprove,
    repoRoot,
    onProgress: (done, total) => {
      if (done % 10 === 0 || done === total) process.stdout.write(`\r  Google Places (${sub}): ${done}/${total}`);
    },
  });
  if (res.candidates > 0) console.log('');
  if (res.error) console.error(`Google Places stopped: ${res.error}`);
  console.log(`Matched ${res.matched}/${res.candidates} (Details: ${res.detailsCalls}, Search: ${res.searchCalls}): staged ${res.staged}, applied ${res.applied}.\n`);
}

async function geocodeMenu(repoRoot) {
  const target = await select({
    message: 'Update Geocode — which churches should be geocoded?',
    choices: [
      { name: 'Missing coordinates only (default)', value: 'missing' },
      { name: 'All churches (re-geocode existing coordinates too)', value: 'all' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (target === 'back') return;

  const allDenoms = Object.keys(SCRAPERS).sort();
  const denoms = await chooseDenoms(allDenoms, 'Which denominations?');
  if (denoms === null) return;

  const provider = await select({
    message: 'Geocoding providers:',
    choices: [
      { name: 'Full pipeline (US Census -> Nominatim -> Photon -> Google)', value: 'full' },
      { name: 'US Census batch only (fast, US addresses)', value: 'census' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (provider === 'back') return;

  console.log('Updating geocodes...');
  let lastStage = null;
  const res = await geocodeChurches({
    denoms,
    all: target === 'all',
    censusOnly: provider === 'census',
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

async function checkWebsitesMenu(repoRoot) {
  const allChurches = loadChurches(null, repoRoot);
  const allDenoms = [...new Set(allChurches.map((c) => c.denomination))].sort();
  const denoms = await chooseDenoms(allDenoms, 'Check Websites — select denominations:');
  if (denoms === null) return;

  const denomSet = denoms.length ? new Set(denoms) : null;
  let churches = denomSet ? allChurches.filter((c) => denomSet.has(c.denomination)) : allChurches;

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

async function reviewStagedFlow(repoRoot) {
  const staged = loadStaged(null, repoRoot);
  if (!staged.length) {
    console.log('No staged changes waiting for review.\n');
    return;
  }

  const mode = await select({
    message: `Review ${staged.length} staged change(s):`,
    choices: [
      { name: 'Review interactively one by one', value: 'one' },
      { name: `Approve all (${staged.length})`, value: 'approve-all' },
      { name: `Reject all (${staged.length})`, value: 'reject-all' },
      { name: 'Filter by denomination', value: 'by-denom' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (mode === 'back') return;

  const denoms = [...new Set(staged.map((s) => s.denomination))].sort();
  if (mode === 'approve-all') {
    const total = denoms.reduce((sum, d) => sum + applyStagedChanges(d, null, repoRoot), 0);
    console.log(`Approved ${total} change(s).\n`);
    return;
  }
  if (mode === 'reject-all') {
    const total = denoms.reduce((sum, d) => sum + rejectStagedChanges(d, new Set(staged.filter((x) => x.denomination === d).map((x) => x.change_id)), repoRoot), 0);
    console.log(`Rejected ${total} change(s).\n`);
    return;
  }

  let items = staged;
  if (mode === 'by-denom') {
    const picked = await select({
      message: 'Choose denomination to review:',
      choices: denoms.map((d) => ({ name: `${d} (${staged.filter((s) => s.denomination === d).length})`, value: d })),
    });
    items = staged.filter((s) => s.denomination === picked);
  }

  for (const ch of items) {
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
}

async function reviewAndChangelogMenu(repoRoot) {
  while (true) {
    const staged = loadStaged(null, repoRoot);
    const sub = await select({
      message: `Review & Changelog (${staged.length} staged):`,
      choices: [
        { name: `Review Staged Changes (${staged.length})`, value: 'review' },
        { name: 'View Recent Changelog', value: 'changelog' },
        { name: 'Compact Changelog (>10 same-day/command/action)', value: 'compact' },
        { name: 'Regenerate CHANGELOG.md', value: 'render' },
        { name: '<- Back', value: 'back' },
      ],
    });
    if (sub === 'back') return;

    if (sub === 'review') {
      await reviewStagedFlow(repoRoot);
    } else if (sub === 'changelog') {
      const denomFilter = (await input({ message: 'Filter by denomination acronym (leave blank for all):' })).trim() || null;
      const events = readEvents({ limit: 20, denom: denomFilter, repoRoot });
      console.table(events.map((e) => ({
        Time: e.timestamp.slice(0, 19),
        Command: inferEventCommand(e),
        Action: e.action.toUpperCase(),
        Denom: e.denomination,
        Subject: e.church_name || e.church_id || '-',
        Summary: e.summary,
      })));
    } else if (sub === 'compact') {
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
    } else if (sub === 'render') {
      console.log(`Regenerated ${renderChangelogMd(repoRoot)}\n`);
    }
  }
}

async function exportMenu(repoRoot) {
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

export async function runTui(repoRoot = undefined) {
  while (true) {
    const staged = loadStaged(null, repoRoot);
    const action = await select({
      message: `NAPARC Church Directory (${staged.length} staged change(s))`,
      choices: [
        { name: '1. Directory (Overview, Search, Validate)', value: 'directory' },
        { name: '2. Sync Denominations', value: 'sync' },
        { name: '3. Google Places (Find Listings & Sync Data)', value: 'places' },
        { name: '4. Update Geocode', value: 'geocode' },
        { name: '5. Check Websites', value: 'check-websites' },
        { name: `6. Review & Changelog (${staged.length} staged)`, value: 'review-changelog' },
        { name: '7. Export Maps & Data', value: 'export' },
        { name: '8. Exit', value: 'exit' },
      ],
    });

    if (action === 'exit') break;
    if (action === 'directory') await directoryMenu(repoRoot);
    else if (action === 'sync') await syncMenu(repoRoot);
    else if (action === 'places') await placesMenu(repoRoot);
    else if (action === 'geocode') await geocodeMenu(repoRoot);
    else if (action === 'check-websites') await checkWebsitesMenu(repoRoot);
    else if (action === 'review-changelog') await reviewAndChangelogMenu(repoRoot);
    else if (action === 'export') await exportMenu(repoRoot);
  }
}
