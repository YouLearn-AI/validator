import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { GuardedBrowser } from '../guarded-browser.mjs';
import { UrlRefused } from '../egress-guard.mjs';
import { createScreenshotRenderer } from '../screenshot-renderer.mjs';

function fakeBrowser({ delayMs = 30, failOn = () => false, failCloseOn = () => false } = {}) {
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
            },
            async screenshot() {
              if (failOn(currentHtml, id)) throw new Error('simulated screenshot failure');
              return Buffer.from(`shot-${id}`);
            },
          };
        },
        async close() {
          active -= 1;
          closed.push(id);
          if (failCloseOn(currentHtml, id)) throw new Error('simulated close failure');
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

  test('releases the semaphore slot when a render or context.close fails so queued work continues', async () => {
    const browser = fakeBrowser({
      delayMs: 25,
      failOn: (html) => html.includes('BOOM'),
      failCloseOn: (html) => html.includes('CLOSE_FAIL'),
    });
    const render = createScreenshotRenderer(browser, { maxConcurrency: 1 });

    const [first, second, third] = await Promise.allSettled([
      render({ html: '<p>BOOM</p>' }),
      render({ html: '<p>CLOSE_FAIL</p>' }),
      render({ html: '<p>ok</p>' }),
    ]);

    assert.equal(first.status, 'rejected');
    assert.equal(second.status, 'rejected');
    assert.equal(third.status, 'fulfilled');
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

  test('rejects invalid maxConcurrency and paintSettleTimeoutMs values', () => {
    const browser = fakeBrowser();
    for (const bad of [0, -1, 1.5, '2', null, NaN]) {
      assert.throws(() => createScreenshotRenderer(browser, { maxConcurrency: bad }), /positive integer/);
    }
    for (const bad of [-1, NaN, Infinity, -Infinity, '500', null]) {
      assert.throws(() => createScreenshotRenderer(browser, { paintSettleTimeoutMs: bad }), /non-negative finite number/);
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

    test('renders inline HTML with SVG image and visibly paints it', async () => {
      const render = createScreenshotRenderer(browser, { maxConcurrency: 2 });
      const dataSvg = 'data:image/svg+xml,' + encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" width="80" height="80"><rect width="80" height="80" fill="#0f0"/></svg>',
      );
      const withoutImg = Buffer.from(await render({
        html: '<!doctype html><body style="margin:0;background:#123"></body>',
        width: 320,
        height: 200,
        format: 'png',
      }), 'base64');
      const withImg = Buffer.from(await render({
        html: `<!doctype html><body style="margin:0;background:#123"><img src="${dataSvg}" width="80" height="80"></body>`,
        width: 320,
        height: 200,
        format: 'png',
      }), 'base64');
      assert.deepEqual(withImg.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
      assert.equal(withImg.readUInt32BE(16), 320);
      assert.equal(withImg.readUInt32BE(20), 200);
      assert.ok(!withImg.equals(withoutImg), 'rendered PNG must include the decoded SVG image');
    });

    test('does not hang when a page hijacks requestAnimationFrame or has below-the-fold lazy images', async () => {
      const render = createScreenshotRenderer(browser, { maxConcurrency: 1, paintSettleTimeoutMs: 300 });
      const t0 = Date.now();
      const b64 = await render({
        html: `<!doctype html><body style="margin:0;background:#222">
          <div style="height:4000px"></div>
          <img loading="lazy" src="https://example.invalid/never.png" width="100" height="100">
          <script>window.requestAnimationFrame = () => 0; window.setTimeout = () => 0;</script>
        </body>`,
        width: 320,
        height: 200,
        format: 'png',
      });
      const elapsed = Date.now() - t0;
      assert.ok(Buffer.from(b64, 'base64').length > 0);
      assert.ok(elapsed < 4000, `expected host-side paint deadline to bound render, took ${elapsed} ms`);
    });
  });
});
