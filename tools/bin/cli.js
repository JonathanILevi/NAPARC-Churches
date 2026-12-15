#!/usr/bin/env node
/**
 * NAPARC Church Directory CLI.
 */

import { parseArgs } from 'node:util';
import { exportAll, filterMappableChurches, MY_MAPS_COLUMNS, MY_MAPS_LIMITS, partitionLayers, validateDirectory } from '../src/export.js';
import { geocodeChurches, recheckVerifyAddressCoords } from '../src/geocode.js';
import { PLACES_FIELDS, syncPlaces } from '../src/places.js';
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
import {
  promptUncertainCandidate,
  reviewSingleStagedChange,
  reviewUnmatchedPlaces,
  reviewWebsiteAddressResults,
  runTui,
} from '../src/tui.js';
import {
  stageWebsiteAddressChanges,
  verifyStagedAddressChanges,
  verifyWebsiteAddresses,
} from '../src/website_address.js';

const HELP = `Usage:
  npm start                           Launch the interactive terminal interface
  npm run <command>                   Run a command directly (pass flags after --)

Commands:
  stats                               Show denomination counts, data health, and Google My Maps capacity
  validate                            Validate IDs, addresses, and Google My Maps limits
  sync -- [DENOM...]                  Sync from official denomination directories (--all, --html-file, --no-removals, --verify-websites, --auto-approve)
  places -- <find|sync|review> [DENOM...] Find Maps listings, sync fields via Place Details, or interactively review unmatched (--fields website[:missing|overwrite],address,phone,coords, --missing-only, --prefer-places, --match-contact, --include-no-address, --verify-websites, --interactive, --all, --limit N, --auto-approve, --dry-run)
  geocode -- [DENOM...]               Update coordinates via Census/Nominatim/Photon/Google (--all, --census-only, --verify-changed, --nearby-km N, --limit N, --dry-run)
  check-websites -- [DENOM...]        Check congregation websites (--limit N, --concurrency N, --stage-redirects)
  verify-addresses -- [DENOM...]      Scrape church websites to double-check/fill worship addresses (--missing-only, --mismatches-only, --stage-all, --stage-mismatches, --stage-missing, --stage-venue, --interactive, --auto-approve, --limit N, --concurrency N, --dry-run)
  review -- [DENOM]                   Review staged changes (--approve-all, --reject-all, --tui)
  changelog                           View recent changelog events (--limit N, --denom X, --render)
  changelog -- compact                Combine >10 same-day/command/action entries (--threshold N, --dry-run)
  export                              Export Google My Maps KML/CSV, full CSV, GeoJSON, and guide (--coords-only | --include-ungeocoded)
  tui                                 Launch interactive terminal menu
  help                                Show this help message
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
    'reject-all': { type: 'boolean' },
    interactive: { type: 'boolean', short: 'i' },
    tui: { type: 'boolean' },
    denom: { type: 'string' },
    render: { type: 'boolean' },
    threshold: { type: 'string' },
    fields: { type: 'string' },
    'missing-only': { type: 'boolean' },
    'prefer-places': { type: 'boolean' },
    'match-contact': { type: 'boolean' },
    'include-no-address': { type: 'boolean' },
    'census-only': { type: 'boolean' },
    'dry-run': { type: 'boolean' },
    'coords-only': { type: 'boolean' },
    'include-ungeocoded': { type: 'boolean' },
    'verify-websites': { type: 'boolean' },
    'stage-mismatches': { type: 'boolean' },
    'stage-missing': { type: 'boolean' },
    'stage-venue': { type: 'boolean' },
    'stage-all': { type: 'boolean' },
    'mismatches-only': { type: 'boolean' },
    'verify-changed': { type: 'boolean' },
    'nearby-km': { type: 'string' },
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
      let changes = computeStagedChanges(res.denomination, loadChurches(res.denomination), res.churches, {
        source: `directory_sync:${res.denomination.toLowerCase()}`,
        includeRemovals: !opts['no-removals'],
      });
      if (opts['verify-websites'] && changes.length) {
        const verified = await verifyStagedAddressChanges(changes);
        changes = verified.changes;
        console.log(
          `  Website check: ${verified.counts.checked} checked ` +
          `(matches proposed: ${verified.counts.matches_proposed}, matches existing: ${verified.counts.matches_existing}, differs: ${verified.counts.differs_from_both}).`
        );
      }
      saveStaged(res.denomination, changes);
      console.log(`  Parsed ${res.churches.length} churches -> staged ${changes.length} change(s).`);
      if (opts['auto-approve'] && changes.length) {
        console.log(`  Auto-approved ${applyStagedChanges(res.denomination)} change(s).`);
      }
    }
    break;
  }

  case 'check-websites': {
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

  case 'verify-addresses': {
    const targetDenoms = args.length ? new Set(args.map((d) => d.toUpperCase())) : null;
    let churches = loadChurches().filter(
      (c) =>
        c.status !== 'closed' &&
        c.website &&
        (!targetDenoms || targetDenoms.has(c.denomination.toUpperCase())) &&
        (!opts['missing-only'] || !c.worship_address)
    );
    if (opts.limit) churches = churches.slice(0, Number(opts.limit));
    if (!churches.length) {
      console.log('No matching churches with websites found to verify.');
      break;
    }

    const results = await verifyWebsiteAddresses(churches, {
      concurrency: Number(opts.concurrency || 8),
      onProgress: (_res, done, total) => {
        if (done % 10 === 0 || done === total) {
          process.stdout.write(`\r  Verifying website addresses: ${done}/${total}`);
        }
      },
    });
    console.log('');

    const counts = {
      match: 0,
      mismatch: 0,
      missing_filled: 0,
      venue_enrichment: 0,
      not_found: 0,
      skipped_social: 0,
      skipped_no_site: 0,
      error: 0,
    };
    for (const r of results) counts[r.outcome] = (counts[r.outcome] || 0) + 1;
    console.table(Object.entries(counts).filter(([, c]) => c > 0).map(([Outcome, Count]) => ({ Outcome, Count })));

    const displayRows = results.filter((r) =>
      opts['mismatches-only'] ? r.outcome === 'mismatch' : ['mismatch', 'missing_filled', 'venue_enrichment'].includes(r.outcome)
    );
    if (displayRows.length) {
      console.table(displayRows.slice(0, 25).map((r) => ({
        Denom: r.denomination,
        Church: r.church_name,
        Outcome: r.outcome,
        Existing: r.existingAddress || '(none)',
        Website: r.websiteAddress,
        Method: r.method,
      })));
      if (displayRows.length > 25) console.log(`Showing 25 of ${displayRows.length} actionable result(s).`);
    }

    const dryRun = Boolean(opts['dry-run']);
    const autoApprove = Boolean(opts['auto-approve']);
    if (opts.interactive) {
      await reviewWebsiteAddressResults(results, churches, { autoApprove, dryRun });
      break;
    }

    const stageAll = Boolean(opts['stage-all']);
    const includeMismatches = stageAll || Boolean(opts['stage-mismatches']);
    const includeMissing = stageAll || Boolean(opts['stage-missing']);
    const includeVenue = stageAll || Boolean(opts['stage-venue']);
    if (includeMismatches || includeMissing || includeVenue) {
      const grouped = stageWebsiteAddressChanges(results, churches, { includeMismatches, includeMissing, includeVenue });
      let totalStaged = 0;
      let totalApplied = 0;
      for (const [denom, list] of Object.entries(grouped)) {
        if (!dryRun) {
          saveStaged(denom, [...loadStaged(denom), ...list]);
          if (autoApprove) {
            totalApplied += applyStagedChanges(denom, new Set(list.map((c) => c.change_id)), undefined, 'verify-addresses');
          }
        }
        totalStaged += list.length;
      }
      console.log(`${dryRun ? 'Dry run: would stage' : 'Staged'} ${totalStaged} address update(s)${autoApprove && !dryRun ? ` (${totalApplied} applied)` : ''}.`);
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
    if (opts['reject-all']) {
      const denoms = [...new Set(staged.map((s) => s.denomination))].sort();
      const total = denoms.reduce((s, d) => s + rejectStagedChanges(d, new Set(staged.filter((x) => x.denomination === d).map((x) => x.change_id))), 0);
      console.log(`Rejected ${total} staged change(s).`);
      break;
    }
    for (const ch of staged) {
      const outcome = await reviewSingleStagedChange(ch);
      if (outcome === 'quit') break;
    }
    break;
  }

  case 'geocode': {
    let lastStage = null;
    const onProgress = (done, total, _item, stage = 'nominatim') => {
      if (lastStage && lastStage !== stage) process.stdout.write('\n');
      lastStage = stage;
      if (done % 10 === 0 || done === total) {
        const label = stage === 'google' ? 'Google fallback' : stage === 'photon' ? 'Photon fallback' : 'Nominatim fallback';
        process.stdout.write(`\r  ${label}: ${done}/${total}`);
      }
    };

    if (opts['verify-changed']) {
      const maxKeepKm = opts['nearby-km'] ? Number(opts['nearby-km']) : 0.5;
      const res = await recheckVerifyAddressCoords({
        denoms: args,
        limit: opts.limit ? Number(opts.limit) : null,
        maxKeepKm: Number.isFinite(maxKeepKm) && maxKeepKm >= 0 ? maxKeepKm : 0.5,
        dryRun: Boolean(opts['dry-run']),
        onProgress,
      });
      if (lastStage) console.log('');
      console.log(
        `Verify-addresses coord recheck complete: ${res.matched}/${res.total} geocoded ` +
        `(restored old: ${res.restoredOld}, kept old: ${res.keptOld}, updated: ${res.updated}, filled: ${res.filled}, not found: ${res.notFound}; nearby <= ${res.maxKeepKm} km).`
      );
      if (res.googleError) console.warn(`Google Geocoding stopped: ${res.googleError}`);
      const changed = res.details.filter((d) => ['restored_old', 'updated', 'filled'].includes(d.outcome));
      if (changed.length) {
        console.table(changed.map((d) => ({
          Denom: d.denomination,
          Church: d.name,
          Outcome: d.outcome,
          DistanceKm: d.distanceKm ?? '-',
          Address: d.address,
        })));
      }
      for (const w of res.warnings) {
        console.warn(
          `WARN: Address not found for [${w.denomination}] ${w.name} (${w.church_id}): "${w.address}"` +
          (w.simplified && w.simplified !== w.address ? ` (simplified: "${w.simplified}")` : '') +
          (w.hadOldCoords ? ' [had prior coords]' : '')
        );
      }
      if (Object.keys(res.updatedByDenom).length) console.table(res.updatedByDenom);
      break;
    }

    const res = await geocodeChurches({
      denoms: args,
      limit: opts.limit ? Number(opts.limit) : null,
      all: Boolean(opts.all),
      censusOnly: Boolean(opts['census-only']),
      dryRun: Boolean(opts['dry-run']),
      onProgress,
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

  case 'places': {
    const [sub, ...denomArgs] = args;
    if (!['find', 'sync', 'review'].includes(sub)) {
      console.error(`Usage: npm run places -- <find|sync|review> [DENOM...]\nAvailable sync fields: ${PLACES_FIELDS.join(', ')}`);
      process.exit(2);
    }
    if (sub === 'review') {
      await reviewUnmatchedPlaces({
        denoms: denomArgs,
        limit: opts.limit ? Number(opts.limit) : null,
        includeNoAddress: Boolean(opts['include-no-address']),
        autoApprove: Boolean(opts['auto-approve']),
      });
      break;
    }
    const defaultPolicy = opts['prefer-places'] && !opts['missing-only'] ? 'overwrite' : 'missing';
    const specs = opts.fields
      ? opts.fields.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)
      : (sub === 'find' ? [] : ['website']);
    const fieldPolicies = {};
    for (const spec of specs) {
      const [field, modeSpec] = spec.split(':');
      if (!PLACES_FIELDS.includes(field)) {
        console.error(`Unknown Places field: "${field}". Valid: ${PLACES_FIELDS.join(', ')}`);
        process.exit(2);
      }
      if (modeSpec && !['missing', 'overwrite'].includes(modeSpec)) {
        console.error(`Invalid mode "${modeSpec}" for field "${field}". Use :missing or :overwrite.`);
        process.exit(2);
      }
      fieldPolicies[field] = modeSpec || defaultPolicy;
    }
    let wroteProgress = false;
    const reviewCounts = { total: 0, accepted: 0, moved: 0, detailsPulled: 0, ignored: 0, skipped: 0 };
    const autoApprove = Boolean(opts['auto-approve']);
    const res = await syncPlaces({
      mode: sub,
      fieldPolicies,
      all: Boolean(opts.all),
      matchContact: Boolean(opts['match-contact']),
      denoms: denomArgs,
      limit: opts.limit ? Number(opts.limit) : null,
      autoApprove,
      dryRun: Boolean(opts['dry-run']),
      transformStaged: opts['verify-websites']
        ? async (changes) => (await verifyStagedAddressChanges(changes)).changes
        : null,
      onProgress: (done, total) => {
        if (done % 10 === 0 || done === total) {
          process.stdout.write(`\r  Google Places (${sub}): ${done}/${total}`);
          wroteProgress = true;
        }
      },
      onUncertain: sub === 'find' && opts.interactive
        ? async ({ church, candidates, index, total }) => {
            if (wroteProgress) {
              process.stdout.write('\n');
              wroteProgress = false;
            }
            reviewCounts.total++;
            const reply = await promptUncertainCandidate({
              church,
              candidates,
              index,
              total,
              fieldPolicies,
              autoApprove,
            });
            if (reply.accepted) reviewCounts.accepted++;
            if (reply.moved) reviewCounts.moved++;
            if (reply.detailsPulled) reviewCounts.detailsPulled++;
            if (reply.ignored) reviewCounts.ignored++;
            if (reply.skipped) reviewCounts.skipped++;
            return reply;
          }
        : null,
    });
    if (wroteProgress) console.log('');
    if (res.error) console.error(`Google Places stopped: ${res.error}`);
    const fieldSummary = Object.entries(res.fieldsUpdated).filter(([, n]) => n > 0).map(([k, n]) => `${k}: ${n}`).join(', ');
    console.log(
      `Google Places ${sub} complete: ${res.matched}/${res.candidates} matched ` +
      `(Place Details: ${res.detailsCalls}, Text Search: ${res.searchCalls}, staged: ${res.staged}, applied: ${res.applied}${fieldSummary ? `, updated: ${fieldSummary}` : ''}).`
    );
    if (reviewCounts.total > 0) {
      console.log(
        `Reviewed inline: ${reviewCounts.accepted}/${reviewCounts.total} accepted ` +
        `(${reviewCounts.moved} location update(s), ${reviewCounts.detailsPulled} details pulled), ` +
        `${reviewCounts.ignored} ignored, ${reviewCounts.skipped} skipped.`
      );
    }
    if (Object.keys(res.updatedByDenom).length) console.table(res.updatedByDenom);
    if (res.error && res.candidates === 0) process.exit(1);
    break;
  }

  case 'tui':
    await runTui();
    break;

  case 'changelog': {
    if (args[0] === 'compact') {
      const threshold = opts.threshold ? Number(opts.threshold) : 10;
      const dryRun = Boolean(opts['dry-run']);
      const res = compactChangelog({ threshold, dryRun });
      const mode = dryRun ? 'Dry run: would compact' : 'Compacted';
      console.log(`${mode} ${res.groupsCompacted} group(s) (${res.beforeCount} -> ${res.afterCount} changelog entry/entries).`);
      if (res.summaries.length) console.table(res.summaries);
      break;
    }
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
