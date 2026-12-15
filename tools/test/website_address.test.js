import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import * as cheerio from 'cheerio';
import {
  compareAddresses,
  hasStreetAddress,
  parseAddressComponents,
  parseMeetingAddress,
  preserveMeetingPrefix,
  stripMeetingPrefix,
} from '../src/address.js';
import { exportAll, sanitizeMapAddress } from '../src/export.js';
import { recheckVerifyAddressCoords, simplifyForGeocode, splitUsAddress } from '../src/geocode.js';
import { syncPlaces } from '../src/places.js';
import { appendEvents, inferEventCommand, loadChurches, saveChurches } from '../src/store.js';
import { computeStagedChanges } from '../src/sync.js';
import {
  buildAddressChange,
  discoverLocationSubpages,
  extractAddressesFromHtml,
  scrapeChurchWebsiteAddress,
  stageWebsiteAddressChanges,
  updateStagedChangeAddress,
  verifyStagedAddressChanges,
  verifyWebsiteAddresses,
} from '../src/website_address.js';

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'church-addr-test-'));
  return Promise.resolve().then(() => fn(dir)).finally(() => fs.rmSync(dir, { recursive: true, force: true }));
}

test('parseMeetingAddress, stripMeetingPrefix, and preserveMeetingPrefix handle literal venue formats', () => {
  const withComma = parseMeetingAddress('Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209');
  assert.equal(withComma.venue, 'The Exceptional Foundation');
  assert.equal(withComma.meetingPrefix, 'Meeting at The Exceptional Foundation');
  assert.equal(withComma.streetAddress, '1616 Oxmoor Rd, Homewood, AL 35209');

  const noComma = parseMeetingAddress('Meeting at Hilton Garden Inn 12600 University Dr, Fort Myers, FL 33907');
  assert.equal(noComma.venue, 'Hilton Garden Inn');
  assert.equal(noComma.meetingPrefix, 'Meeting at Hilton Garden Inn');
  assert.equal(noComma.streetAddress, '12600 University Dr, Fort Myers, FL 33907');

  const meetsAt = parseMeetingAddress('Meets at Lincoln Elementary School, 200 Oak St, Grand Rapids, MI 49503');
  assert.equal(meetsAt.venue, 'Lincoln Elementary School');
  assert.equal(meetsAt.meetingPrefix, 'Meets at Lincoln Elementary School');
  assert.equal(meetsAt.streetAddress, '200 Oak St, Grand Rapids, MI 49503');

  const worshipingAt = parseMeetingAddress('Worshipping at Community Center: 500 Elm Ave, Austin, TX 78701');
  assert.equal(worshipingAt.venue, 'Community Center');
  assert.equal(worshipingAt.meetingPrefix, 'Worshipping at Community Center');
  assert.equal(worshipingAt.streetAddress, '500 Elm Ave, Austin, TX 78701');

  const locatedAt = parseMeetingAddress('Located at YMCA Downtown - 45 River Rd, Columbus, OH 43215');
  assert.equal(locatedAt.venue, 'YMCA Downtown');
  assert.equal(locatedAt.meetingPrefix, 'Located at YMCA Downtown');
  assert.equal(locatedAt.streetAddress, '45 River Rd, Columbus, OH 43215');

  const plainVenue = parseMeetingAddress('Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131');
  assert.equal(plainVenue.venue, 'Johnston Lions Club');
  assert.equal(plainVenue.meetingPrefix, 'Johnston Lions Club');
  assert.equal(plainVenue.streetAddress, '6501 Merle Hay Rd, Johnston, IA 50131');

  const inlineMeets = parseMeetingAddress('1525 Zane Whitson Dr, Meets at Harmon Memorial Church, Erwin, TN, 37601-1843');
  assert.equal(inlineMeets.venue, 'Harmon Memorial Church');
  assert.equal(inlineMeets.meetingPrefix, 'Meets at Harmon Memorial Church');
  assert.equal(inlineMeets.streetAddress, '1525 Zane Whitson Dr, Erwin, TN, 37601-1843');

  const stoneside = parseMeetingAddress('Stoneside Village, located at, 602 W Dubois Ave, DuBois, PA 15801');
  assert.equal(stoneside.venue, 'Stoneside Village');
  assert.equal(stoneside.meetingPrefix, 'Stoneside Village, located at');
  assert.equal(stoneside.streetAddress, '602 W Dubois Ave, DuBois, PA 15801');

  const bareNoVenue = parseMeetingAddress('Meeting at 1616 Oxmoor Rd, Homewood, AL 35209');
  assert.equal(bareNoVenue.venue, '');
  assert.equal(bareNoVenue.meetingPrefix, '');
  assert.equal(bareNoVenue.streetAddress, '1616 Oxmoor Rd, Homewood, AL 35209');

  const ordinalVenue = parseMeetingAddress('Meeting at 1st Baptist Church, 200 Main St, Charlotte, NC 28202');
  assert.equal(ordinalVenue.venue, '1st Baptist Church');
  assert.equal(ordinalVenue.streetAddress, '200 Main St, Charlotte, NC 28202');

  assert.equal(stripMeetingPrefix('Meeting at Civic Center, 100 Pine St, Raleigh, NC 27601'), '100 Pine St, Raleigh, NC 27601');

  assert.equal(
    preserveMeetingPrefix('Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209', '1616 Oxmoor Road, Homewood, AL 35209'),
    'Meeting at The Exceptional Foundation, 1616 Oxmoor Road, Homewood, AL 35209'
  );
  assert.equal(
    preserveMeetingPrefix('Meets at Hilton Garden Inn, 12600 University Dr, Fort Myers, FL 33907', '12600 University Drive, Fort Myers, FL 33907'),
    'Meets at Hilton Garden Inn, 12600 University Drive, Fort Myers, FL 33907'
  );
  assert.equal(
    preserveMeetingPrefix('Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209', '999 New Campus Dr, Birmingham, AL 35209'),
    '999 New Campus Dr, Birmingham, AL 35209'
  );
  assert.equal(
    preserveMeetingPrefix('103 Vienna St, Abbeville, SC, 29620', '103 Vienna St, Abbeville, SC 29620'),
    '103 Vienna St, Abbeville, SC 29620'
  );
});

test('compareAddresses normalizes suffixes, directionals, ZIP+4, state names, and Meeting at prefixes', () => {
  assert.equal(hasStreetAddress('PO Box 123, Austin, TX 78701'), false);
  assert.equal(hasStreetAddress('Meeting at Civic Center, PO Box 123, Austin, TX 78701'), false);
  assert.equal(hasStreetAddress('Meeting at Civic Center, 100 Main St, Austin, TX 78701'), true);

  const comp = parseAddressComponents('1616 West Oxmoor Road, Suite 200, Homewood, Alabama 35209-1234, USA');
  assert.equal(comp.streetNumber, '1616');
  assert.equal(comp.state, 'AL');
  assert.equal(comp.zip, '35209');
  assert.deepEqual(comp.directionals, ['w']);

  assert.equal(
    compareAddresses('1616 Oxmoor Rd., Homewood, AL 35209', '1616 Oxmoor Road, Homewood, Alabama 35209-4444').status,
    'match'
  );
  assert.equal(
    compareAddresses('Meeting at Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209', '1616 Oxmoor Road, Homewood, AL 35209').status,
    'match'
  );

  const enrich = compareAddresses('1616 Oxmoor Rd, Homewood, AL 35209', 'Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209');
  assert.equal(enrich.status, 'venue_enrichment');
  assert.equal(enrich.samePhysicalAddress, true);
  assert.equal(enrich.venueAdded, true);

  assert.equal(compareAddresses('100 N Main St, Austin, TX 78701', '100 S Main St, Austin, TX 78701').status, 'mismatch');
  assert.equal(compareAddresses('100 Main St, Austin, TX 78701', '200 Main St, Austin, TX 78701').status, 'mismatch');
  assert.equal(compareAddresses('100 Main St, Austin, TX 78701', '100 Oak St, Austin, TX 78701').status, 'mismatch');
  assert.equal(compareAddresses('100 Main St, Austin, TX 78701', '100 Main St, Austin, MN 55912').status, 'mismatch');
  assert.equal(compareAddresses('PO Box 55, Austin, TX 78701', '100 Main St, Austin, TX 78701').status, 'missing_existing');
  assert.equal(compareAddresses('', '100 Main St, Austin, TX 78701').status, 'missing_existing');

  // Spelled-out words, ordinals, and street abbreviations match without false mismatches
  assert.equal(compareAddresses('100 6th St, Austin, TX 78701', '100 Sixth Street, Austin, TX 78701').status, 'match');
  assert.equal(compareAddresses('100 21st Ave, Austin, TX 78701', '100 Twenty-First Avenue, Austin, TX 78701').status, 'match');
  assert.equal(compareAddresses('100 St. James Rd, Austin, TX 78701', '100 Saint James Road, Austin, TX 78701').status, 'match');
  assert.equal(compareAddresses('100 Mt. Carmel Dr, Austin, TX 78701', '100 Mount Carmel Drive, Austin, TX 78701').status, 'match');
  assert.equal(compareAddresses('1340 S County Trl, East Greenwich, RI 02818', '1340 South County Trail, East Greenwich, RI 02818').status, 'match');
  assert.equal(compareAddresses('100 Ft. Sumter Blvd, Charleston, SC 29401', '100 Fort Sumter Boulevard, Charleston, SC 29401').status, 'match');
});

test('Meeting at prefixes integrate cleanly across geocode, export, sync, and Google Places', async () =>
  withTempDir(async (tmp) => {
    assert.equal(
      simplifyForGeocode('Meeting at Hilton Garden Inn, 12600 University Dr, Fort Myers, FL 33907'),
      '12600 University Dr, Fort Myers, FL 33907'
    );
    assert.equal(
      simplifyForGeocode('Meeting at Hilton Garden Inn 12600 University Dr, Fort Myers, FL 33907'),
      '12600 University Dr, Fort Myers, FL 33907'
    );
    assert.deepEqual(splitUsAddress('Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209'), {
      street: '1616 Oxmoor Rd',
      city: 'Homewood',
      state: 'AL',
      zip: '35209',
    });

    assert.equal(
      sanitizeMapAddress('Meeting at Civic Center, 100 Pine St, Raleigh, NC 27601'),
      'Meeting at Civic Center, 100 Pine St, Raleigh, NC 27601'
    );
    assert.equal(sanitizeMapAddress('Meeting at Civic Center, PO Box 123, Raleigh, NC 27601'), '');

    saveChurches('PCA', [
      {
        id: 'pca-meeting',
        name: 'Homewood PCA',
        denomination: 'PCA',
        worship_address: 'Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209',
        latitude: 33.475378,
        longitude: -86.799357,
        status: 'active',
      },
    ], tmp);

    const exported = exportAll({ repoRoot: tmp });
    const kml = fs.readFileSync(exported.myMapsKmls[0], 'utf8');
    const csv = fs.readFileSync(exported.myMapsCsvs[0], 'utf8');
    const $ = cheerio.load(kml, { xmlMode: true });
    assert.equal($('Placemark > address').first().text(), '1616 Oxmoor Rd, Homewood, AL 35209');
    assert.equal($('Placemark ExtendedData Data[name="Address"] value').first().text(), 'Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209');
    assert.match(csv, /Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209/);

    // Directory sync keeps existing "Meeting at ..." prefix when incoming directory has same plain address
    const existing = loadChurches('PCA', tmp);
    const sameSync = computeStagedChanges('PCA', existing, [
      {
        id: 'pca-meeting',
        name: 'Homewood PCA',
        denomination: 'PCA',
        worship_address: '1616 Oxmoor Rd, Homewood, AL 35209',
      },
    ]);
    assert.equal(sameSync.length, 0);

    // Adding "Meeting at ..." prefix to same physical address does NOT clear coordinates
    const venueSync = computeStagedChanges(
      'PCA',
      [{ ...existing[0], worship_address: '1616 Oxmoor Rd, Homewood, AL 35209' }],
      [{ id: 'pca-meeting', name: 'Homewood PCA', denomination: 'PCA', worship_address: 'Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209' }]
    );
    assert.equal(venueSync.length, 1);
    assert.equal(venueSync[0].proposed.latitude, 33.475378);
    assert.equal(venueSync[0].proposed.longitude, -86.799357);

    // Google Places overwrite preserves "Meeting at ..." when same physical address, but replaces on move
    const placesSameRes = await syncPlaces({
      mode: 'sync',
      fieldPolicies: { address: 'overwrite' },
      denoms: ['PCA'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          places: [{
            id: 'ChIJ_homewood',
            displayName: { text: 'Homewood PCA' },
            formattedAddress: '1616 Oxmoor Rd, Homewood, AL 35209, USA',
            location: { latitude: 33.4754, longitude: -86.7994 },
            googleMapsUri: 'https://maps.google.com/?cid=1001',
          }],
        }),
      }),
    });
    assert.equal(placesSameRes.fieldsUpdated.address, 0);
    assert.equal(
      loadChurches('PCA', tmp)[0].worship_address,
      'Meeting at The Exceptional Foundation, 1616 Oxmoor Rd, Homewood, AL 35209'
    );

    const placesMovedRes = await syncPlaces({
      mode: 'sync',
      fieldPolicies: { address: 'overwrite' },
      denoms: ['PCA'],
      autoApprove: true,
      apiKey: 'test-key',
      delayMs: 0,
      repoRoot: tmp,
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({
          id: 'ChIJ_homewood',
          displayName: { text: 'Homewood PCA' },
          formattedAddress: '900 New Building Blvd, Homewood, AL 35209, USA',
          location: { latitude: 33.48, longitude: -86.80 },
          googleMapsUri: 'https://maps.google.com/?cid=1001',
        }),
      }),
    });
    assert.equal(placesMovedRes.fieldsUpdated.address, 1);
    assert.equal(loadChurches('PCA', tmp)[0].worship_address, '900 New Building Blvd, Homewood, AL 35209');
  }));

test('extractAddressesFromHtml preserves website address formatting verbatim without inventing Meeting at prefixes', () => {
  // 1. JSON-LD plain address stays plain (does NOT synthesize "Meeting at ...")
  const jsonLdHtml = `
    <html><head>
      <script type="application/ld+json">
        {"@context":"https://schema.org","@graph":[{"@type":"Church","name":"Grace PCA","location":{"@type":"Place","name":"Oakridge High School","address":{"@type":"PostalAddress","streetAddress":"450 Oakridge Ave","addressLocality":"Madison","addressRegion":"WI","postalCode":"53704"}}}]}
      </script>
    </head><body></body></html>
  `;
  const r1 = extractAddressesFromHtml(jsonLdHtml);
  assert.equal(r1.candidates[0].address, '450 Oakridge Ave, Madison, WI 53704');
  assert.equal(r1.candidates[0].method, 'json-ld');

  // 2. Microdata + Mailing PO Box separation
  const microHtml = `
    <html><body>
      <div>Mailing Address: P.O. Box 402, Madison, WI 53701</div>
      <div itemprop="address" itemscope itemtype="https://schema.org/PostalAddress">
        Sunday Worship at:
        <span itemprop="streetAddress">712 Maple St</span>,
        <span itemprop="addressLocality">Madison</span>,
        <span itemprop="addressRegion">WI</span>
        <span itemprop="postalCode">53703</span>
      </div>
    </body></html>
  `;
  const r2 = extractAddressesFromHtml(microHtml);
  assert.equal(r2.candidates[0].address, '712 Maple St, Madison, WI 53703');
  assert.equal(r2.candidates[0].method, 'microdata');
  assert.equal(r2.mailingCandidates.length, 1);
  assert.match(r2.mailingCandidates[0].address, /PO Box 402/);

  // 3. Google Maps link extraction
  const mapHtml = `
    <html><body>
      <p>Find us: <a href="https://www.google.com/maps/search/?api=1&query=8868+Northwood+Rd+Lynden+WA+98264">Directions</a></p>
      <p>Coordinate only link ignored: <a href="https://www.google.com/maps/?q=48.96,-122.4">Map</a></p>
    </body></html>
  `;
  const r3 = extractAddressesFromHtml(mapHtml);
  assert.equal(r3.candidates.length, 1);
  assert.equal(r3.candidates[0].address, '8868 Northwood Rd Lynden WA 98264');
  assert.equal(r3.candidates[0].method, 'maps-link');

  // 4. Multi-line Canadian footer + HQ address filtering
  const proseHtml = `
    <html><body>
      <p>Sunday worship: 33947 King Rd.<br>Abbotsford, BC V2S 7M9</p>
      <p>Also join us in prayer or email us on Monday.</p>
      <footer>
        <p>Denomination HQ: 1700 N Brown Rd, Lawrenceville, GA 30043</p>
      </footer>
    </body></html>
  `;
  const r4 = extractAddressesFromHtml(proseHtml);
  assert.equal(r4.candidates.length, 1);
  assert.equal(r4.candidates[0].address, '33947 King Rd, Abbotsford, BC V2S 7M9');

  // Periods are stripped from street abbreviations and prefixes
  const periodsHtml = `
    <html><body>
      <address>Mt. Zion Fellowship<br>100 N. Main St., Ste. 200, Charlotte, NC 28202</address>
    </body></html>
  `;
  assert.equal(
    extractAddressesFromHtml(periodsHtml).candidates[0].address,
    'Mt Zion Fellowship, 100 N Main St, Ste 200, Charlotte, NC 28202'
  );

  // 5. Literal "Meeting at ..." and "Meets at ..." preserved verbatim
  const meetingAtHtml = `
    <html><body>
      <p>Meeting at Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131</p>
    </body></html>
  `;
  assert.equal(
    extractAddressesFromHtml(meetingAtHtml).candidates[0].address,
    'Meeting at Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131'
  );

  const meetsAtHtml = `
    <html><body>
      <p>Meets at Hilton Garden Inn, 12600 University Dr, Fort Myers, FL 33907</p>
    </body></html>
  `;
  assert.equal(
    extractAddressesFromHtml(meetsAtHtml).candidates[0].address,
    'Meets at Hilton Garden Inn, 12600 University Dr, Fort Myers, FL 33907'
  );

  // 6. <address> tag preserves leading line verbatim without inventing "Meeting at"
  const addressTagHtml = `
    <html><body>
      <address>
        Johnston Lions Club<br>
        6501 Merle Hay Rd<br>
        Johnston, IA 50131
      </address>
    </body></html>
  `;
  assert.equal(
    extractAddressesFromHtml(addressTagHtml).candidates[0].address,
    'Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131'
  );

  // 7. Google Maps link query preserved verbatim
  const mapWithVenueHtml = `
    <html><body>
      <a href="https://www.google.com/maps/search/?api=1&query=Johnston+Lions+Club,+6501+Merle+Hay+Rd,+Johnston,+IA+50131">Directions</a>
    </body></html>
  `;
  assert.equal(
    extractAddressesFromHtml(mapWithVenueHtml).candidates[0].address,
    'Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131'
  );

  // 8. JSON-LD (plain address) + body prose ("Meeting at Johnston Lions Club") deduplicate and keep literal prefix
  const jsonLdPlusProseHtml = `
    <html><head>
      <script type="application/ld+json">
        {"@context":"https://schema.org","@type":"Church","name":"Covenant OPC","address":{"@type":"PostalAddress","streetAddress":"6501 Merle Hay Rd","addressLocality":"Johnston","addressRegion":"IA","postalCode":"50131"}}
      </script>
    </head><body>
      <p>Meeting at Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131</p>
    </body></html>
  `;
  const r8 = extractAddressesFromHtml(jsonLdPlusProseHtml);
  assert.equal(r8.candidates.length, 1);
  assert.equal(r8.candidates[0].address, 'Meeting at Johnston Lions Club, 6501 Merle Hay Rd, Johnston, IA 50131');
  assert.ok(r8.candidates[0].methods.includes('json-ld'));
  assert.ok(r8.candidates[0].methods.includes('text'));

  // 9. Time + "Address" label before street address is never captured as part of the address
  const timeAndAddressLabelHtml = `
    <html><body>
      <footer>
        <p>Evening Service: 6:15 pm<br>Address<br>1340 S County Trl, East Greenwich, RI 02818</p>
      </footer>
      <address>
        6:15 pm<br>
        Address<br>
        1340 S County Trl, East Greenwich, RI 02818
      </address>
    </body></html>
  `;
  const r9 = extractAddressesFromHtml(timeAndAddressLabelHtml);
  assert.equal(r9.candidates.length, 1);
  assert.equal(r9.candidates[0].address, '1340 S County Trl, East Greenwich, RI 02818');

  const inlineTimeAndLabelHtml = `
    <html><body>
      <div class="location">Sunday 6:15 pm | Address: 1340 S County Trl, East Greenwich, RI 02818</div>
      <p>15 pm, Address, 1340 S County Trl, East Greenwich, RI 02818</p>
    </body></html>
  `;
  const r10 = extractAddressesFromHtml(inlineTimeAndLabelHtml);
  assert.equal(r10.candidates.length, 1);
  assert.equal(r10.candidates[0].address, '1340 S County Trl, East Greenwich, RI 02818');

  // 10. Church's own name as prefix is stripped/ignored, while distinct venues are kept
  const ownChurchPrefixHtml = `
    <html><body>
      <address>
        Grace Presbyterian Church<br>
        100 Main St<br>
        Charlotte, NC 28202
      </address>
      <p><a href="https://www.google.com/maps/search/?api=1&query=Grace+PCA,+100+Main+St,+Charlotte,+NC+28202">Map</a></p>
      <div class="location">Grace Church of Charlotte, 100 Main St, Charlotte, NC 28202</div>
    </body></html>
  `;
  const r11 = extractAddressesFromHtml(ownChurchPrefixHtml, { churchName: 'Grace Presbyterian Church' });
  assert.equal(r11.candidates.length, 1);
  assert.equal(r11.candidates[0].address, '100 Main St, Charlotte, NC 28202');

  const distinctVenueHtml = `
    <html><body>
      <address>
        First Baptist Church<br>
        200 Oak St<br>
        Charlotte, NC 28202
      </address>
      <div class="location">Meeting at Grace Elementary School, 300 Pine St, Charlotte, NC 28202</div>
    </body></html>
  `;
  const r12 = extractAddressesFromHtml(distinctVenueHtml, { churchName: 'First Presbyterian Church' });
  assert.equal(r12.candidates.some((c) => c.address === 'First Baptist Church, 200 Oak St, Charlotte, NC 28202'), true);
  assert.equal(r12.candidates.some((c) => c.address === 'Meeting at Grace Elementary School, 300 Pine St, Charlotte, NC 28202'), true);
});

test('scrapeChurchWebsiteAddress, subpage discovery, staging, and verifyStagedAddressChanges work offline', async () =>
  withTempDir(async (tmp) => {
    const homeWithLink = `
      <html><body>
        <h1>Welcome to Redeemer PCA</h1>
        <nav>
          <a href="/sermons">Sermons</a>
          <a href="/plan-a-visit">Plan a Visit</a>
          <a href="/contact">Contact</a>
        </nav>
      </body></html>
    `;
    const subpages = discoverLocationSubpages(homeWithLink, 'https://redeemer.example/');
    assert.equal(subpages[0], 'https://redeemer.example/plan-a-visit');
    assert.ok(!subpages.some((u) => u.includes('/sermons')));

    const mockFetch = async (url) => {
      if (url === 'https://redeemer.example/' || url === 'https://redeemer.example') {
        return { ok: true, status: 200, url: 'https://redeemer.example/', headers: new Headers({ 'content-type': 'text/html' }), text: async () => homeWithLink };
      }
      if (url === 'https://redeemer.example/plan-a-visit') {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'text/html' }),
          text: async () => '<html><body><div class="location">Meeting at Central Middle School, 500 Pine Ave, Dallas, TX 75201</div></body></html>',
        };
      }
      if (url === 'https://match.example/') {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'text/html' }),
          text: async () => '<html><body><address>Match PCA<br>100 Main Street<br>Charlotte, NC 28202</address></body></html>',
        };
      }
      if (url === 'https://moved.example/') {
        return {
          ok: true,
          status: 200,
          url,
          headers: new Headers({ 'content-type': 'text/html' }),
          text: async () => '<html><body><footer>Sunday Worship: 900 New Blvd, Charlotte, NC 28203</footer></body></html>',
        };
      }
      return { ok: false, status: 404, url, headers: new Headers({ 'content-type': 'text/html' }), text: async () => '' };
    };

    const churches = [
      { id: 'pca-redeemer', name: 'Redeemer PCA', denomination: 'PCA', worship_address: '500 Pine Ave, Dallas, TX 75201', latitude: 32.78, longitude: -96.80, website: 'https://redeemer.example/', status: 'active' },
      { id: 'pca-match', name: 'Match PCA', denomination: 'PCA', worship_address: '100 Main St., Charlotte, NC 28202', latitude: 35.22, longitude: -80.84, website: 'https://match.example/', status: 'active' },
      { id: 'pca-moved', name: 'Moved PCA', denomination: 'PCA', worship_address: '10 Old Rd, Charlotte, NC 28202', latitude: 35.20, longitude: -80.82, website: 'https://moved.example/', status: 'active' },
      { id: 'pca-fb', name: 'Facebook PCA', denomination: 'PCA', worship_address: '20 Oak St, Charlotte, NC 28202', website: 'https://www.facebook.com/fbpca', status: 'active' },
    ];
    saveChurches('PCA', churches, tmp);

    const results = await verifyWebsiteAddresses(churches, { fetchImpl: mockFetch, concurrency: 2 });
    const byId = Object.fromEntries(results.map((r) => [r.church_id, r]));
    assert.equal(byId['pca-redeemer'].outcome, 'venue_enrichment');
    assert.equal(byId['pca-redeemer'].foundOnUrl, 'https://redeemer.example/plan-a-visit');
    assert.equal(byId['pca-match'].outcome, 'match');
    assert.equal(byId['pca-moved'].outcome, 'mismatch');
    assert.equal(byId['pca-fb'].outcome, 'skipped_social');

    // Staging: venue enrichment preserves coords, physical mismatch clears coords
    const grouped = stageWebsiteAddressChanges(results, churches);
    assert.equal(grouped.PCA.length, 2);
    const venueChange = grouped.PCA.find((c) => c.church_id === 'pca-redeemer');
    assert.equal(venueChange.proposed.worship_address, 'Meeting at Central Middle School, 500 Pine Ave, Dallas, TX 75201');
    assert.equal(venueChange.proposed.latitude, 32.78);
    assert.equal(venueChange.proposed.longitude, -96.80);

    const movedChange = grouped.PCA.find((c) => c.church_id === 'pca-moved');
    assert.equal(movedChange.proposed.worship_address, '900 New Blvd, Charlotte, NC 28203');
    assert.equal(movedChange.proposed.latitude, null);
    assert.equal(movedChange.proposed.longitude, null);

    // updateStagedChangeAddress restores coords if user applies "Meeting at ..." on same physical address
    const restored = updateStagedChangeAddress(
      movedChange,
      'Meeting at Old Chapel, 10 Old Rd, Charlotte, NC 28202',
      churches.find((c) => c.id === 'pca-moved')
    );
    assert.equal(restored.proposed.latitude, 35.20);
    assert.equal(restored.proposed.longitude, -80.82);

    // verifyStagedAddressChanges verdicts
    const stagedToVerify = [
      {
        change_id: 'ch1',
        denomination: 'PCA',
        church_id: 'pca-moved',
        action: 'update',
        church_name: 'Moved PCA',
        diffs: [{ field: 'worship_address', old: '10 Old Rd, Charlotte, NC 28202', new: '900 New Blvd, Charlotte, NC 28203' }],
        proposed: { ...churches[2], worship_address: '900 New Blvd, Charlotte, NC 28203' },
      },
      {
        change_id: 'ch2',
        denomination: 'PCA',
        church_id: 'pca-match',
        action: 'update',
        church_name: 'Match PCA',
        diffs: [{ field: 'worship_address', old: '100 Main St, Charlotte, NC 28202', new: '555 Wrong St, Charlotte, NC 28202' }],
        proposed: { ...churches[1], worship_address: '555 Wrong St, Charlotte, NC 28202' },
      },
      {
        change_id: 'ch3',
        denomination: 'PCA',
        church_id: 'pca-missing',
        action: 'update',
        church_name: 'Missing Site PCA',
        diffs: [{ field: 'worship_address', old: '10 Old Rd, Charlotte, NC 28202', new: '20 New Rd, Charlotte, NC 28202' }],
        proposed: { id: 'pca-missing', denomination: 'PCA', name: 'Missing Site PCA', worship_address: '20 New Rd, Charlotte, NC 28202', website: 'https://missing.example/' },
      },
    ];

    const verified = await verifyStagedAddressChanges(stagedToVerify, { fetchImpl: mockFetch });
    assert.equal(verified.changes[0].website_check.verdict, 'matches_proposed');
    assert.equal(verified.changes[1].website_check.verdict, 'matches_existing');
    assert.equal(verified.changes[2].website_check.verdict, 'error');
    assert.equal(verified.counts.checked, 3);
    assert.equal(verified.counts.matches_proposed, 1);
    assert.equal(verified.counts.matches_existing, 1);

    assert.equal(inferEventCommand({ source: 'website_scrape', action: 'update' }), 'verify-addresses');

    // Direct buildAddressChange sanity check
    const noChange = buildAddressChange(churches[1], '100 Main St., Charlotte, NC 28202');
    assert.equal(noChange, null);
    const singleRes = await scrapeChurchWebsiteAddress(churches[1], { fetchImpl: mockFetch });
    assert.equal(singleRes.outcome, 'match');

    // Multiple addresses on website: if any matches existing address, keep existing address and stage no change
    const multiAddrChurch = {
      id: 'pca-multi',
      name: 'Multi Address PCA',
      denomination: 'PCA',
      worship_address: '200 Existing Way, Raleigh, NC 27601',
      website: 'https://multi.example/',
      status: 'active',
    };
    const multiFetch = async (url) => ({
      ok: true,
      status: 200,
      url,
      headers: new Headers({ 'content-type': 'text/html' }),
      text: async () => `
        <html><head>
          <script type="application/ld+json">
            {"@context":"https://schema.org","@type":"Event","location":{"@type":"Place","address":{"@type":"PostalAddress","streetAddress":"999 Conference Center Dr","addressLocality":"Raleigh","addressRegion":"NC","postalCode":"27602"}}}
          </script>
        </head><body>
          <footer><p>Sunday Worship: 200 Existing Way, Raleigh, NC 27601</p></footer>
        </body></html>
      `,
    });
    const multiRes = await scrapeChurchWebsiteAddress(multiAddrChurch, { fetchImpl: multiFetch });
    assert.equal(multiRes.outcome, 'match');
    assert.equal(multiRes.websiteAddress, '200 Existing Way, Raleigh, NC 27601');
    assert.equal(Object.keys(stageWebsiteAddressChanges([multiRes], [multiAddrChurch])).length, 0);
  }));

test('simplifyForGeocode strips extra notes and recheckVerifyAddressCoords keeps nearby Google Places pins and warns on unfound', async () =>
  withTempDir(async (tmp) => {
    assert.equal(
      simplifyForGeocode('4888 Browns Bridge Rd, Cumming, GA (in the Gym at the SJBA North Campus)'),
      '4888 Browns Bridge Rd, Cumming, GA'
    );
    assert.equal(
      simplifyForGeocode('3938 County Road 26 (Concession 3), Brockville, ON K6V 5T2'),
      '3938 County Road 26, Brockville, ON K6V 5T2'
    );
    assert.equal(
      simplifyForGeocode('4960 US-220, Summerfield, NC 27358 미국'),
      '4960 US-220, Summerfield, NC 27358'
    );
    assert.equal(
      simplifyForGeocode('607 Jackson Street Thomson, GA 30824 United States'),
      '607 Jackson Street Thomson, GA 30824'
    );
    assert.equal(
      simplifyForGeocode('Mornings at Darby Avenue Elementary School, 10818 Darby Ave, Porter Ranch, CA 91326\u200B\u200B - Afternoons at BayCities Church Lomita\u200B, 2043 Lomita Blvd, Lomita, CA 90717'),
      '10818 Darby Ave, Porter Ranch, CA 91326'
    );
    assert.equal(
      simplifyForGeocode('Morning at Bennett Funeral Home, West Chapel, 11020 West Broad Street, Glen Allen, VA 23060 - Evening at Velocity Christian Church, 3300 Church Road, Richmond, VA 23233'),
      '11020 West Broad Street, Glen Allen, VA 23060'
    );
    assert.equal(
      simplifyForGeocode('High Point Friends School, 800-A Quaker Lane, High Point, NC 27262'),
      '800 Quaker Lane, High Point, NC 27262'
    );
    assert.equal(
      simplifyForGeocode('43-29 162nd St, Flushing, NY 11358'),
      '43-29 162nd St, Flushing, NY 11358'
    );

    saveChurches('PCA', [
      // 1. Nulled coords in changelog, newly geocoded coords are nearby (~0.1 km) -> restore Google Places pin
      { id: 'pca-restore', name: 'Restore PCA', denomination: 'PCA', worship_address: '100 Main St, Austin, TX 78701', status: 'active' },
      // 2. Existing coords kept when nearby
      { id: 'pca-keep', name: 'Keep PCA', denomination: 'PCA', worship_address: 'Meeting at School, 200 Oak St, Austin, TX 78701', latitude: 30.2701, longitude: -97.7401, status: 'active' },
      // 3. Moved far away (~15 km) -> update to new coords
      { id: 'pca-moved', name: 'Moved PCA', denomination: 'PCA', worship_address: '300 Far Rd, Austin, TX 78701', status: 'active' },
      // 4. Had no prior coords -> fill new coords
      { id: 'pca-fill', name: 'Fill PCA', denomination: 'PCA', worship_address: '400 New St, Austin, TX 78701', status: 'active' },
      // 5. Cannot be geocoded -> emit warning
      { id: 'pca-unfound', name: 'Unfound PCA', denomination: 'PCA', worship_address: 'Blinn House', status: 'active' },
    ], tmp);

    appendEvents([
      {
        timestamp: '2026-12-15T20:00:00Z',
        action: 'update',
        command: 'verify-addresses',
        denomination: 'PCA',
        church_id: 'pca-restore',
        church_name: 'Restore PCA',
        diffs: [
          { field: 'worship_address', old: '100 Main Ave, Austin, TX 78701', new: '100 Main St, Austin, TX 78701' },
          { field: 'latitude', old: 30.2672, new: null },
          { field: 'longitude', old: -97.7431, new: null },
        ],
        source: 'website_scrape',
      },
      {
        timestamp: '2026-12-15T20:01:00Z',
        action: 'update',
        command: 'verify-addresses',
        denomination: 'PCA',
        church_id: 'pca-keep',
        church_name: 'Keep PCA',
        diffs: [
          { field: 'worship_address', old: '200 Oak St, Austin, TX 78701', new: 'Meeting at School, 200 Oak St, Austin, TX 78701' },
        ],
        source: 'website_scrape',
      },
      {
        timestamp: '2026-12-15T20:02:00Z',
        action: 'update',
        command: 'verify-addresses',
        denomination: 'PCA',
        church_id: 'pca-moved',
        church_name: 'Moved PCA',
        diffs: [
          { field: 'worship_address', old: '10 Old Rd, Austin, TX 78701', new: '300 Far Rd, Austin, TX 78701' },
          { field: 'latitude', old: 30.2, new: null },
          { field: 'longitude', old: -97.7, new: null },
        ],
        source: 'website_scrape',
      },
      {
        timestamp: '2026-12-15T20:03:00Z',
        action: 'update',
        command: 'verify-addresses',
        denomination: 'PCA',
        church_id: 'pca-fill',
        church_name: 'Fill PCA',
        diffs: [{ field: 'worship_address', old: 'Austin, TX', new: '400 New St, Austin, TX 78701' }],
        source: 'website_scrape',
      },
      {
        timestamp: '2026-12-15T20:04:00Z',
        action: 'update',
        command: 'verify-addresses',
        denomination: 'PCA',
        church_id: 'pca-unfound',
        church_name: 'Unfound PCA',
        diffs: [
          { field: 'worship_address', old: '160 N Oakland Ave, Pasadena, CA 91101', new: 'Blinn House' },
          { field: 'latitude', old: 34.1486, new: null },
          { field: 'longitude', old: -118.1394, new: null },
        ],
        source: 'website_scrape',
      },
    ], tmp);

    const mockFetch = async (url) => {
      if (url.includes('geocoding.geo.census.gov')) {
        return {
          ok: true,
          text: async () => [
            '"pca-restore","100 Main St, Austin, TX, 78701","Match","Exact","100 MAIN ST, AUSTIN, TX, 78701","-97.7435,30.2675","1","L"',
            '"pca-keep","200 Oak St, Austin, TX, 78701","Match","Exact","200 OAK ST, AUSTIN, TX, 78701","-97.7405,30.2704","2","L"',
            '"pca-moved","300 Far Rd, Austin, TX, 78701","Match","Exact","300 FAR RD, AUSTIN, TX, 78701","-97.8500,30.3500","3","L"',
            '"pca-fill","400 New St, Austin, TX, 78701","Match","Exact","400 NEW ST, AUSTIN, TX, 78701","-97.7100,30.2900","4","L"',
          ].join('\n'),
        };
      }
      return { ok: true, json: async () => [] };
    };

    const res = await recheckVerifyAddressCoords({ repoRoot: tmp, fetchImpl: mockFetch, delayMs: 0 });
    assert.equal(res.total, 5);
    assert.equal(res.restoredOld, 1);
    assert.equal(res.keptOld, 1);
    assert.equal(res.updated, 1);
    assert.equal(res.filled, 1);
    assert.equal(res.notFound, 1);
    assert.equal(res.warnings.length, 1);
    assert.equal(res.warnings[0].church_id, 'pca-unfound');
    assert.equal(res.warnings[0].hadOldCoords, true);

    const byId = Object.fromEntries(loadChurches('PCA', tmp).map((c) => [c.id, c]));
    assert.equal(byId['pca-restore'].latitude, 30.2672);
    assert.equal(byId['pca-restore'].longitude, -97.7431);
    assert.equal(byId['pca-keep'].latitude, 30.2701);
    assert.equal(byId['pca-keep'].longitude, -97.7401);
    assert.equal(byId['pca-moved'].latitude, 30.35);
    assert.equal(byId['pca-moved'].longitude, -97.85);
    assert.equal(byId['pca-fill'].latitude, 30.29);
    assert.equal(byId['pca-fill'].longitude, -97.71);
    assert.equal(byId['pca-unfound'].latitude, undefined);
  }));
