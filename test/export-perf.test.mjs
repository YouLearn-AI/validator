import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import { unzipSync } from 'fflate';
import { GuardedBrowser } from '../guarded-browser.mjs';
import { createExportApp } from '../export-app.mjs';
import {
  cropPngBand, decodePng, DOCX_MAGIC, planPictureBands, WordConverter, wordPictures,
} from '../export-docx.mjs';
import {
  cacheTtlForResponse, createExportAssetCache, createExportRenderer, ExportBusy, ExportTimeout,
  parseMaxConcurrency, sanitizeCachedHeaders,
} from '../export-renderer.mjs';

const silent = { info() {}, warn() {}, error() {}, log() {} };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

describe('export asset cache and concurrency helpers (no browser)', () => {
  test('parseMaxConcurrency accepts positive integers, clamps above max, and falls back safely on invalid values', () => {
    const warns = [];
    const log = { warn: (m) => warns.push(m) };
    assert.equal(parseMaxConcurrency(undefined, 2, { log }), 2);
    assert.equal(parseMaxConcurrency('', 2, { log }), 2);
    assert.equal(parseMaxConcurrency('3', 2, { log }), 3);
    assert.equal(parseMaxConcurrency(' 4 ', 2, { log }), 4);
    assert.equal(warns.length, 0);
    assert.equal(parseMaxConcurrency('50', 2, { log }), 4);
    assert.equal(warns.length, 1);
    for (const bad of ['0', '-1', '1.5', 'abc', '2px', 'NaN']) {
      assert.equal(parseMaxConcurrency(bad, 2, { log }), 2, bad);
    }
    assert.equal(warns.length, 7);
  });

  test('sanitizeCachedHeaders strips wire-encoding, hop-by-hop and cookie headers and sets exact content-length', () => {
    const clean = sanitizeCachedHeaders({
      'Content-Type': 'application/javascript; charset=utf-8',
      'Content-Encoding': 'gzip',
      'Content-Length': '123',
      'Transfer-Encoding': 'chunked',
      'Set-Cookie': 'session=secret',
      Connection: 'keep-alive',
      'Cache-Control': 'public, max-age=31536000, immutable',
    }, 4096);
    assert.deepEqual(clean, {
      'content-type': 'application/javascript; charset=utf-8',
      'cache-control': 'public, max-age=31536000, immutable',
      'content-length': '4096',
    });
  });

  test('cacheTtlForResponse caches immutable /_next/static/* and static assets while refusing private/no-store/cookies/vary:*', () => {
    const opts = { defaultTtlMs: 300_000, immutableTtlMs: 3_600_000 };
    assert.equal(
      cacheTtlForResponse({
        url: 'https://app.youlearn.ai/_next/static/chunks/main.js',
        resourceType: 'script',
        status: 200,
        headers: { 'cache-control': 'public, max-age=31536000, immutable' },
      }, opts),
      3_600_000,
    );
    assert.equal(
      cacheTtlForResponse({
        url: 'https://app.youlearn.ai/assets/katex/fonts/KaTeX_Main.woff2',
        resourceType: 'font',
        status: 200,
        headers: { vary: 'Accept-Encoding' },
      }, opts),
      300_000,
    );
    // Non-immutable static assets cap max-age at defaultTtlMs, not immutableTtlMs.
    assert.equal(
      cacheTtlForResponse({
        url: 'https://app.youlearn.ai/assets/print.css',
        resourceType: 'stylesheet',
        status: 200,
        headers: { 'cache-control': 'public, max-age=86400' },
      }, opts),
      300_000,
    );
    assert.equal(
      cacheTtlForResponse({
        url: 'https://app.youlearn.ai/export-print/en',
        resourceType: 'document',
        status: 200,
        headers: { 'cache-control': 'public, max-age=60' },
      }, opts),
      60_000,
    );
    assert.equal(
      cacheTtlForResponse({
        url: 'https://app.youlearn.ai/export-print/en',
        resourceType: 'document',
        status: 200,
        headers: {},
      }, opts),
      0,
    );
    for (const bad of [
      { status: 302, headers: {} },
      { status: 404, headers: {} },
      { status: 200, headers: { 'cache-control': 'no-store' } },
      { status: 200, headers: { 'cache-control': 'private, max-age=600' } },
      { status: 200, headers: { 'cache-control': 'no-cache' } },
      { status: 200, headers: { 'cache-control': 'max-age=0' } },
      { status: 200, headers: { 'set-cookie': 'a=1' } },
      { status: 200, headers: { vary: '*' } },
      { status: 200, headers: { vary: 'Accept-Language' } },
      { status: 200, headers: { vary: 'Accept-Encoding, Cookie' } },
    ]) {
      assert.equal(
        cacheTtlForResponse({
          url: 'https://app.youlearn.ai/_next/static/chunks/app.js',
          resourceType: 'script',
          ...bad,
        }, opts),
        0,
        JSON.stringify(bad),
      );
    }
  });

  test('createExportAssetCache enforces LRU eviction by entry count, byte budget, item cap and TTL', () => {
    let clock = 1000;
    const cache = createExportAssetCache({ maxBytes: 10, maxEntries: 2, maxItemBytes: 6, now: () => clock });
    const h = { 'content-type': 'text/plain' };
    assert.equal(cache.set('too-big', { status: 200, headers: h, body: Buffer.alloc(7), ttlMs: 1000 }), false);
    assert.equal(cache.set('a', { status: 200, headers: h, body: Buffer.from('12345'), ttlMs: 500 }), true);
    assert.equal(cache.set('b', { status: 200, headers: h, body: Buffer.from('67890'), ttlMs: 1000 }), true);
    assert.equal(cache.size, 2);
    assert.equal(cache.bytes, 10);
    // Touch 'a' so 'b' becomes least recently used.
    const hitA = cache.get('a');
    assert.equal(hitA.body.toString(), '12345');
    hitA.headers['x-mutated'] = '1';
    assert.equal(cache.get('a').headers['x-mutated'], undefined, 'returned headers are cloned');
    assert.equal(cache.set('c', { status: 200, headers: h, body: Buffer.from('abcde'), ttlMs: 1000 }), true);
    assert.equal(cache.get('b'), null, 'LRU entry evicted');
    assert.notEqual(cache.get('a'), null);
    assert.notEqual(cache.get('c'), null);
    assert.equal(cache.bytes, 10);
    // TTL expiration frees bytes lazily.
    clock += 600;
    assert.equal(cache.get('a'), null);
    assert.equal(cache.bytes, 5);
  });

  test('createExportRenderer rejects invalid maxConcurrency and cache configuration', () => {
    const fakeBrowser = { running: () => true };
    const make = (options) => createExportRenderer(fakeBrowser, { printUrl: 'https://print.test/export-print', options, log: silent });
    for (const bad of [0, -1, 1.5, NaN, '2']) {
      assert.throws(() => make({ maxConcurrency: bad }), RangeError);
    }
    assert.throws(() => make({ assetCacheMaxBytes: -1 }), RangeError);
    assert.throws(() => make({ assetCacheMaxEntries: 1.5 }), RangeError);
    assert.throws(() => make({ assetCacheTtlMs: Infinity }), RangeError);
  });

  test('planPictureBands groups pictures within height/gap limits and preserves original indices', () => {
    const pics = [
      { name: 'picture-0.png', clip: { x: 10, y: 3000, width: 200, height: 100 } },
      { name: 'picture-1.png', clip: { x: 10, y: 100, width: 200, height: 100 } },
      { name: 'picture-2.png', clip: { x: 10, y: 250, width: 200, height: 100 } },
    ];
    const bands = planPictureBands(pics, { maxHeight: 1000, maxGap: 400, maxArea: 1_000_000 });
    assert.equal(bands.length, 2);
    assert.deepEqual(bands[0].items.map((x) => x.index), [1, 2]);
    assert.deepEqual(bands[1].items.map((x) => x.index), [0]);
  });

  test('wordPictures falls back cleanly to per-picture screenshots when band PNG decoding fails', async () => {
    const calls = [];
    const fakePage = {
      async screenshot({ clip }) {
        calls.push(clip);
        return Buffer.from(`mock-${clip.x}-${clip.y}`);
      },
    };
    const pics = [
      { name: 'picture-0.png', clip: { x: 0, y: 0, width: 50, height: 50 } },
      { name: 'picture-1.png', clip: { x: 0, y: 60, width: 50, height: 50 } },
    ];
    const result = await wordPictures(fakePage, pics, 5000);
    assert.deepEqual(result.map((r) => [r.name, r.bytes.toString()]), [
      ['picture-0.png', 'mock-0-0'],
      ['picture-1.png', 'mock-0-60'],
    ]);
    // 1 band screenshot attempt + 2 fallback screenshots.
    assert.equal(calls.length, 3);
  });
});

describe('export caching, parallel DOCX captures and multi-context concurrency (Chromium)', { timeout: 180_000 }, () => {
  let server;
  let port;
  let browser;
  let word;
  const hitCounts = new Map();
  let delayMs = 0;

  const PRINT_HTML = `<!doctype html><html><head><meta charset="utf-8">
<link rel="stylesheet" href="/_next/static/css/print.css">
<script src="/_next/static/chunks/helper.js"></script>
</head><body><main class="export-print" id="doc"></main><script>
window.__youlearnExportRender = async (doc) => {
  const root = document.getElementById('doc');
  root.innerHTML = '';
  const h1 = document.createElement('h1');
  h1.textContent = doc.title + ':' + (window.__helperLoaded || 'missing');
  root.append(h1);
  let diagrams = 0;
  for (const out of doc.outputs) {
    for (const ch of out.chunks) {
      if (ch.type === 'diagrams') {
        const count = Number(ch.content);
        for (let i = 0; i < count; i++) {
          diagrams += 1;
          const fig = document.createElement('figure');
          fig.style.cssText = 'margin:10px 0;height:90px;border:2px solid #222;background:hsl(' + ((i * 29) % 360) + ',65%,88%);';
          fig.innerHTML = '<svg width="180" height="60"><rect x="4" y="4" width="170" height="52" fill="#1d4ed8"/><text x="16" y="36" fill="#fff" font-size="16">Block ' + i + '</text></svg>';
          root.append(fig);
        }
      } else {
        const p = document.createElement('p');
        p.textContent = ch.content;
        root.append(p);
      }
    }
  }
  return { diagrams, imagesFailed: 0 };
};
</script></body></html>`;

  const gzipCss = zlib.gzipSync(Buffer.from('body { margin: 0; font-family: sans-serif; color: #171717; }'));
  const gzipJs = zlib.gzipSync(Buffer.from('window.__helperLoaded = "ok";'));

  before(async () => {
    server = http.createServer((req, res) => {
      hitCounts.set(req.url, (hitCounts.get(req.url) || 0) + 1);
      const send = () => {
        if (req.url === '/_next/static/css/print.css') {
          res.writeHead(200, {
            'content-type': 'text/css; charset=utf-8',
            'content-encoding': 'gzip',
            'cache-control': 'public, max-age=31536000, immutable',
          });
          res.end(gzipCss);
          return;
        }
        if (req.url === '/_next/static/chunks/helper.js') {
          res.writeHead(200, {
            'content-type': 'application/javascript; charset=utf-8',
            'content-encoding': 'gzip',
            'cache-control': 'public, max-age=31536000, immutable',
          });
          res.end(gzipJs);
          return;
        }
        if (req.url.startsWith('/hang/')) return;
        if (req.url.startsWith('/export-print/')) {
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'private, no-cache, no-store, max-age=0',
          });
          res.end(PRINT_HTML);
          return;
        }
        res.writeHead(404).end();
      };
      if (delayMs > 0) setTimeout(send, delayMs);
      else send();
    });
    port = await listen(server);
    browser = new GuardedBrowser({
      killable: true,
      log: silent,
      guard: { log: silent, logHosts: false, httpsOnly: true, trusted: [{ host: '127.0.0.1', port }] },
    });
    word = new WordConverter({ maxIdleWorkers: 2 });
  });

  after(async () => {
    await Promise.all([browser.close(), word.close()]);
    server.closeAllConnections?.();
    server.close();
  });

  test('caches gzipped /_next/static/* assets across exports with 0 repeat origin fetches', async () => {
    hitCounts.clear();
    delayMs = 0;
    const render = createExportRenderer(browser, {
      printUrl: `http://127.0.0.1:${port}/export-print`,
      word,
      log: silent,
    });
    const doc = { title: 'CacheTest', language: 'en', outputs: [{ kind: 'answer', title: null, chunks: [{ type: 'response', content: 'Hello' }] }] };
    const first = await render(doc, 'pdf');
    assert.equal(first.file.subarray(0, 5).toString(), '%PDF-');
    assert.equal(first.cacheHits, 0);
    assert.equal(hitCounts.get('/_next/static/css/print.css'), 1);
    assert.equal(hitCounts.get('/_next/static/chunks/helper.js'), 1);

    const second = await render(doc, 'pdf');
    assert.equal(second.file.subarray(0, 5).toString(), '%PDF-');
    assert.equal(second.cacheHits, 2);
    assert.equal(hitCounts.get('/_next/static/css/print.css'), 1, 'CSS served from cache');
    assert.equal(hitCounts.get('/_next/static/chunks/helper.js'), 1, 'JS served from cache');
    assert.equal(hitCounts.get('/export-print/en'), 2, 'no-store HTML is never cached');
  });

  test('banded wordPictures matches serial page.screenshot pixel-for-pixel across multiple bands', async () => {
    const context = await browser.newContext({ viewport: { width: 688, height: 1000 }, deviceScaleFactor: 2 });
    try {
      const page = await context.newPage();
      await page.emulateMedia({ media: 'print' });
      const items = Array.from({ length: 18 }, (_, i) => (
        `<div style="height:180px;margin:14px 0;border:2px solid #222;background:hsl(${i * 20},60%,88%)">`
        + `<svg width="200" height="80"><rect x="4" y="4" width="190" height="72" fill="#4f46e5"/><text x="20" y="45" fill="#fff" font-size="18">Item ${i}</text></svg></div>`
      )).join('');
      await page.setContent(`<!doctype html><html><body style="margin:0">${items}</body></html>`);
      const pics = await page.evaluate(() => [...document.querySelectorAll('div')].map((el, i) => {
        const r = el.getBoundingClientRect();
        return { name: `picture-${i}.png`, clip: { x: r.left, y: r.top + scrollY, width: r.width, height: r.height } };
      }));
      // Shuffle input order to verify output order matches input array order, not Y order.
      const shuffled = [...pics].reverse();
      const serial = [];
      for (const { name, clip } of shuffled) {
        serial.push({ name, bytes: await page.screenshot({ type: 'png', clip, fullPage: true, animations: 'disabled', timeout: 30_000 }) });
      }
      const banded = await wordPictures(page, shuffled, 30_000);
      assert.equal(banded.length, serial.length);
      for (let i = 0; i < serial.length; i += 1) {
        assert.equal(banded[i].name, serial[i].name);
        const expected = await decodePng(serial[i].bytes);
        const actual = await decodePng(banded[i].bytes);
        assert.equal(actual.width, expected.width, `width ${i}`);
        assert.equal(actual.height, expected.height, `height ${i}`);
        assert.equal(actual.colorType, expected.colorType, `colorType ${i}`);
        assert.ok(actual.pixels.equals(expected.pixels), `pixels mismatch at ${i}`);
      }
      // Also verify cropPngBand throws on scale mismatch so fallback triggers safely.
      await assert.rejects(
        cropPngBand(serial[0].bytes, { x: 0, y: 0, width: 13, height: 13 }, [{ index: 0, name: 'x.png', clip: { x: 0, y: 0, width: 10, height: 10 } }]),
        /scale_mismatch/,
      );
    } finally {
      await context.close();
    }
  });

  test('maxConcurrency: 2 runs two exports in parallel, returns 503 ExportBusy for a third, and releases slots on completion', async () => {
    delayMs = 250;
    const rawRender = createExportRenderer(browser, {
      printUrl: `http://127.0.0.1:${port}/export-print`,
      word,
      log: silent,
      options: { maxConcurrency: 2 },
    });
    let entered = 0;
    let bothStarted;
    const twoInFlight = new Promise((resolve) => { bothStarted = resolve; });
    const render = (d, fmt) => {
      const promise = rawRender(d, fmt);
      entered += 1;
      if (entered === 2) bothStarted();
      return promise;
    };
    const app = createExportApp({ render, key: 'k', log: silent });
    const appServer = http.createServer(app);
    const appPort = await listen(appServer);
    const doc = { title: 'Conc', language: 'en', outputs: [{ kind: 'answer', title: null, chunks: [{ type: 'response', content: 'Parallel' }] }] };
    const post = () => fetch(`http://127.0.0.1:${appPort}/render-pdf`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ document: doc }),
    });
    try {
      const p1 = post();
      const p2 = post();
      await twoInFlight;
      const r3 = await post();
      assert.equal(r3.status, 503);
      assert.equal(r3.headers.get('retry-after'), '5');
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      // Both slots released: another request succeeds immediately.
      delayMs = 0;
      const r4 = await post();
      assert.equal(r4.status, 200);
    } finally {
      delayMs = 0;
      appServer.closeAllConnections?.();
      appServer.close();
    }
  });

  test('concurrent DOCX renders isolate failures: one timed-out export does not kill a sibling Word conversion', async () => {
    delayMs = 0;
    const doc = { title: 'DocxConc', language: 'en', outputs: [{ kind: 'answer', title: null, chunks: [{ type: 'diagrams', content: '4' }] }] };
    const healthy = createExportRenderer(browser, {
      printUrl: `http://127.0.0.1:${port}/export-print`,
      word,
      log: silent,
      options: { maxConcurrency: 2 },
    });
    const hanging = createExportRenderer(browser, {
      printUrl: `http://127.0.0.1:${port}/hang`,
      word,
      log: silent,
      options: { maxConcurrency: 2, deadlineMs: 400, teardownMs: 2000 },
    });
    const [okRes, errRes] = await Promise.allSettled([healthy(doc, 'docx'), hanging(doc, 'docx')]);
    assert.equal(okRes.status, 'fulfilled');
    assert.ok(okRes.value.file.subarray(0, 4).equals(DOCX_MAGIC));
    const media = Object.keys(unzipSync(new Uint8Array(okRes.value.file))).filter((n) => n.startsWith('word/media/'));
    assert.equal(media.length, 4);
    assert.equal(errRes.status, 'rejected');
    assert.ok(errRes.reason instanceof ExportTimeout);
  });
});
