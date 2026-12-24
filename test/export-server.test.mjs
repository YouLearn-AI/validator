// The export server's start (ops I-3811): the port opens only once the print page's host can be connected to, or once
// the wait for it has run out. First the real entry point beside a print page on this machine, then the wait alone on
// a fake network, as in render-guard.test.mjs: "print.test" stands for the print page's public host, its lookup answers
// a public address, and connections to it go to a local server or nowhere.

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { after, before, describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { listenWhenReady } from '../check-app.mjs';
import { createExportApp } from '../export-app.mjs';
import * as egressGuard from '../egress-guard.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE_PUBLIC = '93.184.216.34';

function listen(server, port = 0) {
  return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
}

// A server that takes connections and counts them, on a port nothing listens on until `open`.
async function lateServer() {
  const probe = net.createServer();
  const port = await listen(probe);
  await new Promise((resolve) => probe.close(resolve));
  const seen = { port, connections: 0 };
  const server = net.createServer((socket) => {
    seen.connections += 1;
    socket.on('error', () => {});
    socket.resume();
  });
  seen.open = () => listen(server, port);
  seen.close = () => server.close();
  return seen;
}

describe('the export server\'s entry point', () => {
  test('listens only after it has connected to a print page that comes up late', { timeout: 30_000 }, async () => {
    const page = await lateServer();
    const server = spawn(process.execPath, ['export-server.mjs'], {
      cwd: ROOT,
      env: {
        PATH: process.env.PATH,
        PORT: '0',
        LISTEN_HOST: '127.0.0.1',
        EXPORT_PRINT_URL: `http://127.0.0.1:${page.port}/export-print`,
        // No browser here: its launch fails at once, and the server listens without it.
        CHROMIUM_EXECUTABLE_PATH: path.join(ROOT, 'no-such-browser'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = new Promise((resolve) => server.once('exit', resolve));
    const lines = [];
    const connectionsWhenListening = new Promise((resolve) => {
      for (const input of [server.stdout, server.stderr]) {
        createInterface({ input }).on('line', (line) => {
          lines.push(line);
          if (line.startsWith('[EXPORT] browser start failed')) page.open();
          if (line.startsWith('Export renderer listening')) resolve(page.connections);
        });
      }
    });
    try {
      const connections = await Promise.race([
        connectionsWhenListening,
        exited.then((code) => assert.fail(`exited ${code}: ${lines.join('\n')}`)),
      ]);
      assert.equal(connections, 1, `listened before it had reached the print page: ${lines.join('\n')}`);
      const waited = lines.filter((l) => l.startsWith('[EXPORT] network '));
      assert.equal(waited.length, 1, lines.join('\n'));
      const [, tries] = /^\[EXPORT\] network ready ms=\d+ tries=(\d+)$/.exec(waited[0]) ?? assert.fail(waited[0]);
      assert.ok(Number(tries) > 1, waited[0]);
    } finally {
      server.kill('SIGTERM');
      await exited;
      page.close();
    }
  });
});

describe('the wait for the print page\'s network', { timeout: 10_000 }, () => {
  const ORIGIN = { host: 'print.test', port: 443 };
  let page;
  let pagePort;
  const servers = [];

  before(async () => {
    page = net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); });
    pagePort = await listen(page);
  });
  after(() => {
    for (const server of [page, ...servers]) server.close();
  });

  // The server's start with a browser that is up at once, on a network where the first `lost` connections are never
  // answered: the lines it logged about the wait, the connections it tried and the server it ended with (null when it
  // never listened). `closeAfter`: the shutdown comes during that connection.
  async function start({
    lost = 0, address = FAKE_PUBLIC, lookup = async () => [{ address, family: 4 }], closeAfter = Infinity,
    limitMs = 60_000,
  } = {}) {
    const lines = [];
    const push = (line) => lines.push(line);
    const log = { log: push, info: push, warn: push, error: push };
    const sockets = [];
    const closing = () => sockets.length >= closeAfter;
    const connect = () => {
      // A connection attempt nobody answers: neither connected nor refused.
      const socket = sockets.length < lost ? new net.Socket() : net.connect({ host: '127.0.0.1', port: pagePort });
      if (sockets.length >= lost) Object.defineProperty(socket, 'remoteAddress', { get: () => FAKE_PUBLIC });
      sockets.push(socket);
      return socket;
    };
    const app = createExportApp({ key: 'test-export-key', log, render: async () => assert.fail('rendered') });
    const server = await listenWhenReady(app, { stuck: false, browser: async () => ({}) }, {
      port: 0,
      host: '127.0.0.1',
      log,
      closing,
      tag: 'EXPORT',
      name: 'Export renderer',
      network: () => egressGuard.waitForConnection(ORIGIN, {
        lookup,
        connect,
        log,
        closing,
        tag: 'EXPORT',
        tryTimeoutMs: 20,
        pauseMs: 1,
        limitMs,
      }),
    });
    if (server) servers.push(server);
    return { server, sockets, waited: lines.filter((l) => !/ browser ready |listening on port/.test(l)) };
  }

  const health = async (server) => (await fetch(`http://127.0.0.1:${server.address().port}/health`)).status;

  test('a network that answers at once is tried once', async () => {
    const { server, sockets, waited } = await start();
    assert.equal(await health(server), 200);
    assert.equal(sockets.length, 1);
    assert.match(waited.join('\n'), /^\[EXPORT\] network ready ms=\d+ tries=1$/);
  });

  test('connections nobody answers are given up and tried again until one opens, and none is left open', async () => {
    const { server, sockets, waited } = await start({ lost: 3 });
    assert.equal(await health(server), 200);
    assert.equal(sockets.length, 4);
    assert.ok(sockets.every((socket) => socket.destroyed));
    assert.match(waited.join('\n'), /^\[EXPORT\] network ready ms=\d+ tries=4$/);
  });

  test('a network that never comes: the server listens when the limit is reached, and one line says it gave up', async () => {
    const { server, sockets, waited } = await start({ lost: Infinity, limitMs: 100 });
    assert.equal(await health(server), 200);
    assert.ok(sockets.length > 1);
    assert.match(
      waited.join('\n'),
      new RegExp(`^\\[EXPORT\\] network not ready, gave up waiting ms=\\d+ tries=${sockets.length} leg=connect code=timeout$`),
    );
  });

  test('a lookup that never answers is given up when the limit is reached', async () => {
    const { server, sockets, waited } = await start({ lookup: () => new Promise(() => {}), limitMs: 100 });
    assert.equal(await health(server), 200);
    assert.equal(sockets.length, 0);
    assert.match(
      waited.join('\n'),
      /^\[EXPORT\] network not ready, gave up waiting ms=\d+ tries=1 leg=dns code=timeout$/,
    );
  });

  test('a host that resolves to a private address is never connected to', async () => {
    const { server, sockets, waited } = await start({ address: '10.0.0.7', limitMs: 20 });
    assert.equal(await health(server), 200);
    assert.equal(sockets.length, 0);
    assert.match(
      waited.join('\n'),
      /^\[EXPORT\] network not ready, gave up waiting ms=\d+ tries=\d+ leg=dns code=private$/,
    );
  });

  test('a shutdown during the wait ends it, and the port never opens', async () => {
    const { server, sockets } = await start({ lost: Infinity, closeAfter: 3 });
    assert.equal(server, null);
    assert.equal(sockets.length, 3);
  });
});
