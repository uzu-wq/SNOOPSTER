#!/usr/bin/env node
'use strict';

/*
 * Local verifier for snoopster.8spine. No dependencies.
 *
 *   node verify.js                 # static checks + mocked tests (no network)
 *   node --experimental-fetch verify.js --live   # also calls the real Apple API
 *
 * On Node 18+ global fetch is available without the flag.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const MODULE_PATH = path.join(__dirname, 'snoopster.8spine');
const CATALOG_PATH = path.join(__dirname, 'snoopster-source.json');
const source = fs.readFileSync(MODULE_PATH, 'utf8');
const liveMode = process.argv.includes('--live');

const FORBIDDEN = [
  /\beval\b/, /\bconstructor\b/, /__proto__/, /\bFunction\b/, /\bimport\s*\(/,
  /\brequire\b/, /\b__r\b/, /\b__d\b/, /\bglobalThis\b/, /\bglobal\b/,
  /\bprocess\b/, /\bwindow\b/, /\bself\b/, /\bHermesInternal\b/, /\bErrorUtils\b/,
  /\bXMLHttpRequest\b/, /\bimportScripts\b/, /\bBuffer\b/, /\bnavigator\b/,
  /\bdocument\b/, /\bnativeModuleProxy\b/
];

const HLS_RE = /^https:\/\/.+\.m3u8(?:\?.*)?$/;

function section(name) {
  console.log('\n== ' + name + ' ==');
}

function toBase64Url(value) {
  return Buffer.from(JSON.stringify(value))
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function makeJwt(payload) {
  return toBase64Url({ alg: 'ES256', typ: 'JWT' }) + '.' + toBase64Url(payload) + '.' + 'A'.repeat(86);
}

function atobPolyfill(value) {
  return Buffer.from(value, 'base64').toString('binary');
}

const atobImpl = typeof atob === 'function' ? atob.bind(global) : atobPolyfill;
const abortControllerImpl = typeof AbortController === 'function' ? AbortController : undefined;

function loadModule(fetchImpl) {
  // Same shape as 8SPINE's module sandbox: the file is the body of a strict-mode function.
  const factory = new Function(
    'fetch', 'atob', 'setTimeout', 'clearTimeout', 'AbortController',
    '"use strict";\n' + source
  );
  return factory(fetchImpl, atobImpl, setTimeout, clearTimeout, abortControllerImpl);
}

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status: status,
    async text() {
      return typeof body === 'string' ? body : JSON.stringify(body);
    },
    async json() {
      return typeof body === 'string' ? JSON.parse(body) : body;
    }
  };
}

function catalogResponse(editorialVideo) {
  const attributes = editorialVideo ? { editorialVideo: editorialVideo } : { name: 'No animated artwork' };
  return response(200, { data: [{ attributes: attributes }] });
}

function emptyVariants() {
  return JSON.stringify({ square: null, tall: null, foreground: null });
}

const HTML = '<!doctype html><script src="/assets/index~test12345.js"></script>';
const DECOY = makeJwt({ iss: 'OTHER', exp: Math.floor(Date.now() / 1000) + 3600 });
const TOKEN = makeJwt({ iss: 'AMPWebPlay', exp: Math.floor(Date.now() / 1000) + 3600 });
const TOKEN_B = makeJwt({ iss: 'AMPWebPlay', exp: Math.floor(Date.now() / 1000) + 7200 });
const BUNDLE = 'const a="' + DECOY + '";const b="' + TOKEN + '";';

const EV = {
  motionDetailSquare: { video: 'https://example.test/square.m3u8' },
  motionSquareVideo1x1: { video: 'https://example.test/square-1x1.m3u8' },
  motionDetailTall: { video: 'https://example.test/tall.m3u8' },
  motionTallVideo3x4: { video: 'https://example.test/tall-3x4.m3u8' }
};

function staticChecks() {
  section('Static checks');
  const hits = FORBIDDEN.filter(function (re) { return re.test(source); }).map(String);
  assert.deepStrictEqual(hits, [], 'forbidden token(s): ' + hits.join(', '));
  assert(!/\bid\s*:\s*(['"`])[^'"`]*liver[^'"`]*\1/i.test(source), 'must not match trusted-module pattern');
  assert(source.indexOf("id: 'snoopster'") !== -1, 'module id is snoopster');
  assert(source.indexOf("name: 'snoopster'") !== -1, 'module name is snoopster');
  new Function('"use strict";\n' + source);
  console.log('syntax OK; forbidden-token scan clean; metadata strings present');

  const catalog = JSON.parse(fs.readFileSync(CATALOG_PATH, 'utf8'));
  const entries = catalog['category:modules'];
  assert(Array.isArray(entries) && entries.length === 1, 'catalog has one module entry');
  const entry = entries[0];
  assert.strictEqual(entry.id, 'snoopster');
  assert.strictEqual(entry.name, 'snoopster');
  assert.strictEqual(entry.download, 'snoopster.8spine');
  assert.strictEqual(entry.version, '1.0.0');
  assert.strictEqual(entry.size, Buffer.byteLength(source, 'utf8'), 'catalog size matches module bytes');
  console.log('catalog OK (' + entry.id + ' v' + entry.version + ', ' + entry.size + ' bytes)');
}

async function mockTests() {
  section('Mocked tests');

  // 1. Token selection + 401 refresh + headers + caching + variant mapping.
  {
    let tokenScrapes = 0;
    let ampCalls = 0;
    async function fetchImpl(url, opts) {
      url = String(url);
      if (url.indexOf('/browse') !== -1) return response(200, HTML);
      if (url.indexOf('/assets/index') !== -1) {
        tokenScrapes++;
        return response(200, BUNDLE);
      }
      if (url.indexOf('amp-api.music.apple.com') !== -1) {
        ampCalls++;
        assert.strictEqual(opts.headers.Authorization, 'Bearer ' + TOKEN);
        assert.strictEqual(opts.headers.Origin, 'https://music.apple.com');
        assert.strictEqual(opts.headers.Accept, 'application/json');
        assert.strictEqual(url, 'https://amp-api.music.apple.com/v1/catalog/us/albums/42?extend=editorialVideo');
        if (ampCalls === 1) return response(401, {});
        return catalogResponse(EV);
      }
      throw new Error('unexpected URL ' + url);
    }
    const mod = loadModule(fetchImpl);
    assert.strictEqual(mod.id, 'snoopster');
    assert.strictEqual(mod.name, 'snoopster');
    assert.strictEqual(mod.version, '1.0.0');
    assert.strictEqual(typeof mod.getAnimatedArtwork, 'function');
    assert.strictEqual(typeof mod.getAnimatedArtworkVariants, 'function');
    assert.strictEqual(typeof mod.getAnimatedArtistArtwork, 'function');

    assert.strictEqual(await mod.getAnimatedArtwork('42', 'us', 'square'), EV.motionDetailSquare.video);
    assert.strictEqual(tokenScrapes, 2, '401 triggers exactly one token re-scrape');
    assert.strictEqual(ampCalls, 2, 'album request retried after token refresh');

    const variants = await mod.getAnimatedArtworkVariants({ id: '42' }, 'US');
    assert.strictEqual(JSON.stringify(variants), JSON.stringify({
      square: EV.motionDetailSquare.video,
      tall: EV.motionDetailTall.video,
      foreground: EV.motionDetailSquare.video
    }));
    assert.strictEqual(ampCalls, 2, 'variants request served from cache');
    assert.strictEqual(await mod.getAnimatedArtwork(42, 'us', 'tall'), EV.motionDetailTall.video);
    assert.strictEqual(await mod.getAnimatedArtwork('42', 'us', 'foreground'), EV.motionDetailSquare.video);
    assert.strictEqual(await mod.getAnimatedArtwork('42', 'us', 'unknown'), EV.motionDetailTall.video);
    assert.strictEqual(await mod.getAnimatedArtwork('42', 'us', 'square'), EV.motionDetailSquare.video);
    assert.strictEqual(ampCalls, 2, 'all variant calls served from cache');

    for (const input of [
      { appleAlbumId: '42' },
      { appleMusicAlbumId: '42' },
      { appleMusicId: '42' },
      { attributes: { playParams: { id: '42' } } },
      '  42  '
    ]) {
      assert.strictEqual(await mod.getAnimatedArtwork(input, 'us', 'square'), EV.motionDetailSquare.video);
    }
    assert.strictEqual(ampCalls, 2, 'ID object forms reuse the cached album');
    console.log('token selection, 401 refresh, headers, caching, variants, ID forms OK');
  }

  // 2. Confirmed no-artwork responses are cached; transient failures are not.
  {
    const counts = {};
    async function fetchImpl(url) {
      url = String(url);
      if (url.indexOf('/browse') !== -1) return response(200, HTML);
      if (url.indexOf('/assets/index') !== -1) return response(200, BUNDLE);
      if (url.indexOf('/albums/no-art') !== -1) {
        counts.noArt = (counts.noArt || 0) + 1;
        return catalogResponse(null);
      }
      if (url.indexOf('/albums/missing') !== -1) {
        counts.missing = (counts.missing || 0) + 1;
        return response(404, {});
      }
      if (url.indexOf('/albums/flaky') !== -1) {
        counts.flaky = (counts.flaky || 0) + 1;
        return counts.flaky === 1 ? response(503, {}) : catalogResponse(EV);
      }
      throw new Error('unexpected URL ' + url);
    }
    const mod = loadModule(fetchImpl);
    assert.strictEqual(emptyVariants(), JSON.stringify(await mod.getAnimatedArtworkVariants('no-art', 'us')));
    assert.strictEqual(await mod.getAnimatedArtwork('no-art', 'us', 'tall'), null);
    assert.strictEqual(counts.noArt, 1, 'confirmed no-artwork response cached');

    assert.strictEqual(await mod.getAnimatedArtwork('missing', 'us', 'tall'), null);
    assert.strictEqual(await mod.getAnimatedArtwork('missing', 'us', 'square'), null);
    assert.strictEqual(counts.missing, 1, 'confirmed 404 cached');

    assert.strictEqual(await mod.getAnimatedArtwork('flaky', 'us', 'tall'), null);
    assert.strictEqual(await mod.getAnimatedArtwork('flaky', 'us', 'tall'), EV.motionDetailTall.video);
    assert.strictEqual(counts.flaky, 2, 'transient 503 was retried, not cached');

    assert.strictEqual(await mod.getAnimatedArtwork('', 'us'), null);
    assert.strictEqual(await mod.getAnimatedArtwork(null, 'us'), null);
    assert.strictEqual(await mod.getAnimatedArtwork({}, 'us'), null);
    assert.strictEqual(JSON.stringify(await mod.getAnimatedArtworkVariants(undefined, 'us')), emptyVariants());
    assert.strictEqual(await mod.getAnimatedArtistArtwork('', 'us'), null);
    console.log('no-artwork caching, 404 caching, transient retry, invalid inputs OK');
  }

  // 3. Token scrape failures are not poisoned.
  {
    let pageCalls = 0;
    async function fetchImpl(url) {
      url = String(url);
      if (url.indexOf('/browse') !== -1) {
        pageCalls++;
        return pageCalls === 1 ? response(500, 'down') : response(200, HTML);
      }
      if (url.indexOf('/assets/index') !== -1) return response(200, BUNDLE);
      if (url.indexOf('amp-api') !== -1) return catalogResponse(EV);
      throw new Error('unexpected URL ' + url);
    }
    const mod = loadModule(fetchImpl);
    assert.strictEqual(await mod.getAnimatedArtwork('88', 'us', 'square'), null);
    assert.strictEqual(await mod.getAnimatedArtwork('88', 'us', 'square'), EV.motionDetailSquare.video);
    assert.strictEqual(pageCalls, 2);
    console.log('token scrape failure recovery OK');
  }

  // 4. Exact variants and real-variant fallback.
  {
    async function fetchImpl(url) {
      url = String(url);
      if (url.indexOf('/browse') !== -1) return response(200, HTML);
      if (url.indexOf('/assets/index') !== -1) return response(200, BUNDLE);
      if (url.indexOf('amp-api') !== -1) {
        return catalogResponse({ motionDetailTall: { video: 'https://example.test/only-tall.m3u8' } });
      }
      throw new Error('unexpected URL ' + url);
    }
    const mod = loadModule(fetchImpl);
    const variants = await mod.getAnimatedArtworkVariants('99', 'us');
    assert.strictEqual(JSON.stringify(variants), JSON.stringify({
      square: null,
      tall: 'https://example.test/only-tall.m3u8',
      foreground: 'https://example.test/only-tall.m3u8'
    }));
    assert.strictEqual(await mod.getAnimatedArtwork('99', 'us', 'square'), 'https://example.test/only-tall.m3u8');
    console.log('exact variants + real-variant fallback OK');
  }

  // 5. Invalid country falls back to US; artist mapping and refresh share one token request.
  {
    let pageCalls = 0;
    let bundleCalls = 0;
    let releaseScrape = null;
    let artistUrl = '';
    let artistCalls = 0;
    async function fetchImpl(url, opts) {
      url = String(url);
      if (url.indexOf('/browse') !== -1) {
        pageCalls++;
        if (pageCalls === 2) {
          return new Promise(function (resolve) {
            releaseScrape = function () { resolve(response(200, HTML)); };
          });
        }
        return response(200, HTML);
      }
      if (url.indexOf('/assets/index') !== -1) {
        bundleCalls++;
        return response(200, bundleCalls === 2 ? 'const t="' + TOKEN_B + '";' : BUNDLE);
      }
      if (url.indexOf('/artists/') !== -1) {
        artistCalls++;
        artistUrl = url;
        if (opts.headers.Authorization === 'Bearer ' + TOKEN) return response(401, {});
        return catalogResponse({
          motionArtistSquare1x1: { video: 'https://example.test/artist-square.m3u8' },
          motionArtistFullscreen16x9: { video: 'https://example.test/artist-fullscreen.m3u8' }
        });
      }
      if (url.indexOf('/albums/') !== -1) {
        if (opts.headers.Authorization === 'Bearer ' + TOKEN) return response(401, {});
        return catalogResponse(EV);
      }
      throw new Error('unexpected URL ' + url);
    }
    const mod = loadModule(fetchImpl);
    // This call uses TOKEN, gets a 401, and starts a gated token refresh.
    const first = mod.getAnimatedArtwork('country-test', 'zzz', 'square');
    await new Promise(function (resolve) { setTimeout(resolve, 20); });
    assert.strictEqual(typeof releaseScrape, 'function', 'refresh is pending');
    // Calls made while the refresh is pending must share that one refresh.
    const pending = [
      first,
      mod.getAnimatedArtwork('second-album', 'us', 'square'),
      mod.getAnimatedArtistArtwork('555', 'us', 'square'),
      mod.getAnimatedArtistArtwork('555', 'us', 'tall')
    ];
    await new Promise(function (resolve) { setTimeout(resolve, 10); });
    releaseScrape();
    const results = await Promise.all(pending);
    assert.strictEqual(results[0], EV.motionDetailSquare.video);
    assert.strictEqual(results[1], EV.motionDetailSquare.video);
    assert.strictEqual(results[2], 'https://example.test/artist-square.m3u8');
    assert.strictEqual(results[3], 'https://example.test/artist-fullscreen.m3u8');
    assert.strictEqual(pageCalls, 2, 'token page fetched once for initial scrape + once for refresh');
    assert.strictEqual(bundleCalls, 2, 'concurrent 401s shared one refresh');
    assert.strictEqual(artistCalls, 1, 'artist variants shared one album query');
    assert(artistUrl.indexOf('/catalog/us/artists/555?extend=editorialVideo') !== -1, 'invalid country normalized to us');
    console.log('shared token refresh, invalid country fallback, artist mapping OK');
  }
}

async function liveTests() {
  section('Live Apple Music tests');
  if (typeof fetch !== 'function') {
    throw new Error('live tests need global fetch. On Node 16 run: node --experimental-fetch verify.js --live');
  }
  const realFetch = global.fetch;
  let fetchCount = 0;
  async function countingFetch(url, opts) {
    fetchCount++;
    return realFetch(url, opts);
  }
  const mod = loadModule(countingFetch);

  const variants = await mod.getAnimatedArtworkVariants('1708308989', 'us');
  assert(HLS_RE.test(variants.square || ''), '1989 square HLS URL');
  assert(HLS_RE.test(variants.tall || ''), '1989 tall HLS URL');
  assert(HLS_RE.test(variants.foreground || ''), '1989 foreground HLS URL');
  assert.notStrictEqual(variants.square, variants.tall, 'square and tall are distinct real variants');
  console.log("1989 (Taylor's Version): square + tall + foreground HLS OK");

  const before = fetchCount;
  assert.strictEqual(await mod.getAnimatedArtwork('1708308989', 'us', 'square'), variants.square);
  assert.strictEqual(await mod.getAnimatedArtwork('1708308989', 'us', 'tall'), variants.tall);
  assert.strictEqual(await mod.getAnimatedArtwork({ id: '1708308989' }, 'us', 'foreground'), variants.foreground);
  assert.strictEqual(fetchCount, before, 'repeated calls served from memory cache');
  console.log('cache + ID object input OK');

  const noArt = await mod.getAnimatedArtworkVariants('1440933512', 'us');
  assert.strictEqual(JSON.stringify(noArt), emptyVariants(), 'non-animated album returns all null');
  assert.strictEqual(await mod.getAnimatedArtwork('1440933512', 'us', 'tall'), null);
  console.log('non-animated album returns null OK');

  const beforeInvalid = fetchCount;
  assert.strictEqual(await mod.getAnimatedArtwork('', 'us'), null);
  assert.strictEqual(await mod.getAnimatedArtistArtwork(null, 'us'), null);
  assert.strictEqual(fetchCount, beforeInvalid, 'invalid inputs make no requests');
  console.log('invalid inputs make no requests OK');

  const artistTall = await mod.getAnimatedArtistArtwork('1031397873', 'us', 'tall');
  const artistSquare = await mod.getAnimatedArtistArtwork('1031397873', 'us', 'square');
  assert(HLS_RE.test(artistTall || ''), 'artist tall HLS URL');
  assert(HLS_RE.test(artistSquare || ''), 'artist square HLS URL');
  assert.notStrictEqual(artistTall, artistSquare, 'artist tall/square are distinct');
  console.log('artist artwork OK');

  const gb = await mod.getAnimatedArtworkVariants('1708308989', 'gb');
  assert(HLS_RE.test(gb.square || '') || HLS_RE.test(gb.tall || ''), 'GB storefront has artwork');
  console.log('storefront input OK');

  const urls = Array.from(new Set([
    variants.square, variants.tall, variants.foreground, artistTall, artistSquare, gb.square, gb.tall, gb.foreground
  ].filter(Boolean)));
  for (const url of urls) {
    const res = await realFetch(url, { headers: { Range: 'bytes=0-600' } });
    const body = await res.text();
    assert(res.status === 200 || res.status === 206, 'HLS status ' + res.status);
    assert(/mpegurl/i.test(res.headers.get('content-type') || ''), 'HLS content-type');
    assert(body.indexOf('#EXTM3U') === 0, 'HLS playlist marker');
  }
  console.log('all ' + urls.length + ' returned HLS playlists are live and valid');
}

(async function main() {
  staticChecks();
  await mockTests();
  if (liveMode) await liveTests();
  console.log('\nALL ' + (liveMode ? 'STATIC + MOCK + LIVE' : 'STATIC + MOCK') + ' CHECKS PASSED');
})().catch(function (err) {
  console.error('\nVERIFY FAILED:', err && err.stack ? err.stack : err);
  process.exit(1);
});
