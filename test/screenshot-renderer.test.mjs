import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { GuardedBrowser } from '../guarded-browser.mjs';
import { UrlRefused } from '../egress-guard.mjs';
import { createScreenshotRenderer } from '../screenshot-renderer.mjs';

function fakeBrowser({ delayMs = 30, failOn = () => false } = {}) {
  let active = 0;
  let peak = 0;
  const started = [];
  const closed = [];
  let seq = 0;

  return {
    get active() { return active; },
    get peak() { return peak; },
    started,
    closed,
    async newContext() {
      const id = ++seq;
      active += 1;
      if (active > peak) peak = active;
      started.push(id);
      let currentHtml = '';
      return {
        async newPage() {
          return {
            async setContent(html) { currentHtml = html; },
            async goto(url) { currentHtml = url; },
            async evaluate() {
              await new Promise((r) => setTimeout(r, delayMs));
              if (failOn(currentHtml, id)) throw new Error('simulated paint failure');
            },
            async screenshot() { return Buffer.from(`shot-${id}`); },
          };
        },
        async close() {
          active -= 1;
          closed.push(id);
        },
      };
    },
  };
}

describe('screenshot renderer concurrency and paint readiness', () => {
  test('bounds concurrent browser contexts and runs queued renders in FIFO order', async () => {
    const browser = fakeBrowser({ delayMs: 40 });
    const render = createScreenshotRenderer(browser, { maxConcurrency: 2 });

    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => render({ html: `<p>${i}</p>` })),
    );

    assert.equal(browser.peak, 2);
    assert.equal(browser.active, 0);
    assert.deepEqual(browser.started, [1, 2, 3, 4, 5, 6]);
    assert.equal(browser.closed.length, 6);
    assert.deepEqual(
      results.map((b64) => Buffer.from(b64, 'base64').toString()),
      ['shot-1', 'shot-2', 'shot-3', 'shot-4', 'shot-5', 'shot-6'],
    );
  });

  test('releases the semaphore slot when a render fails so queued work continues', async () => {
    const browser = fakeBrowser({ delayMs: 25, failOn: (html) => html.includes('BOOM') });
    const render = createScreenshotRenderer(browser, { maxConcurrency: 1 });

    const [first, second] = await Promise.allSettled([
      render({ html: '<p>BOOM</p>' }),
      render({ html: '<p>ok</p>' }),
    ]);

    assert.equal(first.status, 'rejected');
    assert.equal(second.status, 'fulfilled');
    assert.equal(browser.peak, 1);
    assert.equal(browser.active, 0);
  });

  test('refuses private URLs before waiting on a semaphore slot', async () => {
    const browser = fakeBrowser({ delayMs: 120 });
    const render = createScreenshotRenderer(browser, { maxConcurrency: 1 });

    const slow = render({ html: '<p>occupy slot</p>' });
    const t0 = Date.now();
    await assert.rejects(render({ url: 'http://127.0.0.1/' }), UrlRefused);
    assert.ok(Date.now() - t0 < 80, 'refused URL should not wait for busy slot');
    await slow;
    assert.equal(browser.active, 0);
  });

  test('rejects invalid maxConcurrency values', () => {
    const browser = fakeBrowser();
    for (const bad of [0, -1, 1.5, '2', null, NaN]) {
      assert.throws(() => createScreenshotRenderer(browser, { maxConcurrency: bad }), /positive integer/);
    }
  });

  describe('with real headless Chromium', () => {
    let browser;
    before(() => {
      const silent = { info() {}, warn() {}, error() {}, log() {} };
      browser = new GuardedBrowser({ log: silent });
    });
    after(async () => {
      await browser.close();
    });

    test('renders inline HTML with SVG image after deterministic paint settle', async () => {
      const render = createScreenshotRenderer(browser, { maxConcurrency: 2 });
      const dataSvg = 'data:image/svg+xml,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="#0a0"/></svg>',
      );
      const b64 = await render({
        html: `<!doctype html><body style="margin:0;background:#123"><img src="${dataSvg}" width="40" height="40"></body>`,
        width: 320,
        height: 200,
        format: 'png',
      });
      const buf = Buffer.from(b64, 'base64');
      assert.deepEqual(buf.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      assert.equal(buf.readUInt32BE(16), 320);
      assert.equal(buf.readUInt32BE(20), 200);
    });
  });
});
