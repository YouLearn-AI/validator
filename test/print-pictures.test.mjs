// The pictures of an exported PDF at the size they print (print-pictures.mjs, ops I-3878): the real renderer in
// headless Chromium against a print page that shows the markup it is handed, with pictures served beside it.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import zlib from 'node:zlib';
import * as pdfjs from 'pdfjs-dist/legacy/build/pdf.mjs';
import { createExportRenderer } from '../export-renderer.mjs';
import { GuardedBrowser } from '../guarded-browser.mjs';
import { fitPictures } from '../print-pictures.mjs';

const PRINT_PAGE = `<!doctype html><html><body><script>
  window.__youlearnExportRender = async (doc) => {
    document.body.innerHTML = doc.outputs[0].chunks[0].content;
    await Promise.all([...document.images].map((image) => image.decode()));
    return { diagrams: 0, imagesFailed: 0 };
  };
</script></body></html>`;
const RED = [200, 30, 30];
const BLUE = [30, 30, 200];

function pngChunk(type, data) {
  const body = Buffer.concat([Buffer.from(type), data]);
  const chunk = Buffer.alloc(body.length + 8);
  chunk.writeUInt32BE(data.length, 0);
  body.copy(chunk, 4);
  chunk.writeUInt32BE(zlib.crc32(body), body.length + 4);
  return chunk;
}

/** A PNG whose top half is `top` and bottom half `bottom`, both RGB or both RGBA. */
function twoColorPng(width, height, top, bottom) {
  const row = (color) => Buffer.concat([Buffer.from([0]), Buffer.alloc(width * color.length, Buffer.from(color))]);
  const rows = [row(top), row(bottom)];
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header.set([8, top.length === 4 ? 6 : 2, 0, 0, 0], 8);
  const pixels = Buffer.concat(Array.from({ length: height }, (_, y) => rows[y < height / 2 ? 0 : 1]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header), pngChunk('IDAT', zlib.deflateSync(pixels)), pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

const PICTURES = {
  '/large.png': { type: 'image/png', body: twoColorPng(2400, 1600, RED, BLUE) },
  '/small.png': { type: 'image/png', body: twoColorPng(500, 200, RED, BLUE) },
  '/tall.png': { type: 'image/png', body: twoColorPng(1720, 6000, RED, BLUE) },
  '/clear.png': { type: 'image/png', body: twoColorPng(2400, 1600, [0, 0, 0, 0], [...BLUE, 255]) },
  '/lines.svg': {
    type: 'image/svg+xml',
    body: '<svg xmlns="http://www.w3.org/2000/svg" width="3000" height="1500"><path d="M0 0L3000 1500" stroke="#000" stroke-width="20"/></svg>',
  },
};

/** The pictures a PDF holds: { width, height, top, bottom }, the last two the colors near their first and last rows. */
async function pdfPictures(file) {
  const task = pdfjs.getDocument({ data: new Uint8Array(file), isEvalSupported: false });
  const pdf = await task.promise;
  const pictures = new Map();
  for (let n = 1; n <= pdf.numPages; n += 1) {
    const page = await pdf.getPage(n);
    const { fnArray, argsArray } = await page.getOperatorList();
    for (const [i, fn] of fnArray.entries()) {
      if (fn !== pdfjs.OPS.paintImageXObject) continue;
      const [name] = argsArray[i];
      const store = name.startsWith('g_') ? page.commonObjs : page.objs;
      const { width, height, data } = await new Promise((resolve) => { store.get(name, resolve); });
      const channels = data.length / (width * height);
      const at = (y) => [...data.subarray((y * width + Math.floor(width / 2)) * channels).subarray(0, 3)];
      pictures.set(`${width}x${height}`, { width, height, top: at(4), bottom: at(height - 5) });
    }
  }
  await task.destroy();
  return pictures;
}

const near = (color, expected) => color.every((value, i) => Math.abs(value - expected[i]) < 20);

describe('the pictures of an exported PDF', { timeout: 120_000 }, () => {
  let browser;
  let server;
  let printUrl;
  const requested = [];
  const lines = [];
  const push = (...a) => lines.push(a.join(' '));
  const log = { info: push, warn: push, error: push, log: push };

  before(async () => {
    server = http.createServer((req, res) => {
      requested.push(req.url);
      if (req.url === '/moved.svg') return res.writeHead(302, { location: '/lines.svg' }).end();
      const picture = PICTURES[req.url];
      res.setHeader('content-type', picture?.type ?? 'text/html; charset=utf-8');
      // As many of the web's picture hosts answer: the browser may not keep it.
      if (picture) res.setHeader('cache-control', 'no-store');
      return res.end(picture?.body ?? PRINT_PAGE);
    });
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    const { port } = server.address();
    printUrl = `http://127.0.0.1:${port}/export-print`;
    browser = new GuardedBrowser({
      killable: true, log, guard: { log, logHosts: false, httpsOnly: true, trusted: [{ host: '127.0.0.1', port }] },
    });
  });
  after(async () => {
    await browser.close();
    server.closeAllConnections();
    server.close();
  });

  const print = (html) => createExportRenderer(browser, { printUrl, log })({
    title: 'Pictures', language: 'en', outputs: [{ kind: 'summary', title: null, chunks: [{ type: 'response', content: html }] }],
  });

  /** A page that shows `html`, its pictures loaded. */
  const showing = async (context, html) => {
    const page = await context.newPage();
    await page.goto(printUrl);
    await page.evaluate((content) => window.__youlearnExportRender({ outputs: [{ chunks: [{ content }] }] }), html);
    return page;
  };

  test('a large picture goes in at twice its printed size, whole, and is fetched once', async () => {
    requested.length = 0;
    const { file } = await print('<img src="/large.png" width="300"><img src="/small.png" width="300">');
    const pictures = await pdfPictures(file);
    assert.deepEqual([...pictures.keys()].sort(), ['500x200', '600x400']);
    const large = pictures.get('600x400');
    assert.ok(near(large.top, RED) && near(large.bottom, BLUE), JSON.stringify(large));
    assert.equal(requested.filter((url) => url === '/large.png').length, 1);
    assert.match(lines.findLast((line) => line.startsWith('[EXPORT] ok')), / pictures_fitted=1 pictures_kept=0$/);
  });

  test('a picture taller than the window is captured to its foot', async () => {
    const { file } = await print('<img src="/tall.png" width="430">');
    const tall = (await pdfPictures(file)).get('860x3000');
    assert.ok(tall, 'the picture at twice 430 x 1500');
    assert.ok(near(tall.top, RED) && near(tall.bottom, BLUE), JSON.stringify(tall));
  });

  test('a transparent picture keeps the background it stands on', async () => {
    const { file } = await print('<div style="background:rgb(255,220,100)">'
      + '<img src="/clear.png" width="300" style="background:rgba(0,0,0,.2)"></div>');
    const clear = (await pdfPictures(file)).get('600x400');
    assert.ok(near(clear.top, [204, 176, 80]) && near(clear.bottom, BLUE), JSON.stringify(clear));
  });

  test('an SVG stays lines, one behind a redirect too', async () => {
    const { file } = await print('<img src="/lines.svg" width="300"><img src="/moved.svg#part" width="300">');
    assert.equal((await pdfPictures(file)).size, 0);
    assert.match(lines.findLast((line) => line.startsWith('[EXPORT] ok')), / pictures_fitted=0 pictures_kept=0$/);
  });

  test('a picture with a side too long to capture is counted as kept', async () => {
    const context = await browser.newContext({ viewport: { width: 688, height: 1000 } });
    try {
      const page = await showing(context, '<img src="/large.png" width="300"><img src="/tall.png" width="300">');
      const fitted = await fitPictures(page, { vectors: new Set(), options: { maxSide: 1000 } });
      assert.deepEqual(fitted, { fitted: 1, kept: 1 });
    } finally {
      await context.close();
    }
  });

  test('a picture that can\'t be captured prints as it was, its layer gone, and the next one is still fitted', async () => {
    const context = await browser.newContext({ viewport: { width: 688, height: 1000 } });
    try {
      const page = await showing(context, '<img src="/large.png" width="300"><img src="/tall.png" width="300">');
      const devtools = await context.newCDPSession(page);
      const send = devtools.send.bind(devtools);
      let captures = 0;
      devtools.send = (...args) => {
        captures += 1;
        return captures === 1 ? Promise.reject(new Error('no capture')) : send(...args);
      };
      context.newCDPSession = async () => devtools;
      assert.deepEqual(await fitPictures(page, { vectors: new Set() }), { fitted: 1, kept: 1 });
      const after = await page.evaluate(() => ({
        layers: document.querySelectorAll('canvas').length,
        sources: [...document.images].map((image) => image.src.slice(0, 10)),
      }));
      assert.equal(after.layers, 0);
      assert.deepEqual(after.sources, [`${printUrl.slice(0, 10)}`, 'data:image']);
    } finally {
      await context.close();
    }
  });
});
