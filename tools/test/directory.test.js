import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as cheerio from 'cheerio';
import { exportAll, hexToKmlColor, MY_MAPS_COLUMNS, MY_MAPS_LIMITS, partitionLayers, sanitizeMapAddress } from '../src/export.js';
import { geocodeChurches, simplifyForGeocode, splitUsAddress } from '../src/geocode.js';
import {
  applyPlaceCandidate,
  buildPlacesFieldMask,
  canonicalChurchName,
  extractStateOrProvince,
  markNoMapsListing,
  matchPlaceToChurch,
  NO_MAPS_LISTING,
  searchPlaceCandidates,
  syncPlaces,
} from '../src/places.js';
import { appendEvents, compactChangelog, inferEventCommand, loadChurches, loadStaged, readEvents, saveChurches, saveStaged } from '../src/store.js';
import { applyStagedChanges, checkWebsites, computeStagedChanges, rejectStagedChanges, SCRAPERS, scrapeDirectory, stageRedirectFixes } from '../src/sync.js';
import { parseArpcDetailHtml, parseArpcStoreRecord } from '../src/scrapers/arpc.js';
import { parseCanrcDetailHtml, parseCanrcListHtml } from '../src/scrapers/canrc.js';
import { parseErqHtml } from '../src/scrapers/erq.js';
import { parseFrcnaJson } from '../src/scrapers/frcna.js';
import { pickChurchWebsite } from '../src/scrapers/helpers.js';
import { parseHrcDetailHtml } from '../src/scrapers/hrc.js';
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
        worship_address: `${i} Worship Ave, Boston, MA 0 2109`,
        status: 'active',
      })),
      { id: 'pca-pobox', name: 'PO Box PCA', denomination: 'PCA', worship_address: 'P.O. Box 9101 Russellville AR 72811', status: 'active' },
      { id: 'pca-empty', name: 'Empty PCA', denomination: 'PCA', worship_address: '', status: 'active' },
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
    const fullCsv = fs.readFileSync(res.fullCsv, 'utf8');
    assert.equal(fullCsv.split('\n')[0].includes('mailing_address'), false);
    const geo = JSON.parse(fs.readFileSync(res.geojson, 'utf8'));
    assert.equal(geo.features.length, 2304);
    assert.equal('mailing_address' in geo.features[0].properties, false);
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

    // CanRC var churches + ERQ cards + KPCA board + ARPC store/detail
    assert.equal(parseCanrcListHtml('<script>var churches = [{"name":"Cloverdale","slug":"cloverdale","worship_latitude":"49.1","worship_longitude":"-122.7"}]\n</script>')[0].slug, 'cloverdale');
    assert.equal(parseErqHtml('<a href="https://beauce.erq.qc.ca"><h3>Église de Beauce</h3><p>470, 27E rue, Saint-Georges, QC</p></a>')[0].name, 'Église de Beauce');
    assert.equal(parseKpcaBoardPage('<table><tr><td class="subject"><span class="small"><a href="#">중부</a></span><a href="board.php?bo_table=m5_1&wr_id=1">세계로제자교회</a></td></tr></table>').rows[0].presbytery, '중부');

    const arpcStore = parseArpcStoreRecord({
      store: 'King&#8217;s Cross Church',
      address: '3936 Craig Ave',
      city: 'Charlotte',
      state: 'NC',
      zip: '28211',
      lat: '35.186497',
      lng: '-80.784695',
      phone: '704-441-1733',
      email: 'kingscrosscharlotte@gmail.com',
      url: 'http://www.kingscrosscharlotte.org/',
    });
    assert.equal(arpcStore.name, 'King’s Cross Church');
    assert.equal(arpcStore.website, 'http://www.kingscrosscharlotte.org/');
    assert.equal(arpcStore.latitude, 35.186497);
    const arpcDetail = parseArpcDetailHtml(
      '<header><a href="http://arp365.org/">Calendar</a></header><article><div class="entry-content"><div class="wpsl-locations-details"><div class="wpsl-location-address"><span>1010 Schieffelin Rd</span><span>Apex</span><span>NC</span><span>27502</span></div></div></div></article>',
      { name: 'Ambassador' }
    );
    assert.equal(arpcDetail.website, '');
    assert.equal(arpcDetail.worship_address, '1010 Schieffelin Rd, Apex, NC, 27502');

    // Shared church website filtering + HRC + CanRC detail parsing
    assert.equal(
      pickChurchWebsite([
        'https://www.sermonaudio.com/solo/test',
        'https://www.youtube.com/@test',
        'https://churchsocial.com',
        'https://www.mukhanyo.ac.za/',
        'https://www.facebook.com/testchurch',
        'https://www.testchurch.org/',
      ]),
      'https://www.testchurch.org/'
    );
    assert.equal(
      pickChurchWebsite(['https://canrc.org/news/843', 'http://yarrow.canrc.org'], { ignoreExactHosts: ['canrc.org'] }),
      'http://yarrow.canrc.org'
    );
    const hrcDetail = parseHrcDetailHtml(
      '<header><a href="https://www.mukhanyo.ac.za/">Mukhanyo</a></header><main><p>https://www.sermonaudio.com/source_detail.asp?sourceid=test</p><p><a href="https://www.hopereformedtillsonburg.com">www.hopereformedtillsonburg.com</a></p></main>',
      { name: 'Tillsonburg HRC', location_hint: 'Tillsonburg, ON' }
    );
    assert.equal(hrcDetail.website, 'https://www.hopereformedtillsonburg.com');
    const hrcNoSite = parseHrcDetailHtml(
      '<header><a href="https://www.mukhanyo.ac.za/">Mukhanyo</a></header><main><p>Directions only</p></main>',
      { name: 'Conway HRC', location_hint: 'Conway, AR' }
    );
    assert.equal(hrcNoSite.website, '');
    const canrcDetail = parseCanrcDetailHtml(
      '<main><div class="mt-2"><a href="http://yarrow.canrc.org">yarrow.canrc.org</a></div><div class="mt-2"><a href="https://www.sermonaudio.com/search.asp?keyword=yarrow">Sermon Archive</a></div><a href="https://canrc.org/news/123">News</a></main><footer><a href="https://churchsocial.com">Church Social</a></footer>',
      { name: 'Yarrow Canadian Reformed Church' }
    );
    assert.equal(canrcDetail.website, 'http://yarrow.canrc.org');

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

    // Default geocode skips already-geocoded churches; all: true re-geocodes them
    const skipRes = await geocodeChurches({ repoRoot: tmp, fetchImpl: mockFetch, delayMs: 0 });
    assert.equal(skipRes.candidates, 0);
    const reGeoRes = await geocodeChurches({ all: true, repoRoot: tmp, fetchImpl: mockFetch, delayMs: 0 });
    assert.equal(reGeoRes.candidates, 4);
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
    assert.equal(inferEventCommand(siteEv), 'check-websites');
    assert.equal(readEvents({ denom: 'OPC', repoRoot: tmp }).some((e) => e.compacted && e.action === 'update'), true);

    const md = fs.readFileSync(path.join(tmp, 'CHANGELOG.md'), 'utf8');
    assert.match(md, /\*\*UPDATE\*\* \(`sync`\)/);
    assert.match(md, /\*\*VERIFY\*\* \(`geocode`\)/);
    assert.match(md, /OPC, PCA/);
  }));

test('findChurchWebsites filters Places matches and persists website and google_maps_url cleanly', async () =>
  withTempDir(async (tmp) => {
    const church = {
      id: 'arpc-abbeville',
      name: 'Abbeville-Mt. Carmel ARP Church',
      denomination: 'ARPC',
      worship_address: '103 Vienna St, Abbeville, SC, 29620',
      latitude: 34.176547,
      longitude: -82.380075,
      status: 'active',
    };

    assert.equal(
      matchPlaceToChurch(church, {
        displayName: { text: 'Abbeville-Mt. Carmel ARP Church' },
        location: { latitude: 34.177, longitude: -82.38 },
      }),
      true
    );
    assert.equal(
      matchPlaceToChurch(church, {
        displayName: { text: 'Abbeville-Mt. Carmel ARP Church' },
        location: { latitude: 35.0, longitude: -82.38 },
      }),
      false
    );
    assert.equal(
      matchPlaceToChurch(church, {
        displayName: { text: 'First Baptist Church of Abbeville' },
        location: { latitude: 34.177, longitude: -82.38 },
      }),
      false
    );

    saveChurches('ARPC', [
      church,
      {
        id: 'arpc-audio-only',
        name: 'Calvary ARP Church',
        denomination: 'ARPC',
        worship_address: '200 Main St, Charlotte, NC 28202',
        latitude: 35.227,
        longitude: -80.843,
        status: 'active',
      },
      {
        id: 'arpc-existing-site',
        name: 'Grace ARP Church',
        denomination: 'ARPC',
        worship_address: '300 Oak St, Greenville, SC 29601',
        latitude: 34.852,
        longitude: -82.394,
        phone: '864-555-0000',
        website: 'https://www.gracearp.org/',
        status: 'active',
      },
    ], tmp);

    const calls = [];
    const mockFetch = async (url, init) => {
      const mask = init.headers['X-Goog-FieldMask'];
      if (url.includes('places:searchText')) {
        const body = JSON.parse(init.body);
        calls.push({ kind: 'search', q: body.textQuery, mask });
        if (body.textQuery.includes('Abbeville')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              places: [
                {
                  id: 'ChIJ_abbeville',
                  displayName: { text: 'Mt. Carmel ARP Church' },
                  formattedAddress: '103 Vienna St, Abbeville, SC 29620, USA',
                  nationalPhoneNumber: '(864) 555-0100',
                  location: { latitude: 34.1769, longitude: -82.3809 },
                  websiteUri: 'https://www.abbevillearp.org/',
                  googleMapsUri: 'https://maps.google.com/?cid=111',
                },
              ],
            }),
          };
        }
        if (body.textQuery.includes('Grace ARP')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              places: [
                {
                  id: 'ChIJ_grace',
                  displayName: { text: 'Grace ARP Church' },
                  formattedAddress: '999 New Oak St, Greenville, SC 29601, USA',
                  location: { latitude: 34.8521, longitude: -82.3941 },
                  googleMapsUri: 'https://maps.google.com/?cid=333',
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            places: [
              {
                id: 'ChIJ_calvary',
                displayName: { text: 'Calvary ARP Church' },
                location: { latitude: 35.2271, longitude: -80.8431 },
                websiteUri: 'https://www.sermonaudio.com/solo/calvaryarp',
                googleMapsUri: 'https://maps.google.com/?cid=222',
              },
            ],
          }),
        };
      }

      // Place Details GET /v1/places/{placeId}
      const placeId = decodeURIComponent(url.split('/v1/places/')[1]);
      calls.push({ kind: 'details', placeId, mask });
      if (placeId === 'ChIJ_grace') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'ChIJ_grace',
            displayName: { text: 'Grace ARP Church' },
            formattedAddress: '999 New Oak St, Greenville, SC 29601, USA',
            location: { latitude: 34.8521, longitude: -82.3941 },
            googleMapsUri: 'https://maps.google.com/?cid=333',
          }),
        };
      }
      if (placeId === 'ChIJ_calvary') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            id: 'ChIJ_calvary',
            displayName: { text: 'Calvary ARP Church' },
            location: { latitude: 35.2271, longitude: -80.8431 },
            websiteUri: 'https://www.sermonaudio.com/solo/calvaryarp',
            googleMapsUri: 'https://maps.google.com/?cid=222',
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: placeId,
          displayName: { text: 'Mt. Carmel ARP Church' },
          formattedAddress: '103 Vienna St, Abbeville, SC 29620, USA',
          nationalPhoneNumber: '(864) 555-0100',
          location: { latitude: 34.1769, longitude: -82.3809 },
          websiteUri: 'https://www.abbevillearp.org/',
          googleMapsUri: 'https://maps.google.com/?cid=111',
        }),
      };
    };

    // 1. places find stores both google_place_id and google_maps_url with Pro-only mask
    const findRes = await syncPlaces({
      mode: 'find',
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: mockFetch,
    });
    assert.equal(findRes.candidates, 3);
    assert.equal(findRes.searchCalls, 3);
    assert.equal(findRes.detailsCalls, 0);
    assert.equal(findRes.fieldsUpdated.place_id, 3);
    assert.equal(findRes.fieldsUpdated.maps, 3);
    assert.ok(calls.every((c) => c.mask === buildPlacesFieldMask([], { details: false })));

    // 2. Subsequent places find skips all 3 unless all: true
    const findMissing = await syncPlaces({ mode: 'find', apiKey: 'test-key', delayMs: 0, repoRoot: tmp });
    assert.equal(findMissing.candidates, 0);

    // 3. places sync uses Place Details (GET /v1/places/{id}) instead of Text Search when google_place_id exists
    calls.length = 0;
    const res = await syncPlaces({
      mode: 'sync',
      fields: ['website', 'address', 'phone', 'coords'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: mockFetch,
    });
    assert.equal(res.candidates, 2); // Grace already has website, address, phone, coords
    assert.equal(res.detailsCalls, 2);
    assert.equal(res.searchCalls, 0);
    assert.equal(res.fieldsUpdated.website, 1);
    assert.equal(res.fieldsUpdated.phone, 1);
    assert.ok(calls.every((c) => c.kind === 'details' && !c.mask.includes('places.')));

    // 4. Per-field policies: overwrite address while keeping website missing-only (zero websiteUri calls for Grace)
    calls.length = 0;
    const preferRes = await syncPlaces({
      mode: 'sync',
      fieldPolicies: { website: 'missing', address: 'overwrite' },
      denoms: ['ARPC'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: mockFetch,
    });
    assert.equal(preferRes.detailsCalls, 3);
    assert.equal(preferRes.searchCalls, 0);
    assert.equal(preferRes.fieldsUpdated.address, 2); // Grace + Abbeville (comma vs space before ZIP)
    assert.equal(preferRes.fieldsUpdated.website, 0);
    const gracePolicyCall = calls.find((c) => c.placeId === 'ChIJ_grace');
    assert.equal(gracePolicyCall.mask, buildPlacesFieldMask(['address'], { details: true }));
    assert.equal(gracePolicyCall.mask.includes('websiteUri'), false);

    // 5. Missing-only policy skips API calls entirely when all selected fields are already populated
    let noCallCount = 0;
    const noApiRes = await syncPlaces({
      mode: 'sync',
      fieldPolicies: { address: 'missing', coords: 'missing' },
      denoms: ['ARPC'],
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => {
        noCallCount++;
        return { ok: true, status: 200, json: async () => ({}) };
      },
    });
    assert.equal(noApiRes.candidates, 0);
    assert.equal(noApiRes.detailsCalls, 0);
    assert.equal(noApiRes.searchCalls, 0);
    assert.equal(noCallCount, 0);

    const byId = Object.fromEntries(loadChurches('ARPC', tmp).map((c) => [c.id, c]));
    assert.equal(byId['arpc-abbeville'].google_place_id, 'ChIJ_abbeville');
    assert.equal(byId['arpc-abbeville'].website, 'https://www.abbevillearp.org/');
    assert.equal(byId['arpc-abbeville'].phone, '(864) 555-0100');
    assert.equal(byId['arpc-abbeville'].google_maps_url, 'https://maps.google.com/?cid=111');
    assert.equal(byId['arpc-audio-only'].website, undefined);
    assert.equal(byId['arpc-audio-only'].google_maps_url, 'https://maps.google.com/?cid=222');
    assert.equal(byId['arpc-existing-site'].google_place_id, 'ChIJ_grace');
    assert.equal(byId['arpc-existing-site'].google_maps_url, 'https://maps.google.com/?cid=333');
    assert.equal(byId['arpc-existing-site'].worship_address, '999 New Oak St, Greenville, SC 29601');

    const events = readEvents({ repoRoot: tmp });
    assert.ok(events.length >= 3);
    assert.equal(events[0].command, 'places');

    const exported = exportAll({ repoRoot: tmp });
    const fullCsv = fs.readFileSync(exported.fullCsv, 'utf8');
    assert.match(fullCsv, /google_maps_url/);
    assert.match(fullCsv, /https:\/\/maps\.google\.com\/\?cid=111/);
    const $arpc = cheerio.load(fs.readFileSync(exported.myMapsKmls[0], 'utf8'), { xmlMode: true });
    const lastDataNames = $arpc('Placemark').map((_, pm) => $arpc(pm).find('ExtendedData Data').last().attr('name')).get();
    assert.deepEqual(lastDataNames, ['Maps', 'Maps', 'Maps']);
  }));

test('searchPlaceCandidates and applyPlaceCandidate handle moved churches and optional details pull', async () =>
  withTempDir(async (tmp) => {
    const church = {
      id: 'pca-moved',
      name: 'Grace Presbyterian Church',
      denomination: 'PCA',
      worship_address: '10 Old St, Greenville, SC 29601',
      latitude: 34.85,
      longitude: -82.39,
      status: 'active',
    };
    saveChurches('PCA', [church], tmp);

    let capturedBody = null;
    let capturedMask = '';
    const searchRes = await searchPlaceCandidates(church, {
      apiKey: 'test-key',
      fetchImpl: async (_url, init) => {
        capturedBody = JSON.parse(init.body);
        capturedMask = init.headers['X-Goog-FieldMask'];
        return {
          ok: true,
          status: 200,
          json: async () => ({
            places: [
              {
                id: 'ChIJ_moved',
                displayName: { text: 'Grace Presbyterian Church' },
                formattedAddress: '500 New Campus Blvd, Taylors, SC 29687, USA',
                location: { latitude: 34.92, longitude: -82.31 },
                googleMapsUri: 'https://maps.google.com/?cid=999',
              },
            ],
          }),
        };
      },
    });
    assert.equal(capturedBody.locationBias.circle.radius, 25000);
    assert.equal(capturedMask, buildPlacesFieldMask([], { details: false }));
    assert.equal(searchRes.candidates.length, 1);
    assert.ok(searchRes.candidates[0].distanceKm > 5);

    const saved = applyPlaceCandidate(church, searchRes.candidates[0], {
      updateLocation: true,
      pullDetails: true,
      details: { phone: '(864) 555-9999', website: 'https://gracegreenville.org/' },
      autoApprove: true,
      repoRoot: tmp,
    });
    assert.equal(saved.staged, 1);
    assert.equal(saved.applied, 1);

    const [updated] = loadChurches('PCA', tmp);
    assert.equal(updated.google_place_id, 'ChIJ_moved');
    assert.equal(updated.google_maps_url, 'https://maps.google.com/?cid=999');
    assert.equal(updated.worship_address, '500 New Campus Blvd, Taylors, SC 29687');
    assert.equal(updated.latitude, 34.92);
    assert.equal(updated.phone, '(864) 555-9999');
    assert.equal(updated.website, 'https://gracegreenville.org/');
  }));

test('phone and website deterministic matching finds address-less churches and syncs only missing address/coords', async () =>
  withTempDir(async (tmp) => {
    const noAddrChurch = {
      id: 'pca-no-addr',
      name: 'Abingdon Presbyterian Church',
      denomination: 'PCA',
      presbytery: 'Westminster',
      phone: '(276) 628-9887',
      status: 'active',
    };
    const alreadyComplete = {
      id: 'pca-complete',
      name: 'Complete PCA',
      denomination: 'PCA',
      worship_address: '100 Main St, Abingdon, VA 24210',
      latitude: 36.71,
      longitude: -81.97,
      google_maps_url: 'https://maps.google.com/?cid=777',
      status: 'active',
    };
    const movedChurch = {
      id: 'pca-moved-phone',
      name: 'Moved Fellowship PCA',
      denomination: 'PCA',
      worship_address: '10 Old St, Columbia, SC 29201',
      latitude: 34.0,
      longitude: -81.03,
      phone: '(803) 555-1234',
      status: 'active',
    };
    const stationaryChurch = {
      id: 'pca-stationary',
      name: 'Stationary PCA',
      denomination: 'PCA',
      worship_address: '50 Stay St, Columbia, SC 29201',
      latitude: 34.01,
      longitude: -81.03,
      status: 'active',
    };

    // Phone and website matching work even >10km away or with requireIdentifierMatch: true
    assert.equal(
      matchPlaceToChurch(noAddrChurch, {
        displayName: { text: 'Different Name Entirely' },
        nationalPhoneNumber: '276-628-9887',
      }, { requireIdentifierMatch: true }),
      true
    );
    assert.equal(
      matchPlaceToChurch({ ...noAddrChurch, phone: '', website: 'https://abingdonpca.org/' }, {
        displayName: { text: 'Abingdon Reformed' },
        websiteUri: 'http://www.abingdonpca.org/contact',
      }, { requireIdentifierMatch: true }),
      true
    );
    assert.equal(
      matchPlaceToChurch(noAddrChurch, {
        displayName: { text: 'Abingdon Presbyterian Church' },
        nationalPhoneNumber: '555-000-1111',
      }, { requireIdentifierMatch: true }),
      false
    );

    // Same-state + canonical name auto-matching (even >2km away, ignoring acronym / spelled-out differences)
    assert.equal(extractStateOrProvince('11738 Grant Rd, Cypress, TX 77429, USA'), 'TX');
    assert.equal(extractStateOrProvince('Hamilton, Ontario'), 'ON');
    assert.equal(canonicalChurchName('Faith Fellowship ARP Church'), 'faith fellowship');
    assert.equal(canonicalChurchName('Faith Fellowship Associate Reformed Presbyterian Church'), 'faith fellowship');
    assert.equal(canonicalChurchName('Sterling RP Church'), 'sterling');
    assert.equal(canonicalChurchName('Sterling Reformed Presbyterian Church, RPCNA'), 'sterling');

    assert.equal(
      matchPlaceToChurch(
        {
          name: 'Faith Fellowship ARP Church',
          worship_address: '11738 Grant Rd., Cypress, TX, 77429',
          latitude: 29.947859,
          longitude: -95.649504,
        },
        {
          displayName: { text: 'Faith Fellowship Associate Reformed Presbyterian Church' },
          formattedAddress: '11738 Grant Rd, Cypress, TX 77429, USA',
          location: { latitude: 29.974997, longitude: -95.599051 },
        }
      ),
      true
    );
    assert.equal(
      matchPlaceToChurch(
        { name: 'Sterling RP Church', worship_address: 'Sterling, KS', latitude: 38.21, longitude: -98.20 },
        {
          displayName: { text: 'Sterling Reformed Presbyterian Church, RPCNA' },
          formattedAddress: '421N N 8th St, Sterling, KS 67579, USA',
          location: { latitude: 38.7, longitude: -98.2 },
        }
      ),
      true
    );
    assert.equal(
      matchPlaceToChurch(
        { name: 'Faith Fellowship ARP Church', worship_address: '11738 Grant Rd., Cypress, TX, 77429', latitude: 29.95, longitude: -95.65 },
        {
          displayName: { text: 'Faith Fellowship ARP Church' },
          formattedAddress: '100 Main St, Charlotte, NC 28202, USA',
          location: { latitude: 35.22, longitude: -80.84 },
        }
      ),
      false
    );
    assert.equal(
      matchPlaceToChurch(
        { name: 'Faith Fellowship ARP Church', worship_address: '11738 Grant Rd., Cypress, TX, 77429', latitude: 29.95, longitude: -95.65 },
        {
          displayName: { text: 'Faith Fellowship Baptist Church' },
          formattedAddress: '100 Oak St, Cypress, TX 77429, USA',
          location: { latitude: 29.97, longitude: -95.60 },
        }
      ),
      false
    );

    saveChurches('PCA', [noAddrChurch, alreadyComplete, movedChurch, stationaryChurch], tmp);

    // places find links-only leaves stationary & moved addresses untouched when no fieldPolicies chosen
    const linksOnly = await syncPlaces({
      mode: 'find',
      matchContact: true,
      denoms: ['PCA'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          places: [
            {
              id: 'ChIJ_stay',
              displayName: { text: 'Stationary PCA' },
              formattedAddress: '50 Stay Rd, Columbia, SC 29201, USA',
              location: { latitude: 34.011, longitude: -81.031 },
              googleMapsUri: 'https://maps.google.com/?cid=991',
            },
          ],
        }),
      }),
    });
    assert.equal(linksOnly.fieldsUpdated.address, 0);
    assert.equal(linksOnly.fieldsUpdated.coords, 0);
    assert.equal(loadChurches('PCA', tmp).find((c) => c.id === 'pca-stationary').worship_address, '50 Stay St, Columbia, SC 29201');

    // Reset pca-stationary link and test places find with explicit per-field sync policies
    saveChurches('PCA', [noAddrChurch, alreadyComplete, movedChurch, stationaryChurch], tmp);

    const findRes = await syncPlaces({
      mode: 'find',
      matchContact: true,
      fieldPolicies: { address: 'overwrite', coords: 'overwrite', website: 'missing' },
      denoms: ['PCA'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async (_url, init) => {
        const q = JSON.parse(init.body).textQuery;
        if (q.includes('Abingdon')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              places: [
                {
                  id: 'ChIJ_abingdon',
                  displayName: { text: 'Abingdon PCA' },
                  formattedAddress: '123 Church Ln, Abingdon, VA 24210, USA',
                  location: { latitude: 36.7098, longitude: -81.9773 },
                  nationalPhoneNumber: '+1 276-628-9887',
                  websiteUri: 'https://abingdonpca.org/',
                  googleMapsUri: 'https://maps.google.com/?cid=888',
                },
              ],
            }),
          };
        }
        if (q.includes('Moved')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              places: [
                {
                  id: 'ChIJ_moved_phone',
                  displayName: { text: 'Moved Fellowship PCA' },
                  formattedAddress: '999 New St, Lexington, SC 29072, USA',
                  location: { latitude: 33.98, longitude: -81.23 },
                  nationalPhoneNumber: '803-555-1234',
                  googleMapsUri: 'https://maps.google.com/?cid=990',
                },
              ],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            places: [
              {
                id: 'ChIJ_stay',
                displayName: { text: 'Stationary PCA' },
                formattedAddress: '50 Stay Rd, Columbia, SC 29201, USA',
                location: { latitude: 34.011, longitude: -81.031 },
                googleMapsUri: 'https://maps.google.com/?cid=991',
              },
            ],
          }),
        };
      },
    });
    assert.equal(findRes.candidates, 3);
    assert.equal(findRes.matched, 3);
    assert.equal(findRes.detailsCalls, 0);
    assert.equal(findRes.fieldsUpdated.address, 3); // all 3 overwritten per address: 'overwrite'
    assert.equal(findRes.fieldsUpdated.coords, 3);
    assert.equal(findRes.fieldsUpdated.website, 1); // Abingdon filled via website: 'missing'

    const byId = Object.fromEntries(loadChurches('PCA', tmp).map((c) => [c.id, c]));
    assert.equal(byId['pca-no-addr'].worship_address, '123 Church Ln, Abingdon, VA 24210');
    assert.equal(byId['pca-no-addr'].website, 'https://abingdonpca.org/');
    assert.equal(byId['pca-moved-phone'].worship_address, '999 New St, Lexington, SC 29072');
    assert.equal(byId['pca-stationary'].worship_address, '50 Stay Rd, Columbia, SC 29201');
    assert.equal(byId['pca-complete'].google_place_id, undefined);

    // Subsequent missing-only address/coords sync needs 0 API calls
    const syncRes = await syncPlaces({
      mode: 'sync',
      fieldPolicies: { address: 'missing', coords: 'missing' },
      denoms: ['PCA'],
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => {
        throw new Error('should not call Places API');
      },
    });
    assert.equal(syncRes.candidates, 0);

    // Uncertain candidates from places find are returned directly for zero-extra-search review + fieldPolicies apply cleanly
    saveChurches('ARPC', [{
      id: 'arpc-uncertain',
      name: 'Grace Community',
      denomination: 'ARPC',
      worship_address: '10 Main St, Charlotte, NC 28202',
      latitude: 35.227,
      longitude: -80.843,
      status: 'active',
    }], tmp);
    const uncRes = await syncPlaces({
      mode: 'find',
      fieldPolicies: { address: 'overwrite', coords: 'overwrite', website: 'missing' },
      denoms: ['ARPC'],
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          places: [{
            id: 'ChIJ_uncertain',
            displayName: { text: 'Charlotte Reformed Chapel' },
            formattedAddress: '200 New St, Charlotte, NC 28203, USA',
            location: { latitude: 35.21, longitude: -80.86 },
            websiteUri: 'https://charlottereformed.org/',
            googleMapsUri: 'https://maps.google.com/?cid=555',
          }],
        }),
      }),
    });
    assert.equal(uncRes.matched, 0);
    assert.equal(uncRes.uncertain.length, 1);
    assert.equal(uncRes.uncertain[0].candidates[0].place_id, 'ChIJ_uncertain');

    const acceptedUncertain = applyPlaceCandidate(uncRes.uncertain[0].church, uncRes.uncertain[0].candidates[0], {
      fieldPolicies: { address: 'overwrite', coords: 'overwrite', website: 'missing' },
      autoApprove: true,
      repoRoot: tmp,
    });
    assert.equal(acceptedUncertain.applied, 1);
    const [updatedUncertain] = loadChurches('ARPC', tmp);
    assert.equal(updatedUncertain.google_place_id, 'ChIJ_uncertain');
    assert.equal(updatedUncertain.worship_address, '200 New St, Charlotte, NC 28203');
    assert.equal(updatedUncertain.website, 'https://charlottereformed.org/');

    // Inline onUncertain review persists prior auto-matches immediately and aborts remaining searches on quit
    saveChurches('KAPC', [
      {
        id: 'kapc-1',
        name: 'First Korean Presbyterian',
        denomination: 'KAPC',
        worship_address: '10 Church St, Atlanta, GA 30303',
        latitude: 33.749,
        longitude: -84.388,
        status: 'active',
      },
      {
        id: 'kapc-2',
        name: 'Hope Community',
        denomination: 'KAPC',
        worship_address: '20 Oak St, Atlanta, GA 30303',
        latitude: 33.751,
        longitude: -84.39,
        status: 'active',
      },
      {
        id: 'kapc-3',
        name: 'Grace Korean Church',
        denomination: 'KAPC',
        worship_address: '30 Pine St, Atlanta, GA 30303',
        latitude: 33.752,
        longitude: -84.392,
        status: 'active',
      },
    ], tmp);

    let inlinePrompts = 0;
    const inlineRes = await syncPlaces({
      mode: 'find',
      denoms: ['KAPC'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async (_url, init) => {
        const { textQuery } = JSON.parse(init.body);
        if (textQuery.includes('First Korean Presbyterian')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              places: [{
                id: 'ChIJ_kapc1',
                displayName: { text: 'First Korean Presbyterian Church' },
                formattedAddress: '10 Church St, Atlanta, GA 30303, USA',
                location: { latitude: 33.749, longitude: -84.388 },
                googleMapsUri: 'https://maps.google.com/?cid=101',
              }],
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            places: [{
              id: 'ChIJ_kapc2_maybe',
              displayName: { text: 'Atlanta Korean Fellowship' },
              formattedAddress: '999 Far Rd, Atlanta, GA 30318, USA',
              location: { latitude: 33.8, longitude: -84.45 },
              googleMapsUri: 'https://maps.google.com/?cid=102',
            }],
          }),
        };
      },
      onUncertain: async ({ church }) => {
        inlinePrompts++;
        assert.equal(church.id, 'kapc-2');
        // Auto-match #1 must already be persisted to disk before quit stops the rest
        const kapcNow = loadChurches('KAPC', tmp);
        assert.equal(kapcNow[0].google_place_id, 'ChIJ_kapc1');
        return { quit: true };
      },
    });
    assert.equal(inlinePrompts, 1);
    assert.equal(inlineRes.searchCalls, 2);
    assert.equal(inlineRes.matched, 1);
    assert.equal(inlineRes.applied, 1);
    assert.equal(inlineRes.uncertain.length, 0);

    // Ignoring a church explicitly sets google_maps_url to "No Maps Listing", skips future find/sync runs,
    // and omits the sentinel from My Maps KML/CSV while preserving it in full.csv
    const kapcTwo = loadChurches('KAPC', tmp).find((c) => c.id === 'kapc-2');
    const ignoreRes = markNoMapsListing(kapcTwo, { autoApprove: true, repoRoot: tmp });
    assert.equal(ignoreRes.applied, 1);
    const ignoredKapc = loadChurches('KAPC', tmp).find((c) => c.id === 'kapc-2');
    assert.equal(ignoredKapc.google_maps_url, NO_MAPS_LISTING);

    saveChurches('KAPC', [ignoredKapc], tmp);
    const findIgnored = await syncPlaces({
      mode: 'find',
      denoms: ['KAPC'],
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => {
        throw new Error('ignored church should be skipped by find');
      },
    });
    assert.equal(findIgnored.candidates, 0);

    const syncIgnored = await syncPlaces({
      mode: 'sync',
      fields: ['website'],
      denoms: ['KAPC'],
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => {
        throw new Error('ignored church should be skipped by sync');
      },
    });
    assert.equal(syncIgnored.candidates, 0);

    saveChurches('KAPC', [ignoredKapc], tmp);
    const ignoredExport = exportAll({ repoRoot: tmp });
    const kapcKml = fs.readFileSync(ignoredExport.myMapsKmls.find((p) => p.endsWith('kapc.kml')), 'utf8');
    const kapcCsv = fs.readFileSync(ignoredExport.myMapsCsvs.find((p) => p.endsWith('kapc.csv')), 'utf8');
    const ignoredFullCsv = fs.readFileSync(ignoredExport.fullCsv, 'utf8');
    assert.ok(!kapcKml.includes(NO_MAPS_LISTING));
    assert.ok(!kapcCsv.includes(NO_MAPS_LISTING));
    assert.ok(ignoredFullCsv.includes(NO_MAPS_LISTING));

    // Congregations with "Study" in the name are skipped without querying Places API
    saveChurches('KAPC', [{
      id: 'kapc-study',
      name: 'Oak Bible Study',
      denomination: 'KAPC',
      worship_address: '456 Study Ln, Atlanta, GA 30303',
      status: 'active',
    }], tmp);
    const findStudy = await syncPlaces({
      mode: 'find',
      denoms: ['KAPC'],
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => {
        throw new Error('Study group should be skipped by find');
      },
    });
    assert.equal(findStudy.candidates, 0);
  }));
