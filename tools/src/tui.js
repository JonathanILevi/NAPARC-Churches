/**
 * Interactive terminal menu (TUI) powered by @inquirer/prompts.
 */

import { checkbox, confirm, input, select } from '@inquirer/prompts';
import { exportAll, filterMappableChurches, MY_MAPS_LIMITS, partitionLayers, sanitizeMapAddress, validateDirectory } from './export.js';
import { geocodeChurches, recheckVerifyAddressCoords } from './geocode.js';
import {
  applyPlaceCandidate,
  fetchPlaceDetails,
  isNoMapsListing,
  isStudyGroupName,
  markNoMapsListing,
  NO_MAPS_LISTING,
  searchPlaceCandidates,
  syncPlaces,
} from './places.js';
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
import {
  buildAddressChange,
  scrapeChurchWebsiteAddress,
  stageWebsiteAddressChanges,
  updateStagedChangeAddress,
  verifyStagedAddressChanges,
  verifyWebsiteAddresses,
} from './website_address.js';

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
            MapsLinks: s.filter((c) => c.google_maps_url && !isNoMapsListing(c.google_maps_url)).length,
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
        Maps: isNoMapsListing(c.google_maps_url) ? 'none' : (c.google_maps_url ? 'yes' : '-'),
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
  const verifyWebsites = await confirm({
    message: 'Double-check staged address changes against church websites?',
    default: false,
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

    let changes = computeStagedChanges(res.denomination, loadChurches(res.denomination, repoRoot), res.churches, {
      source: `directory_sync:${res.denomination.toLowerCase()}`,
      includeRemovals,
    });
    if (verifyWebsites && changes.length) {
      console.log('  Verifying address changes against church websites...');
      const verified = await verifyStagedAddressChanges(changes);
      changes = verified.changes;
      console.log(
        `  Website check: ${verified.counts.checked} checked ` +
        `(matches proposed: ${verified.counts.matches_proposed}, matches existing: ${verified.counts.matches_existing}, differs: ${verified.counts.differs_from_both}, not found: ${verified.counts.not_found}).`
      );
    }
    saveStaged(res.denomination, changes, repoRoot);
    console.log(`  Parsed ${res.churches.length} churches -> staged ${changes.length} change(s).`);
    if (autoApprove && changes.length) {
      console.log(`  Auto-approved ${applyStagedChanges(res.denomination, null, repoRoot, 'sync')} change(s).`);
    }
  }
  console.log('');
}

async function showMissingApiKeyNotice(pause = true) {
  console.log('\nGoogle Places requires a Google Maps API key with "Places API (New)" enabled.');
  console.log('Set it in your terminal before launching:');
  console.log('  export GOOGLE_MAPS_API_KEY="your-key" && npm start');
  console.log('  # or: GOOGLE_MAPS_API_KEY="your-key" npm start\n');
  if (pause && process.stdin.isTTY) {
    await input({ message: 'Press Enter to return to the menu...' });
  }
}

export async function promptUncertainCandidate({
  church,
  candidates = null,
  index = 1,
  total = 1,
  fieldPolicies = {},
  autoApprove = false,
  repoRoot = undefined,
} = {}) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY || '';
  let customQuery = null;
  let prefetched = candidates;
  let websiteCheck = null;

  while (true) {
    let found = prefetched;
    if (!found || customQuery) {
      if (!apiKey) {
        await showMissingApiKeyNotice(true);
        return { accepted: false, moved: false, detailsPulled: false, ignored: false, skipped: false, quit: true };
      }
      const res = await searchPlaceCandidates(church, { apiKey, query: customQuery });
      if (res.fatalError) {
        console.error(`\nGoogle Places stopped: ${res.fatalError}\n`);
        return { accepted: false, moved: false, detailsPulled: false, ignored: false, skipped: false, quit: true };
      }
      found = res.candidates || [];
    }

    console.log(`\n[${index}/${total}] ${church.denomination} — ${church.name}`);
    console.log(`  Current address: ${bestAddress(church) || '(none)'}`);
    console.log(`  Website: ${church.website || '(none)'} | Phone: ${church.phone || '(none)'}`);
    if (websiteCheck) {
      if (websiteCheck.websiteAddress) {
        console.log(`  Website address: ${websiteCheck.websiteAddress} (${websiteCheck.outcome}, via ${websiteCheck.method} on ${websiteCheck.foundOnUrl})`);
      } else {
        console.log(`  Website check: ${websiteCheck.outcome}${websiteCheck.error ? ` (${websiteCheck.error})` : ''}`);
      }
    }

    if (!found.length) {
      console.log('  No Google Places candidates returned.');
    } else {
      found.forEach((cand, idx) => {
        const dist = cand.distanceKm != null ? ` (${cand.distanceKm} km away)` : '';
        console.log(`  #${idx + 1}: ${cand.name} — ${cand.address || '(no address)'}${dist}`);
        if (cand.google_maps_url) console.log(`      ${cand.google_maps_url}`);
      });
    }

    const choices = [];
    found.forEach((_, idx) => {
      const n = idx + 1;
      choices.push({ name: `Accept #${n} (apply selected fields)`, value: { kind: 'accept', idx, moved: false, pullDetails: false } });
      choices.push({ name: `Accept #${n} — moved (update address & coords)`, value: { kind: 'accept', idx, moved: true, pullDetails: false } });
      choices.push({ name: `Accept #${n} — + pull phone & website`, value: { kind: 'accept', idx, moved: false, pullDetails: true } });
      choices.push({ name: `Accept #${n} — moved + pull phone & website`, value: { kind: 'accept', idx, moved: true, pullDetails: true } });
    });
    const checkSiteUrl = church.website || found.find((c) => c.website)?.website || '';
    if (checkSiteUrl) {
      choices.push({ name: 'Double-check address on church website', value: { kind: 'check-website', url: checkSiteUrl } });
    }
    choices.push({ name: 'Search again with custom query', value: { kind: 'custom' } });
    choices.push({ name: 'Skip', value: { kind: 'skip' } });
    choices.push({ name: `Ignore (set google_maps_url to "${NO_MAPS_LISTING}")`, value: { kind: 'ignore' } });
    choices.push({ name: 'Quit reviewing', value: { kind: 'quit' } });

    const choice = await select({ message: 'Action:', choices });
    if (choice.kind === 'check-website') {
      websiteCheck = await scrapeChurchWebsiteAddress({ ...church, website: choice.url });
      continue;
    }
    if (choice.kind === 'custom') {
      const q = (await input({ message: 'Custom Places search query:' })).trim();
      if (q) {
        customQuery = q;
        prefetched = null;
      }
      continue;
    }
    if (choice.kind === 'skip') {
      return { accepted: false, moved: false, detailsPulled: false, ignored: false, skipped: true, quit: false };
    }
    if (choice.kind === 'ignore') {
      const saved = markNoMapsListing(church, { autoApprove, repoRoot });
      return { accepted: false, moved: false, detailsPulled: false, ignored: saved.staged > 0, skipped: false, quit: false };
    }
    if (choice.kind === 'quit') {
      return { accepted: false, moved: false, detailsPulled: false, ignored: false, skipped: false, quit: true };
    }

    const cand = found[choice.idx];
    let details = null;
    let detailsPulled = false;
    if (choice.pullDetails && cand.place_id && (!cand.phone || !cand.website) && apiKey) {
      const dRes = await fetchPlaceDetails(cand.place_id, { apiKey, fields: ['website', 'phone'] });
      if (dRes.fatalError) {
        console.error(`  Place Details stopped: ${dRes.fatalError}`);
      } else if (dRes.place) {
        details = dRes;
        detailsPulled = true;
      }
    }
    const saved = applyPlaceCandidate(church, cand, {
      updateLocation: choice.moved,
      details,
      pullDetails: choice.pullDetails,
      fieldPolicies,
      autoApprove,
      repoRoot,
    });
    return {
      accepted: saved.staged > 0,
      moved: saved.staged > 0 && choice.moved,
      detailsPulled,
      ignored: false,
      skipped: false,
      quit: false,
    };
  }
}

export async function reviewUncertainCandidates(items, { fieldPolicies = {}, autoApprove = false, repoRoot = undefined } = {}) {
  if (!items.length) return { candidates: 0, accepted: 0, moved: 0, detailsPulled: 0, ignored: 0, skipped: 0 };

  let accepted = 0;
  let moved = 0;
  let detailsPulled = 0;
  let ignored = 0;
  let skipped = 0;

  for (let i = 0; i < items.length; i++) {
    const reply = await promptUncertainCandidate({
      church: items[i].church,
      candidates: items[i].candidates,
      index: i + 1,
      total: items.length,
      fieldPolicies,
      autoApprove,
      repoRoot,
    });
    if (reply.accepted) accepted++;
    if (reply.moved) moved++;
    if (reply.detailsPulled) detailsPulled++;
    if (reply.ignored) ignored++;
    if (reply.skipped) skipped++;
    if (reply.quit) break;
  }

  console.log(`\nPlaces review done: ${accepted} accepted (${moved} location update(s), ${detailsPulled} details pulled), ${ignored} ignored, ${skipped} skipped.\n`);
  return { candidates: items.length, accepted, moved, detailsPulled, ignored, skipped };
}

export async function reviewUnmatchedPlaces({ denoms = [], limit = null, includeNoAddress = false, autoApprove = false, repoRoot = undefined } = {}) {
  const apiKey = process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY || '';
  if (!apiKey) {
    await showMissingApiKeyNotice(true);
    return { candidates: 0, accepted: 0, moved: 0, detailsPulled: 0, ignored: 0, skipped: 0 };
  }

  const targetDenoms = denoms.length ? new Set(denoms.map((d) => d.toUpperCase())) : null;
  let list = loadChurches(null, repoRoot).filter(
    (c) =>
      c.status !== 'closed' &&
      (!targetDenoms || targetDenoms.has(c.denomination.toUpperCase())) &&
      (includeNoAddress || sanitizeMapAddress(bestAddress(c))) &&
      !c.google_maps_url &&
      !isStudyGroupName(c.name)
  );
  if (limit != null && limit > 0) list = list.slice(0, limit);
  if (!list.length) {
    console.log('All matching congregations already have a Google Maps link.\n');
    return { candidates: 0, accepted: 0, moved: 0, detailsPulled: 0, skipped: 0 };
  }
  return reviewUncertainCandidates(list.map((church) => ({ church, candidates: null })), { autoApprove, repoRoot });
}

async function placesMenu(repoRoot) {
  if (!(process.env.GOOGLE_MAPS_API_KEY || process.env.GOOGLE_GEOCODING_API_KEY)) {
    await showMissingApiKeyNotice(true);
    return;
  }

  const sub = await select({
    message: 'Google Places:',
    choices: [
      { name: 'Find Maps Listings (google_place_id & google_maps_url)', value: 'find' },
      { name: 'Sync Data from Places (website, address, phone, coords)', value: 'sync' },
      { name: 'Review Unmatched Listings (interactive — find moved churches)', value: 'review' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (sub === 'back') return;

  const allDenoms = Object.keys(SCRAPERS).sort();
  if (sub === 'review') {
    const denoms = await chooseDenoms(allDenoms, 'Which denominations to review?');
    if (denoms === null) return;
    const includeNoAddress = await confirm({ message: 'Also review churches that currently have no street address?', default: false });
    const autoApprove = await confirm({ message: 'Auto-approve accepted matches immediately?', default: true });
    await reviewUnmatchedPlaces({ denoms, includeNoAddress, autoApprove, repoRoot });
    return;
  }
  let fieldPolicies = {};
  let all = false;
  let matchContact = false;

  const promptFieldPolicies = async ({ allowEmpty, message }) => {
    const pickedFields = await checkbox({
      message,
      choices: [
        { name: 'Website (websiteUri — Enterprise SKU)', value: 'website', checked: !allowEmpty },
        { name: 'Address (formattedAddress)', value: 'address' },
        { name: 'Phone (nationalPhoneNumber — Enterprise SKU)', value: 'phone' },
        { name: 'Coordinates (lat/lng)', value: 'coords' },
      ],
    });
    if (!pickedFields.length) return allowEmpty ? {} : null;

    const policies = {};
    const labelMap = { website: 'Website', address: 'Address', phone: 'Phone', coords: 'Coordinates' };
    for (const f of pickedFields) {
      policies[f] = await select({
        message: `${labelMap[f]}:`,
        choices: [
          { name: 'Fill if missing only (default)', value: 'missing' },
          { name: 'Overwrite with Google Places data', value: 'overwrite' },
        ],
      });
    }
    return policies;
  };

  if (sub === 'find') {
    const target = await select({
      message: 'Which churches should be matched?',
      choices: [
        { name: 'Missing Google Maps URL only (default)', value: 'missing' },
        { name: 'All active churches', value: 'all' },
        { name: '<- Back', value: 'back' },
      ],
    });
    if (target === 'back') return;
    all = target === 'all';
    matchContact = await confirm({
      message: 'Also match moved churches automatically by phone/website? (Uses Enterprise fields when checking)',
      default: true,
    });
    fieldPolicies = await promptFieldPolicies({
      allowEmpty: true,
      message: 'Optional: also sync data fields on found listings (Space to toggle, Enter to skip for links only):',
    });
  } else {
    fieldPolicies = await promptFieldPolicies({
      allowEmpty: false,
      message: 'Select data fields to sync via Place Details (Space to toggle):',
    });
    if (!fieldPolicies) return;
  }

  const denoms = await chooseDenoms(allDenoms, 'Which denominations?');
  if (denoms === null) return;

  const autoApprove = await confirm({
    message: 'Auto-approve found updates immediately?',
    default: false,
  });
  const reviewUncertain = sub === 'find'
    ? await confirm({ message: 'Interactively review uncertain matches as we go?', default: true })
    : false;

  console.log(`Running Google Places (${sub})...`);
  let wroteProgress = false;
  const reviewCounts = { total: 0, accepted: 0, moved: 0, detailsPulled: 0, ignored: 0, skipped: 0 };
  const res = await syncPlaces({
    mode: sub,
    fieldPolicies,
    all,
    matchContact,
    denoms,
    autoApprove,
    repoRoot,
    onProgress: (done, total) => {
      if (done % 10 === 0 || done === total) {
        process.stdout.write(`\r  Google Places (${sub}): ${done}/${total}`);
        wroteProgress = true;
      }
    },
    onUncertain: reviewUncertain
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
          repoRoot,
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
  console.log(`Matched ${res.matched}/${res.candidates} (Details: ${res.detailsCalls}, Search: ${res.searchCalls}): staged ${res.staged}, applied ${res.applied}.`);
  if (reviewCounts.total > 0) {
    console.log(
      `Reviewed inline: ${reviewCounts.accepted}/${reviewCounts.total} accepted ` +
      `(${reviewCounts.moved} location update(s), ${reviewCounts.detailsPulled} details pulled), ` +
      `${reviewCounts.ignored} ignored, ${reviewCounts.skipped} skipped.`
    );
  }
  console.log('');
}

async function geocodeMenu(repoRoot) {
  const target = await select({
    message: 'Update Geocode — which churches should be geocoded?',
    choices: [
      { name: 'Missing coordinates only (default)', value: 'missing' },
      { name: 'Recheck coords for verify-addresses changes (keep nearby Google Places pins)', value: 'verify-changed' },
      { name: 'All churches (re-geocode existing coordinates too)', value: 'all' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (target === 'back') return;

  const allDenoms = Object.keys(SCRAPERS).sort();
  const denoms = await chooseDenoms(allDenoms, 'Which denominations?');
  if (denoms === null) return;

  let lastStage = null;
  const onProgress = (done, total, _item, stage = 'nominatim') => {
    if (lastStage && lastStage !== stage) process.stdout.write('\n');
    lastStage = stage;
    if (done % 10 === 0 || done === total) {
      const label = stage === 'google' ? 'Google fallback' : stage === 'photon' ? 'Photon fallback' : 'Nominatim fallback';
      process.stdout.write(`\r  ${label}: ${done}/${total}`);
    }
  };

  if (target === 'verify-changed') {
    console.log('Rechecking coordinates for verify-addresses changes...');
    const res = await recheckVerifyAddressCoords({ denoms, repoRoot, onProgress });
    if (lastStage) console.log('');
    console.log(
      `Rechecked ${res.total} congregation(s): ${res.matched} geocoded ` +
      `(restored old: ${res.restoredOld}, kept old: ${res.keptOld}, updated: ${res.updated}, filled: ${res.filled}, not found: ${res.notFound}).\n`
    );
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
      console.warn(`WARN: Address not found for [${w.denomination}] ${w.name}: "${w.address}"`);
    }
    if (res.warnings.length) console.log('');
    if (res.googleError) console.warn(`Google Geocoding stopped: ${res.googleError}\n`);
    return;
  }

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
  const res = await geocodeChurches({
    denoms,
    all: target === 'all',
    censusOnly: provider === 'census',
    repoRoot,
    onProgress,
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

/** Interactively review website address discrepancies, missing fills, and venue enrichments. */
export async function reviewWebsiteAddressResults(
  results,
  churches,
  { autoApprove = false, dryRun = false, repoRoot = undefined } = {}
) {
  const actionable = results.filter((r) => ['mismatch', 'missing_filled', 'venue_enrichment'].includes(r.outcome));
  if (!actionable.length) {
    console.log('No mismatches, missing addresses, or venue enrichments to review.\n');
    return { total: 0, staged: 0, applied: 0, skipped: 0 };
  }

  const byId = new Map(churches.map((c) => [c.id, c]));
  let staged = 0;
  let applied = 0;
  let skipped = 0;

  for (let i = 0; i < actionable.length; i++) {
    const r = actionable[i];
    const church = byId.get(r.church_id);
    if (!church) continue;

    console.log(`\n[${i + 1}/${actionable.length}] [${r.denomination}] ${r.church_name} (${r.outcome})`);
    console.log(`  Website:         ${r.website}`);
    console.log(`  Found on:        ${r.foundOnUrl || r.website} (${r.method}, confidence ${r.confidence})`);
    console.log(`  Current address: ${r.existingAddress || '(none)'}`);
    console.log(`  Website address: ${r.websiteAddress}`);
    if (r.candidates?.length > 1) {
      r.candidates.slice(1, 3).forEach((alt, idx) => {
        console.log(`  Other candidate #${idx + 2}: ${alt.address} (${alt.method})`);
      });
    }

    const choices = [
      { name: 'Accept website address', value: 'accept' },
    ];
    if (r.candidates?.length > 1) {
      r.candidates.slice(1, 3).forEach((alt, idx) => {
        choices.push({ name: `Accept candidate #${idx + 2}: ${alt.address}`, value: `accept-alt-${idx + 1}` });
      });
    }
    choices.push(
      { name: 'Enter custom address manually', value: 'custom' },
      { name: 'Skip', value: 'skip' },
      { name: 'Quit', value: 'quit' }
    );

    const action = await select({ message: 'Action:', choices });
    if (action === 'quit') break;
    if (action === 'skip') {
      skipped++;
      continue;
    }

    let finalAddr = '';
    if (action === 'accept') {
      finalAddr = r.websiteAddress;
    } else if (action.startsWith('accept-alt-')) {
      const altIdx = Number(action.replace('accept-alt-', ''));
      finalAddr = r.candidates[altIdx]?.address || r.websiteAddress;
    } else if (action === 'custom') {
      finalAddr = (await input({ message: 'Custom worship_address:' })).trim();
      if (!finalAddr) {
        skipped++;
        continue;
      }
    }

    const change = buildAddressChange(church, finalAddr, {
      source: 'website_scrape',
      note: `Website address review (${r.outcome}, ${r.method}) from ${r.foundOnUrl || r.website}`,
    });
    if (!change) {
      skipped++;
      continue;
    }

    if (!dryRun) {
      saveStaged(church.denomination, [...loadStaged(church.denomination, repoRoot), change], repoRoot);
      if (autoApprove) {
        applied += applyStagedChanges(church.denomination, new Set([change.change_id]), repoRoot, 'verify-addresses');
      }
    }
    staged++;
  }

  console.log(`\nWebsite address review complete: ${staged} staged (${applied} applied), ${skipped} skipped.\n`);
  return { total: actionable.length, staged, applied, skipped };
}

async function verifyAddressesMenu(repoRoot) {
  const scope = await select({
    message: 'Verify Addresses from Church Websites — which churches?',
    choices: [
      { name: 'All active churches with a website (double-check & fill missing)', value: 'all' },
      { name: 'Missing worship address only (with a website)', value: 'missing' },
      { name: '<- Back', value: 'back' },
    ],
  });
  if (scope === 'back') return;

  const allChurches = loadChurches(null, repoRoot);
  const allDenoms = [...new Set(allChurches.map((c) => c.denomination))].sort();
  const denoms = await chooseDenoms(allDenoms, 'Select denomination(s):');
  if (denoms === null) return;

  const denomSet = denoms.length ? new Set(denoms) : null;
  let churches = allChurches.filter(
    (c) =>
      c.status !== 'closed' &&
      c.website &&
      (!denomSet || denomSet.has(c.denomination)) &&
      (scope === 'all' || !c.worship_address)
  );

  const limitStr = (await input({ message: 'Max churches to check (leave blank for all):' })).trim();
  const limit = Number(limitStr);
  if (limitStr && Number.isFinite(limit) && limit > 0) churches = churches.slice(0, limit);

  if (!churches.length) {
    console.log('No matching churches with websites found.\n');
    return;
  }

  console.log(`Checking addresses on ${churches.length} church website(s)...`);
  const results = await verifyWebsiteAddresses(churches, {
    onProgress: (_res, done, total) => {
      if (done % 10 === 0 || done === total) {
        process.stdout.write(`\r  Progress: ${done}/${total}`);
      }
    },
  });
  console.log('\n');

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

  const mismatches = results.filter((r) => r.outcome === 'mismatch');
  if (mismatches.length) {
    console.log(`Sample mismatches (${Math.min(15, mismatches.length)} of ${mismatches.length}):`);
    console.table(mismatches.slice(0, 15).map((r) => ({
      Denom: r.denomination,
      Church: r.church_name,
      Existing: r.existingAddress,
      Website: r.websiteAddress,
      Method: r.method,
    })));
  }

  const actionableCount = results.filter((r) => ['mismatch', 'missing_filled', 'venue_enrichment'].includes(r.outcome)).length;
  if (!actionableCount) return;

  const nextAction = await select({
    message: `${actionableCount} actionable result(s) found. Next step:`,
    choices: [
      { name: 'Review interactively one by one', value: 'interactive' },
      { name: 'Stage all mismatches, missing fills, and venue enrichments', value: 'stage-all' },
      { name: 'Stage mismatches only', value: 'stage-mismatches' },
      { name: 'Done (do not stage)', value: 'done' },
    ],
  });

  if (nextAction === 'interactive') {
    const autoApprove = await confirm({ message: 'Auto-approve accepted updates immediately?', default: false });
    await reviewWebsiteAddressResults(results, churches, { autoApprove, repoRoot });
  } else if (nextAction === 'stage-all' || nextAction === 'stage-mismatches') {
    const grouped = stageWebsiteAddressChanges(results, churches, {
      includeMismatches: true,
      includeMissing: nextAction === 'stage-all',
      includeVenue: nextAction === 'stage-all',
    });
    let total = 0;
    for (const [denom, list] of Object.entries(grouped)) {
      saveStaged(denom, [...loadStaged(denom, repoRoot), ...list], repoRoot);
      total += list.length;
    }
    console.log(`Staged ${total} address update(s) for review.\n`);
  }
}

async function websitesMenu(repoRoot) {
  while (true) {
    const sub = await select({
      message: 'Websites — check links & verify addresses:',
      choices: [
        { name: 'Scrape & Verify Addresses from Websites', value: 'verify-addresses' },
        { name: 'Check Website Links (redirects & broken URLs)', value: 'check-links' },
        { name: '<- Back', value: 'back' },
      ],
    });
    if (sub === 'back') return;
    if (sub === 'verify-addresses') await verifyAddressesMenu(repoRoot);
    else if (sub === 'check-links') await checkWebsitesMenu(repoRoot);
  }
}

/**
 * Interactively review a single staged change with live website double-checking.
 * Returns 'approved' | 'rejected' | 'skipped' | 'quit'.
 */
export async function reviewSingleStagedChange(ch, repoRoot = undefined) {
  let current = ch;
  let liveCheck = null;

  while (true) {
    console.log(`\n${current.action.toUpperCase()} [${current.denomination}] ${current.church_name} (${current.source})`);
    for (const d of current.diffs || []) console.log(`  ${d.field}: ${d.old || '(empty)'} -> ${d.new || '(empty)'}`);
    if (current.website_check) {
      const wc = current.website_check;
      console.log(`  website_check: ${wc.verdict}${wc.website_address ? ` -> ${wc.website_address}` : ''} (${wc.website || '-'})`);
    }
    if (liveCheck) {
      if (liveCheck.websiteAddress) {
        console.log(`  Live website address: ${liveCheck.websiteAddress} (${liveCheck.outcome}, ${liveCheck.method} on ${liveCheck.foundOnUrl})`);
      } else {
        console.log(`  Live website check:   ${liveCheck.outcome}${liveCheck.error ? ` (${liveCheck.error})` : ''}`);
      }
    }

    const touchesAddress = current.action === 'add' || (current.diffs || []).some((d) => d.field === 'worship_address');
    const siteUrl = current.proposed?.website || '';
    const choices = [{ name: 'Approve', value: 'approve' }];

    if (liveCheck?.websiteAddress) {
      choices.push({ name: 'Approve using live website address', value: 'approve-website' });
    }
    if (touchesAddress && siteUrl && !liveCheck) {
      choices.push({ name: 'Double-check address on church website', value: 'check-website' });
    }
    choices.push(
      { name: 'Reject', value: 'reject' },
      { name: 'Skip', value: 'skip' },
      { name: 'Stop reviewing', value: 'stop' }
    );

    const decision = await select({ message: 'Decision:', choices });
    if (decision === 'check-website') {
      liveCheck = await scrapeChurchWebsiteAddress({
        id: current.church_id,
        denomination: current.denomination,
        name: current.church_name,
        website: siteUrl,
        worship_address: current.proposed?.worship_address || '',
      });
      continue;
    }

    if (decision === 'approve') {
      applyStagedChanges(current.denomination, new Set([current.change_id]), repoRoot);
      return 'approved';
    }

    if (decision === 'approve-website') {
      const targetAddr = liveCheck.websiteAddress;
      const existingChurch = loadChurches(current.denomination, repoRoot).find((c) => c.id === current.church_id) || null;
      const updated = updateStagedChangeAddress(current, targetAddr, existingChurch);
      const allStagedForDenom = loadStaged(current.denomination, repoRoot);
      saveStaged(
        current.denomination,
        allStagedForDenom.map((item) => (item.change_id === current.change_id ? updated : item)),
        repoRoot
      );
      applyStagedChanges(current.denomination, new Set([current.change_id]), repoRoot);
      return 'approved';
    }

    if (decision === 'reject') {
      rejectStagedChanges(current.denomination, new Set([current.change_id]), repoRoot);
      return 'rejected';
    }
    if (decision === 'stop') return 'quit';
    return 'skipped';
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
    const outcome = await reviewSingleStagedChange(ch, repoRoot);
    if (outcome === 'quit') break;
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
        { name: '5. Websites (Check Links & Verify Addresses)', value: 'websites' },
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
    else if (action === 'websites') await websitesMenu(repoRoot);
    else if (action === 'review-changelog') await reviewAndChangelogMenu(repoRoot);
    else if (action === 'export') await exportMenu(repoRoot);
  }
}
