import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as cheerio from 'cheerio';
import { exportAll, hexToKmlColor, MY_MAPS_COLUMNS, MY_MAPS_LIMITS, partitionLayers, sanitizeMapAddress } from '../src/export.js';
import { geocodeChurches, simplifyForGeocode, splitUsAddress } from '../src/geocode.js';
import { appendEvents, compactChangelog, inferEventCommand, loadChurches, loadStaged, readEvents, saveChurches, saveStaged } from '../src/store.js';
import { applyStagedChanges, checkWebsites, computeStagedChanges, rejectStagedChanges, SCRAPERS, scrapeDirectory, stageRedirectFixes } from '../src/sync.js';
import { parseCanrcListHtml } from '../src/scrapers/canrc.js';
import { parseErqHtml } from '../src/scrapers/erq.js';
import { parseFrcnaJson } from '../src/scrapers/frcna.js';
import { parseKpcaBoardPage } from '../src/scrapers/kpca.js';
import { parseOpcPoints } from '../src/scrapers/opc.js';
import { parseRcusMarkers } from '../src/scrapers/rcus.js';
import { parseRpcnaListHtml } from '../src/scrapers/rpcna.js';
import { parseUrcnaHtml } from '../src/scrapers/urcna.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'church-dir-test-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('computeStagedChanges, reject, apply, and changelog logging', () =>
  withTempDir((tmp) => {
    const existing = [
      { id: 'opc-grace-pa', name: 'Grace OPC', denomination: 'OPC', worship_address: '10 Old Rd, PA', website: 'https://graceopc.org', status: 'active' },
      { id: 'opc-closed-pa', name: 'Closed OPC', denomination: 'OPC', worship_address: '99 Gone St, PA', status: 'active' },
    ];
    saveChurches('OPC', existing, tmp);
    const fetched = [
      { id: 'f1', name: 'Grace OPC', denomination: 'OPC', worship_address: '20 New Rd, PA', website: 'https://graceopc.org' },
      { id: 'f2', name: 'Hope OPC', denomination: 'OPC', worship_address: '50 Hope Ln, PA', website: 'https://hopeopc.org' },
    ];
    const changes = computeStagedChanges('OPC', existing, fetched, { source: 'test_sync' });
    saveStaged('OPC', changes, tmp);
    assert.deepEqual(new Set(changes.map((c) => c.action)), new Set(['update', 'add', 'remove']));

    const removeId = changes.find((c) => c.action === 'remove').change_id;
    rejectStagedChanges('OPC', new Set([removeId]), tmp);
    assert.equal(applyStagedChanges('OPC', null, tmp), 2);
    assert.equal(loadStaged('OPC', tmp).length, 0);

    const byName = Object.fromEntries(loadChurches('OPC', tmp).map((c) => [c.name, c]));
    assert.equal(byName['Grace OPC'].worship_address, '20 New Rd, PA');
    assert.ok(byName['Hope OPC']);
    assert.ok(byName['Closed OPC']);
    assert.equal(readEvents({ repoRoot: tmp }).length, 2);
  }));

test('partitionLayers preserves separate denomination layers up to 10, sorts largest first, and merges smartly', () => {
  const denoms = ['PCA', 'OPC', 'ARPC', 'URCNA', 'RPCNA', 'CanRC', 'RCUS', 'FRCNA', 'HRC', 'PresRC', 'ERQ'];
  const sample = [
    ...denoms.map((d, i) => ({ id: `${d}-${i}`, name: `${d} Church`, denomination: d, status: 'active' })),
    { id: 'pca-extra-1', name: 'PCA Extra 1', denomination: 'PCA', status: 'active' },
    { id: 'pca-extra-2', name: 'PCA Extra 2', denomination: 'PCA', status: 'active' },
  ];
  const layers = partitionLayers(sample);
  assert.equal(layers.length, 10);
  assert.equal(layers[0].name, 'PCA');
  assert.equal(layers[0].churches.length, 3);
  assert.ok(layers.some((l) => l.name === 'CanRC / AmerRC' && l.churches.length === 1));
  assert.ok(layers.some((l) => l.name === 'FRCNA / HRC' && l.churches.length === 2));
  assert.ok(layers.some((l) => l.name === 'OPC'));
});

test('sanitizeMapAddress repairs split ZIPs and filters PO-Box-only or placeholder addresses', () => {
  assert.equal(sanitizeMapAddress('6 Liberty Square #334 Boston MA 0 2109'), '6 Liberty Square #334 Boston MA 02109');
  assert.equal(sanitizeMapAddress('1344 Ave FD Roosevelt Suite 2 San Juan PR 0 0 920'), '1344 Ave FD Roosevelt Suite 2 San Juan PR 00920');
  assert.equal(sanitizeMapAddress('101 N Zion St, PO Box 639, Winnsboro, SC, 29180-0639'), '101 N Zion St, Winnsboro, SC, 29180-0639');
  assert.equal(sanitizeMapAddress('200 Church St, Box 420, New Windsor, MD, 21776'), '200 Church St, New Windsor, MD, 21776');
  assert.equal(sanitizeMapAddress('P.O. Box 9101 Russellville AR 72811'), '');
  assert.equal(sanitizeMapAddress('TBD'), '');
});

test('exportAll respects Google My Maps limits, excludes unmappable churches, and uses KML AABBGGRR color', () =>
  withTempDir((tmp) => {
    assert.equal(hexToKmlColor('#1976D2'), 'ffd27619');
    const pca = [
      ...Array.from({ length: 2100 }, (_, i) => ({
        id: `pca-${i}`,
        name: `${String.fromCharCode(65 + (i % 26))} Church ${i}`,
        denomination: 'PCA',
        worship_address: i % 5 === 0 ? '' : `${i} Worship Ave, Boston, MA 0 2109`,
        mailing_address: i % 5 === 0 ? `${i} Mail St, TX` : '',
        status: 'active',
      })),
      { id: 'pca-pobox', name: 'PO Box PCA', denomination: 'PCA', worship_address: 'P.O. Box 9101 Russellville AR 72811', status: 'active' },
      { id: 'pca-empty', name: 'Empty PCA', denomination: 'PCA', worship_address: '', mailing_address: '', status: 'active' },
    ];
    const opc = Array.from({ length: 200 }, (_, i) => ({
      id: `opc-${i}`,
      name: `OPC ${i}`,
      denomination: 'OPC',
      worship_address: `${i} Spruce St, PA`,
      latitude: 40.0,
      longitude: -76.0,
      status: 'active',
    }));
    saveChurches('PCA', pca, tmp);
    saveChurches('OPC', opc, tmp);
    saveChurches('CanRC', [
      { id: 'canrc-1', name: 'Lynden American Reformed Church', denomination: 'CanRC', worship_address: '8868 Northwood Rd, Lynden, WA', latitude: 48.96, longitude: -122.4, status: 'active' },
      { id: 'canrc-2', name: 'Abbotsford Canadian Reformed Church', denomination: 'CanRC', worship_address: '33947 King Rd, Abbotsford, BC', latitude: 49.03, longitude: -122.28, status: 'active' },
    ], tmp);

    const res = exportAll({ repoRoot: tmp });
    assert.equal(res.layers.length, 4);
    assert.ok(res.layers.length <= MY_MAPS_LIMITS.layers);

    let totalCsvRows = 0;
    for (const csvPath of res.myMapsCsvs) {
      const lines = fs.readFileSync(csvPath, 'utf8').trim().split('\n');
      assert.equal(lines[0], MY_MAPS_COLUMNS.join(','));
      assert.ok(lines.length - 1 <= MY_MAPS_LIMITS.rowsPerLayer);
      totalCsvRows += lines.length - 1;
    }
    assert.equal(totalCsvRows, 2302);
    assert.ok(totalCsvRows * MY_MAPS_COLUMNS.length <= MY_MAPS_LIMITS.cells);

    const $tpl = cheerio.load(fs.readFileSync(res.templateKml, 'utf8'), { xmlMode: true });
    assert.equal($tpl('Folder').length, res.layers.length);
    assert.ok($tpl('Placemark').length >= res.layers.length);
    assert.ok($tpl('Style').length >= 2);

    let batchFolders = 0;
    let batchPlacemarks = 0;
    for (const batchPath of res.batchKmls) {
      const $b = cheerio.load(fs.readFileSync(batchPath, 'utf8'), { xmlMode: true });
      const count = $b('Placemark').length;
      assert.ok(count > 0 && count <= MY_MAPS_LIMITS.rowsPerLayer);
      batchFolders += $b('Folder').length;
      batchPlacemarks += count;
    }
    assert.equal(batchFolders, res.layers.length);
    assert.equal(batchPlacemarks, 2302);

    assert.equal(res.myMapsKmls.length, res.layers.length);
    let totalKmlPlacemarks = 0;
    for (const kmlPath of res.myMapsKmls) {
      const $kml = cheerio.load(fs.readFileSync(kmlPath, 'utf8'), { xmlMode: true });
      const count = $kml('Placemark').length;
      assert.ok(count > 0 && count <= MY_MAPS_LIMITS.rowsPerLayer);
      assert.equal($kml('Placemark > description').length, 0);
      assert.ok($kml('Placemark ExtendedData Data[name="Denomination"]').length === count);
      assert.ok($kml('Placemark ExtendedData Data[name="Denom Acronym"]').length === count);
      assert.ok($kml('Placemark ExtendedData Data[name="Address"]').length === count);
      if (kmlPath.endsWith('canrc.kml')) {
        assert.equal($kml('Document > name').text(), 'CanRC / AmerRC');
        const acronyms = $kml('Placemark ExtendedData Data[name="Denom Acronym"] value').map((_, el) => $kml(el).text()).get();
        assert.deepEqual(acronyms.sort(), ['AmerRC', 'CanRC']);
        const colors = new Set($kml('Placemark Style IconStyle color').map((_, el) => $kml(el).text()).get());
        assert.deepEqual([...colors], ['ffbdbdbd']);
      }
      totalKmlPlacemarks += count;
    }
    assert.equal(totalKmlPlacemarks, 2302);

    assert.equal(res.skipped.length, 2);
    assert.equal(fs.existsSync(res.skippedCsv), true);
    const geo = JSON.parse(fs.readFileSync(res.geojson, 'utf8'));
    assert.equal(geo.features.length, 2304);
  }));

test('custom per-denomination scrapers and mocked fetch website checker', async () =>
  withTempDir(async (tmp) => {
    assert.equal(Object.keys(SCRAPERS).length, 13);

    // RCUS WP Go Maps JSON
    const rcusFile = path.join(tmp, 'rcus.json');
    fs.writeFileSync(rcusFile, JSON.stringify([{
      title: 'Grace Reformed Church',
      address: '3320 North 2nd Street, Rogers, AR, USA',
      lat: '36.35',
      lng: '-94.12',
      description: '<p>Tel: 479-372-1108<br>Email: info@gracereformednwa.com<br><a href="https://www.gracereformednwa.com/">site</a></p>',
    }]));
    const rcusRes = await scrapeDirectory('RCUS', { htmlFile: rcusFile });
    assert.equal(rcusRes.churches[0].name, 'Grace Reformed Church');
    assert.equal(rcusRes.churches[0].website, 'https://www.gracereformednwa.com/');
    assert.equal(parseRcusMarkers([]).length, 0);

    // FRCNA /api/churches/ JSON
    const frcna = parseFrcnaJson({ data: [{ name: 'Abbotsford', address: '3366 Mt. Lehman Rd.', city: 'Abbotsford', state: 'BC', latitude: 49.06, longitude: -122.38 }] });
    assert.equal(frcna[0].name, 'Abbotsford Free Reformed Church');
    assert.equal(frcna[0].worship_address, '3366 Mt. Lehman Rd., Abbotsford, BC');

    // URCNA mapList.push(...)
    const urcna = parseUrcnaHtml('mapList.push({ name : "Adoration URC", lat: "43.17", lng: "-79.39", address : "4402 Victoria Ave Vineland ON Canada", phone : "(905) 380-0914", email : "clerk@adorationurc.ca", website : "www.adorationurc.ca" });');
    assert.equal(urcna[0].website, 'https://www.adorationurc.ca');
    assert.equal(urcna[0].worship_address, '4402 Victoria Ave Vineland ON');

    // OPC AddPointQ(...)
    const opc = parseOpcPoints(`AddPointQ('40.10','-75.17','734 Willow Grove Ave','<h5>Calvary</h5><h6>Meeting At</h6><p class="ibfix">734 Willow Grove Ave.<br />Glenside PA</p><h6>Contact</h6><p class="ibfix">Phone: 215-884-0912<br />Email: s&#64;opc.org</p><a href="http://calvaryopc.org">site</a>','L','blue','Glenside, PA','CALVARY');`, 'Philadelphia');
    assert.equal(opc[0].presbytery, 'Philadelphia');
    assert.equal(opc[0].email, 's@opc.org');

    // RPCNA table + eeEncEmail decoding
    const rpcna = parseRpcnaListHtml(`<table class="table"><tbody><tr><td><a href="/congregations/info/all-saints">All Saints RP Church</a></td><td>Ontario, CA</td><td><script>var l=['>','a','/','<',' 103',' 114',' 111',' 46',' 120',' 64',' 105','>','"','mailto:i@x.org'];</script></td></tr></tbody></table>`);
    assert.equal(rpcna[0].name, 'All Saints RP Church');
    assert.equal(rpcna[0].email, 'i@x.org');

    // CanRC var churches + ERQ cards + KPCA board
    assert.equal(parseCanrcListHtml('<script>var churches = [{"name":"Cloverdale","slug":"cloverdale","worship_latitude":"49.1","worship_longitude":"-122.7"}]\n</script>')[0].slug, 'cloverdale');
    assert.equal(parseErqHtml('<a href="https://beauce.erq.qc.ca"><h3>Église de Beauce</h3><p>470, 27E rue, Saint-Georges, QC</p></a>')[0].name, 'Église de Beauce');
    assert.equal(parseKpcaBoardPage('<table><tr><td class="subject"><span class="small"><a href="#">중부</a></span><a href="board.php?bo_table=m5_1&wr_id=1">세계로제자교회</a></td></tr></table>').rows[0].presbytery, '중부');

    const mockFetch = async (url) => {
      if (url.includes('ok.example')) return { status: 200, url };
      if (url.includes('old.example')) return { status: 200, url: 'https://new.example/' };
      return { status: 404, url };
    };
    const churches = [
      { id: 'c1', name: 'OK', denomination: 'OPC', website: 'https://ok.example/' },
      { id: 'c2', name: 'Moved', denomination: 'OPC', website: 'https://old.example/' },
      { id: 'c3', name: 'Broken', denomination: 'OPC', website: 'https://bad.example/' },
      { id: 'c4', name: 'Missing', denomination: 'OPC', website: '' },
    ];
    const results = await checkWebsites(churches, { fetchImpl: mockFetch });
    assert.deepEqual(
      Object.fromEntries(results.map((r) => [r.church_id, r.outcome])),
      { c1: 'ok', c2: 'redirect', c3: 'broken', c4: 'missing' }
    );
    const staged = stageRedirectFixes(results, churches);
    assert.equal(staged.OPC[0].diffs[0].new, 'https://new.example/');
  }));

test('simplifyForGeocode, splitUsAddress, and geocodeChurches work offline with mocked Census, Nominatim, Photon, and Google', async () =>
  withTempDir(async (tmp) => {
    assert.equal(
      simplifyForGeocode('1525 Zane Whitson Dr, Meets at Harmon Memorial Church, Erwin, TN, 37601-1843'),
      '1525 Zane Whitson Dr, Erwin, TN, 37601-1843'
    );
    assert.equal(
      simplifyForGeocode('4255 Wade Green Rd NW Suite 515 Kennesaw GA 30144'),
      '4255 Wade Green Rd NW Kennesaw GA 30144'
    );
    assert.equal(
      simplifyForGeocode('848 Co Rd. 59 Mize MS 39116'),
      '848 County Road 59 Mize MS 39116'
    );
    assert.deepEqual(splitUsAddress('974 Neely\'s Creek Rd, Rock Hill, Sc, 29730'), {
      street: '974 Neely\'s Creek Rd',
      city: 'Rock Hill',
      state: 'SC',
      zip: '29730',
    });
    assert.deepEqual(splitUsAddress('3426 Bank St. Baltimore MD 21224'), {
      street: '3426 Bank St.',
      city: 'Baltimore',
      state: 'MD',
      zip: '21224',
    });
    assert.deepEqual(splitUsAddress('200 Church St, New Windsor, MD, 21776'), {
      street: '200 Church St',
      city: 'New Windsor',
      state: 'MD',
      zip: '21776',
    });
    assert.equal(splitUsAddress('470, 27E rue, Saint-Georges, Quebec G5Y 4J9'), null);

    saveChurches('PCA', [
      { id: 'pca-1', name: 'Abbott PCA', denomination: 'PCA', worship_address: '3426 Bank St. Baltimore MD 21224', status: 'active' },
      { id: 'pca-2', name: 'Fuzzy PCA', denomination: 'PCA', worship_address: '100 Fuzzy Ln, Nowhere, TX 75001', status: 'active' },
      { id: 'pca-3', name: 'Rural PCA', denomination: 'PCA', worship_address: '8665 Hwy 493, Bailey, MS 39320', status: 'active' },
    ], tmp);
    saveChurches('ERQ', [{ id: 'erq-1', name: 'Beauce ERQ', denomination: 'ERQ', worship_address: '470, 27E rue, Saint-Georges, QC', status: 'active' }], tmp);

    const mockFetch = async (url) => {
      if (url.includes('geocoding.geo.census.gov')) {
        return { ok: true, text: async () => '"pca-1","3426 Bank St., Baltimore, MD, 21224","Match","Exact","3426 Bank St, Baltimore, MD, 21224","-76.569,39.286","123","L"\n' };
      }
      if (url.includes('photon.komoot.io')) {
        if (url.includes('Fuzzy')) {
          return {
            ok: true,
            json: async () => ({
              features: [
                { properties: { countrycode: 'DE' }, geometry: { coordinates: [13.4, 52.5] } },
                { properties: { countrycode: 'US' }, geometry: { coordinates: [-96.797, 32.7767] } },
              ],
            }),
          };
        }
        return { ok: true, json: async () => ({ features: [] }) };
      }
      if (url.includes('maps.googleapis.com')) {
        return {
          ok: true,
          json: async () => ({
            status: 'OK',
            results: [{ geometry: { location: { lat: 35.123456, lng: -80.654321 } } }],
          }),
        };
      }
      if (url.includes('Saint-Georges')) {
        return { ok: true, json: async () => [{ lat: '46.1201', lon: '-70.6692' }] };
      }
      return { ok: true, json: async () => [] };
    };

    const res = await geocodeChurches({ repoRoot: tmp, fetchImpl: mockFetch, delayMs: 0, googleApiKey: 'test-key' });
    assert.equal(res.censusMatched, 1);
    assert.equal(res.nominatimMatched, 1);
    assert.equal(res.photonMatched, 1);
    assert.equal(res.googleMatched, 1);
    assert.equal(res.totalMatched, 4);

    const pcas = loadChurches('PCA', tmp);
    const pca1 = pcas.find((c) => c.id === 'pca-1');
    const pca2 = pcas.find((c) => c.id === 'pca-2');
    const pca3 = pcas.find((c) => c.id === 'pca-3');
    assert.equal(pca1.latitude, 39.286);
    assert.equal(pca1.longitude, -76.569);
    assert.equal(pca2.latitude, 32.7767);
    assert.equal(pca2.longitude, -96.797);
    assert.equal(pca3.latitude, 35.123456);
    assert.equal(pca3.longitude, -80.654321);
    const [erq] = loadChurches('ERQ', tmp);
    assert.equal(erq.latitude, 46.1201);
  }));

test('computeStagedChanges clears stale coordinates on address change and exportAll can exclude ungeocoded churches', () =>
  withTempDir((tmp) => {
    const existing = [
      { id: 'opc-1', name: 'Grace OPC', denomination: 'OPC', worship_address: '10 Old Rd, PA', latitude: 40.1, longitude: -76.2, status: 'active' },
      { id: 'opc-2', name: 'Hope OPC', denomination: 'OPC', worship_address: '20 Same Rd, PA', latitude: 40.2, longitude: -76.3, status: 'active' },
    ];
    const fetched = [
      { id: 'opc-1', name: 'Grace OPC', denomination: 'OPC', worship_address: '99 Moved Rd, PA' },
      { id: 'opc-2', name: 'Hope OPC', denomination: 'OPC', worship_address: '20 Same Rd, PA', latitude: 40.5, longitude: -76.6 },
    ];
    const changes = computeStagedChanges('OPC', existing, fetched);
    const c1 = changes.find((c) => c.church_id === 'opc-1');
    assert.equal(c1.proposed.latitude, null);
    assert.equal(c1.proposed.longitude, null);
    const c2 = changes.find((c) => c.church_id === 'opc-2');
    assert.equal(c2.proposed.latitude, 40.5);

    saveChurches('OPC', [
      { id: 'opc-geo', name: 'Geocoded OPC', denomination: 'OPC', worship_address: '1 Main St, PA', latitude: 40.1, longitude: -76.2, status: 'active' },
      { id: 'opc-nogeo', name: 'Address Only OPC', denomination: 'OPC', worship_address: '2 Side St, PA', status: 'active' },
    ], tmp);
    const res = exportAll({ includeAddressOnly: false, repoRoot: tmp });
    assert.equal(res.skipped.length, 1);
    assert.equal(res.skipped[0].reason, 'missing_coordinates');
    const $kml = cheerio.load(fs.readFileSync(res.myMapsKmls[0], 'utf8'), { xmlMode: true });
    assert.equal($kml('Placemark').length, 1);
  }));

test('compactChangelog combines >10 same-day/command/action events without mixing commands or actions', () =>
  withTempDir((tmp) => {
    const syncUpdates = Array.from({ length: 12 }, (_, i) => ({
      timestamp: `2026-12-15T06:00:${String(i).padStart(2, '0')}Z`,
      action: 'update',
      command: 'sync',
      denomination: i % 2 === 0 ? 'PCA' : 'OPC',
      church_id: `ch-${i}`,
      diffs: [{ field: i % 3 === 0 ? 'website' : 'worship_address', old: 'a', new: 'b' }],
      source: 'directory_sync:test',
      summary: 'Updated 1 field(s)',
    }));
    const syncAdds = Array.from({ length: 3 }, (_, i) => ({
      timestamp: `2026-12-15T06:10:0${i}Z`,
      action: 'add',
      command: 'sync',
      denomination: 'PCA',
      church_id: `add-${i}`,
      diffs: [{ field: 'name', old: null, new: 'New Church' }],
      source: 'directory_sync:test',
      summary: 'Added congregation',
    }));
    const siteUpdates = [
      {
        timestamp: '2026-12-15T06:20:00Z',
        action: 'update',
        denomination: 'OPC',
        church_id: 'site-1',
        diffs: [{ field: 'website', old: 'http://a', new: 'https://a' }],
        source: 'website_check',
        summary: 'Redirected',
      },
    ];
    const geocodeVerifies = Array.from({ length: 11 }, (_, i) => ({
      timestamp: `2026-12-15T07:00:${String(i).padStart(2, '0')}Z`,
      action: 'verify',
      denomination: i % 2 === 0 ? 'ARPC' : 'PCA',
      source: 'geocoder',
      summary: 'Geocoded coordinates for 1 congregation(s)',
    }));

    appendEvents([...syncUpdates, ...syncAdds, ...siteUpdates, ...geocodeVerifies], tmp);
    const res = compactChangelog({ threshold: 10, repoRoot: tmp });
    assert.equal(res.beforeCount, 27);
    assert.equal(res.afterCount, 6); // 1 compacted sync/update + 3 sync/add + 1 check-sites/update + 1 compacted geocode/verify
    assert.equal(res.groupsCompacted, 2);

    const events = readEvents({ repoRoot: tmp });
    const compactedUpdate = events.find((e) => e.compacted && e.action === 'update');
    assert.equal(compactedUpdate.command, 'sync');
    assert.equal(compactedUpdate.event_count, 12);
    assert.deepEqual(compactedUpdate.denominations, ['OPC', 'PCA']);
    assert.deepEqual(compactedUpdate.fields_touched, ['website', 'worship_address']);

    const compactedVerify = events.find((e) => e.compacted && e.action === 'verify');
    assert.equal(compactedVerify.command, 'geocode');
    assert.equal(compactedVerify.event_count, 11);
    assert.deepEqual(compactedVerify.denominations, ['ARPC', 'PCA']);
    assert.deepEqual(compactedVerify.fields_touched, ['latitude', 'longitude']);

    const siteEv = events.find((e) => !e.compacted && e.church_id === 'site-1');
    assert.equal(inferEventCommand(siteEv), 'check-sites');
    assert.equal(readEvents({ denom: 'OPC', repoRoot: tmp }).some((e) => e.compacted && e.action === 'update'), true);

    const md = fs.readFileSync(path.join(tmp, 'CHANGELOG.md'), 'utf8');
    assert.match(md, /\*\*UPDATE\*\* \(`sync`\)/);
    assert.match(md, /\*\*VERIFY\*\* \(`geocode`\)/);
    assert.match(md, /OPC, PCA/);
  }));
