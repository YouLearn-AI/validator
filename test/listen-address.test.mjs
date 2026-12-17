import assert from 'node:assert/strict';
import http from 'node:http';
import { describe, test } from 'node:test';
import { DEFAULT_PORT, listenAddress, listenArgs } from '../listen-address.mjs';

const boundAddress = async (args) => {
  const server = http.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(...args, resolve);
  });
  try {
    return server.address().address;
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
};

describe('listen address (I-3618)', () => {
  test('without LISTEN_HOST the server keeps every interface, on PORT or the default port', () => {
    assert.deepEqual(listenAddress({}), { port: DEFAULT_PORT, host: undefined });
    assert.deepEqual(listenAddress({ PORT: '4100' }), { port: '4100', host: undefined });
    assert.deepEqual(listenAddress({ LISTEN_HOST: '' }), { port: DEFAULT_PORT, host: undefined });
  });

  test('LISTEN_HOST picks the interface, and the shell HOST does not', () => {
    assert.deepEqual(listenAddress({ PORT: '4100', LISTEN_HOST: '127.0.0.1' }), { port: '4100', host: '127.0.0.1' });
    assert.equal(listenAddress({ HOST: 'a-laptop' }).host, undefined);
  });

  test('a server started with LISTEN_HOST=127.0.0.1 answers on loopback only', async () => {
    assert.equal(await boundAddress(listenArgs(listenAddress({ PORT: '0', LISTEN_HOST: '127.0.0.1' }))), '127.0.0.1');
  });

  test('a server started without LISTEN_HOST listens on every interface', async () => {
    assert.ok(['::', '0.0.0.0'].includes(await boundAddress(listenArgs(listenAddress({ PORT: '0' })))));
  });
});
