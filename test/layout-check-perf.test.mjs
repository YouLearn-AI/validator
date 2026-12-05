import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { GuardedBrowser } from '../guarded-browser.mjs';
import { createCheckApp } from '../check-app.mjs';
import {
  CheckBusy, createLayoutChecker, isSampleSettled, parseCheckMaxConcurrency, sanitizeSample,
} from '../layout-check.mjs';

const silent = { info() {}, warn() {}, error() {}, log() {} };

function listen(server) {
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
}

const page = (body) => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body style="margin:0;font:16px sans-serif">${body}</body></html>`;

describe('layout-check adaptive early-exit and concurrency helpers (no browser)', () => {
  test('parseCheckMaxConcurrency accepts positive integers and falls back on invalid input', () => {
    const warns = [];
    const log = { warn: (m) => warns.push(m) };
    assert.equal(parseCheckMaxConcurrency(undefined, 2, { log }), 2);
    assert.equal(parseCheckMaxConcurrency('3', 2, { log }), 3);
    assert.equal(warns.length, 0);
    for (const bad of ['0', '-2', '2.5', 'invalid']) {
      assert.equal(parseCheckMaxConcurrency(bad, 2, { log }), 2, bad);
    }
    assert.equal(warns.length, 4);
  });

  test('isSampleSettled requires zero DOM/canvas mutations, zero running animations, loaded fonts and identical findings', () => {
    const baseRaw = {
      W: 390,
      H: 844,
      scrollW: 390,
      domMut: 3,
      canvasOps: 12,
      observerActive: true,
      runningAnims: 0,
      fontsLoaded: true,
      findings: [],
    };
    const a = sanitizeSample(baseRaw);
    const b = sanitizeSample(baseRaw);
    assert.equal(isSampleSettled(a, b), true);

    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, domMut: 4 })), false, 'DOM mutation');
    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, canvasOps: 13 })), false, 'canvas draw');
    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, runningAnims: 1 })), false, 'running animation');
    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, observerActive: false })), false, 'observer inactive');
    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, fontsLoaded: false })), false, 'fonts loading');
    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, scrollW: 450 })), false, 'page width changed');
    assert.equal(isSampleSettled(a, sanitizeSample({ ...baseRaw, domMut: 'forged' })), false, 'forged counter fails safe');
    assert.equal(isSampleSettled(a, sanitizeSample({
      ...baseRaw,
      findings: [{ type: 'overlap', kind: 'html+html', text: 'A | B', box: [0, 0, 20, 20] }],
    })), false, 'findings changed');
  });

  test('createLayoutChecker rejects invalid maxConcurrency and earlyExitSettled options', () => {
    const fakeBrowser = { running: () => true };
    for (const bad of [0, -1, 1.2, NaN, '2']) {
      assert.throws(() => createLayoutChecker(fakeBrowser, { options: { maxConcurrency: bad }, log: silent }), RangeError);
    }
    assert.throws(() => createLayoutChecker(fakeBrowser, { options: { earlyExitSettled: 'yes' }, log: silent }), TypeError);
  });
});

describe('layout-check adaptive early-exit and multi-context concurrency (Chromium)', { timeout: 180_000 }, () => {
  let browser;

  before(() => {
    browser = new GuardedBrowser({ log: silent, killable: true });
  });

  after(async () => {
    await browser.close();
  });

  test('early-exit skips the final sample on a static clean page while animated pages still run all samples', async () => {
    const samplesMs = [300, 600, 1500];
    const opts = { samplesMs, controlWatchMs: 200, loadTimeoutMs: 4000, deadlineMs: 15_000 };
    const cleanHtml = page('<h2 style="margin:20px">Static diagram</h2><p style="margin:20px">Settled content.</p>');
    const animHtml = page(`<canvas id="c" width="300" height="120"></canvas><script>
      const ctx = document.getElementById('c').getContext('2d');
      ctx.font = '16px sans-serif';
      let f = 0;
      (function tick() {
        f += 1;
        ctx.clearRect(0, 0, 300, 120);
        ctx.fillText('Frame label', 20, 60);
        if (f > 5) ctx.fillText('Late overlap', 28, 62);
        requestAnimationFrame(tick);
      })();
    </script>`);

    const earlyChecker = createLayoutChecker(browser, { options: { ...opts, earlyExitSettled: true }, log: silent });
    const fullChecker = createLayoutChecker(browser, { options: { ...opts, earlyExitSettled: false }, log: silent });

    const rEarly = await earlyChecker({ html: cleanHtml, widths: [390] });
    const rFull = await fullChecker({ html: cleanHtml, widths: [390] });
    assert.equal(rEarly.status, 'ok');
    assert.deepEqual(rEarly.findings, []);
    assert.ok(rEarly.timings.total_ms + 400 < rFull.timings.total_ms,
      `expected early exit (${rEarly.timings.total_ms}ms) to beat full (${rFull.timings.total_ms}ms) by >400ms`);

    // Animated canvas page must NOT early-exit: keeps taking all 3 samples.
    const rAnim = await earlyChecker({ html: animHtml, widths: [390] });
    assert.equal(rAnim.status, 'ok');
    const overlap = rAnim.findings.find((f) => f.type === 'overlap');
    assert.ok(overlap, JSON.stringify(rAnim.findings));
    assert.equal(overlap.seen, 3, 'animated page ran all 3 samples');
  });

  test('maxConcurrency: 2 runs two checks concurrently, returns 503 CheckBusy for a third, and releases slots cleanly', async () => {
    const checkLayout = createLayoutChecker(browser, {
      options: { samplesMs: [300, 600, 900], controlWatchMs: 300, loadTimeoutMs: 4000, deadlineMs: 15_000, maxConcurrency: 2 },
      log: silent,
    });
    const html = page('<p style="margin:20px">Hello world</p>');
    const app = createCheckApp({ checkLayout, key: 'k', log: silent });
    const server = http.createServer(app);
    const port = await listen(server);
    const post = () => fetch(`http://127.0.0.1:${port}/check-layout`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'k' },
      body: JSON.stringify({ html, widths: [390] }),
    });
    try {
      const p1 = post();
      const p2 = post();
      await new Promise((resolve) => setTimeout(resolve, 100));
      const p3 = await post();
      assert.equal(p3.status, 503);
      assert.equal(p3.headers.get('retry-after'), '5');
      const [r1, r2] = await Promise.all([p1, p2]);
      assert.equal(r1.status, 200);
      assert.equal(r2.status, 200);
      // Direct busy check verifies CheckBusy error class too.
      const d1 = checkLayout({ html, widths: [390] });
      const d2 = checkLayout({ html, widths: [390] });
      await assert.rejects(checkLayout({ html, widths: [390] }), CheckBusy);
      const [dr1, dr2] = await Promise.all([d1, d2]);
      assert.equal(dr1.status, 'ok');
      assert.equal(dr2.status, 'ok');
    } finally {
      server.closeAllConnections?.();
      server.close();
    }
  });
});
