// Post-quantum TLS 1.3 policy tests: OpenSSL 3.5 X25519MLKEM768 defaults,
// internal Node HTTPS client enforcement, egress-guard strictTls CONNECT
// tunnel enforcement (preserving external host compatibility), export-server
// guard configuration, and Dockerfile / Dockerfile.video TLS build checks.

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { startEgressProxy } from '../egress-guard.mjs';
import { exportGuardOptions, printOrigin } from '../export-renderer.mjs';
import { makeSelfSignedP384Cert } from './fixtures/self-signed-cert.mjs';
import {
  captureClientHello,
  configureNodeInternalTls,
  createInternalHttpsAgent,
  inspectServerHandshake,
  internalTlsOptions,
  NAMED_GROUP_X25519MLKEM768,
  PQ_KEX_GROUP,
  PQ_PREFERRED_GROUPS,
  serverHelloRefusal,
  TLS_MIN_VERSION,
  TLS_VERSION_1_3,
  verifyRuntimePqTls,
} from '../tls-policy.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const FAKE_PUBLIC = '93.184.216.34';

// RFC 8446 section 4.1.3 HelloRetryRequest sentinel random.
const HRR_RANDOM = Buffer.from(
  'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c',
  'hex',
);

function collectingLog() {
  const lines = [];
  const push = (...args) => lines.push(args.join(' '));
  return { lines, log: { info: push, warn: push, error: push, log: push } };
}

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve(server.address().port));
  });
}

function buildTlsRecord(contentType, payload, legacyVersion = 0x0303) {
  const header = Buffer.alloc(5);
  header[0] = contentType;
  header.writeUInt16BE(legacyVersion, 1);
  header.writeUInt16BE(payload.length, 3);
  return Buffer.concat([header, payload]);
}

function buildServerHelloHandshake({
  legacyVersion = 0x0303,
  random = Buffer.alloc(32, 0x42),
  supportedVersion = TLS_VERSION_1_3,
  keyShareGroup = NAMED_GROUP_X25519MLKEM768,
  hrr = false,
} = {}) {
  const exts = [];
  if (supportedVersion !== null) {
    const ext = Buffer.alloc(6);
    ext.writeUInt16BE(0x002b, 0);
    ext.writeUInt16BE(2, 2);
    ext.writeUInt16BE(supportedVersion, 4);
    exts.push(ext);
  }
  if (keyShareGroup !== null) {
    if (hrr) {
      const ext = Buffer.alloc(6);
      ext.writeUInt16BE(0x0033, 0);
      ext.writeUInt16BE(2, 2);
      ext.writeUInt16BE(keyShareGroup, 4);
      exts.push(ext);
    } else {
      const fakeShare = Buffer.alloc(32, 0x11);
      const ext = Buffer.alloc(4 + 4 + fakeShare.length);
      ext.writeUInt16BE(0x0033, 0);
      ext.writeUInt16BE(4 + fakeShare.length, 2);
      ext.writeUInt16BE(keyShareGroup, 4);
      ext.writeUInt16BE(fakeShare.length, 6);
      fakeShare.copy(ext, 8);
      exts.push(ext);
    }
  }
  const extBytes = Buffer.concat(exts);
  const bodyParts = [
    Buffer.from([(legacyVersion >> 8) & 0xff, legacyVersion & 0xff]),
    hrr ? HRR_RANDOM : random,
    Buffer.from([0x00]), // session_id length 0
    Buffer.from([0x13, 0x01, 0x00]), // TLS_AES_128_GCM_SHA256 + null compression
  ];
  if (extBytes.length > 0) {
    const lenBuf = Buffer.alloc(2);
    lenBuf.writeUInt16BE(extBytes.length, 0);
    bodyParts.push(lenBuf, extBytes);
  }
  const body = Buffer.concat(bodyParts);
  const hsHeader = Buffer.from([
    0x02,
    (body.length >> 16) & 0xff,
    (body.length >> 8) & 0xff,
    body.length & 0xff,
  ]);
  return Buffer.concat([hsHeader, body]);
}

function httpsGetViaConnectProxy(proxyPort, { host, port, path: reqPath = '/', ca, tlsOptions = {} }) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: proxyPort,
      method: 'CONNECT',
      path: `${host}:${port}`,
    });
    req.once('error', reject);
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`CONNECT failed with ${res.statusCode}`));
        return;
      }
      const tlsSocket = tls.connect({
        socket,
        servername: host,
        ca,
        ...tlsOptions,
      });
      tlsSocket.once('error', reject);
      tlsSocket.once('secureConnect', () => {
        const protocol = tlsSocket.getProtocol();
        let data = '';
        tlsSocket.on('data', (chunk) => { data += chunk.toString('utf8'); });
        tlsSocket.once('end', () => resolve({ protocol, data }));
        tlsSocket.write(`GET ${reqPath} HTTP/1.1\r\nHost: ${host}\r\nConnection: close\r\n\r\n`);
      });
    });
    req.end();
  });
}

describe('runtime OpenSSL 3.5 PQ TLS verification', () => {
  test('default ClientHello places X25519MLKEM768 first in supported_groups and key_share', async () => {
    const report = await verifyRuntimePqTls();
    assert.equal(report.defaultClientHello.groups[0], NAMED_GROUP_X25519MLKEM768);
    assert.equal(report.defaultClientHello.keyShares[0], NAMED_GROUP_X25519MLKEM768);
    assert.deepEqual(report.strictClientHello.versions, [TLS_VERSION_1_3]);
    assert.deepEqual(report.strictClientHello.groups, [NAMED_GROUP_X25519MLKEM768]);
    assert.deepEqual(report.strictClientHello.keyShares, [NAMED_GROUP_X25519MLKEM768]);

    // Caller connection-routing fields cannot redirect captureClientHello off loopback.
    const routed = await captureClientHello({ host: '198.51.100.1', port: 1, minVersion: TLS_MIN_VERSION });
    assert.deepEqual(routed.versions, [TLS_VERSION_1_3]);
  });

  test('compatible internalTlsOptions enforces TLS 1.3 and prefers X25519MLKEM768 first', async () => {
    const opts = internalTlsOptions({ strictPq: false });
    assert.equal(opts.minVersion, TLS_MIN_VERSION);
    assert.equal(opts.ecdhCurve, PQ_PREFERRED_GROUPS);
    const ch = await captureClientHello(opts);
    assert.deepEqual(ch.versions, [TLS_VERSION_1_3]);
    assert.equal(ch.groups[0], NAMED_GROUP_X25519MLKEM768);
    assert.ok(ch.groups.includes(0x001d)); // X25519 fallback present
    assert.ok(ch.keyShares.includes(NAMED_GROUP_X25519MLKEM768));
  });

  test('NODE_OPTIONS=--tls-min-v1.3 enforces TLS 1.3 by default without dropping X25519MLKEM768', () => {
    const res = spawnSync(
      process.execPath,
      ['--input-type=module', '-e', "import { verifyRuntimePqTls } from './tls-policy.mjs'; await verifyRuntimePqTls({ requireMinTls13Default: true });"],
      { cwd: ROOT, env: { ...process.env, NODE_OPTIONS: '--tls-min-v1.3' }, encoding: 'utf8' },
    );
    assert.equal(res.status, 0, res.stderr);
  });

  test('configureNodeInternalTls locks Node defaults to TLS 1.3 and X25519MLKEM768', async () => {
    const savedMin = tls.DEFAULT_MIN_VERSION;
    const savedCurve = tls.DEFAULT_ECDH_CURVE;
    try {
      const configured = configureNodeInternalTls({ strictPq: true });
      assert.equal(configured.minVersion, TLS_MIN_VERSION);
      assert.equal(configured.ecdhCurve, PQ_KEX_GROUP);
      assert.equal(tls.DEFAULT_MIN_VERSION, TLS_MIN_VERSION);
      assert.equal(tls.DEFAULT_ECDH_CURVE, PQ_KEX_GROUP);
      const ch = await captureClientHello();
      assert.deepEqual(ch.versions, [TLS_VERSION_1_3]);
      assert.deepEqual(ch.groups, [NAMED_GROUP_X25519MLKEM768]);
      assert.deepEqual(ch.keyShares, [NAMED_GROUP_X25519MLKEM768]);
    } finally {
      tls.DEFAULT_MIN_VERSION = savedMin;
      tls.DEFAULT_ECDH_CURVE = savedCurve;
    }
  });
});

describe('inspectServerHandshake and serverHelloRefusal', () => {
  test('accepts TLS 1.3 + X25519MLKEM768 and rejects TLS 1.2 or classical-only KEX', () => {
    const pqRecord = buildTlsRecord(0x16, buildServerHelloHandshake({
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: NAMED_GROUP_X25519MLKEM768,
    }));
    const pq = inspectServerHandshake(pqRecord);
    assert.equal(pq.status, 'server_hello');
    assert.equal(pq.negotiatedVersion, TLS_VERSION_1_3);
    assert.equal(pq.selectedGroup, NAMED_GROUP_X25519MLKEM768);
    assert.equal(pq.isHelloRetryRequest, false);
    assert.equal(serverHelloRefusal(pq, { requirePq: true }), null);

    const classicalRecord = buildTlsRecord(0x16, buildServerHelloHandshake({
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: 0x001d, // X25519
    }));
    const classical = inspectServerHandshake(classicalRecord);
    assert.equal(classical.status, 'server_hello');
    assert.equal(serverHelloRefusal(classical, { requirePq: true }), 'tls_kex');
    assert.equal(serverHelloRefusal(classical, { requirePq: false }), null);

    const tls12Record = buildTlsRecord(0x16, buildServerHelloHandshake({
      legacyVersion: 0x0303,
      supportedVersion: null,
      keyShareGroup: null,
    }));
    const tls12 = inspectServerHandshake(tls12Record);
    assert.equal(tls12.status, 'server_hello');
    assert.equal(serverHelloRefusal(tls12, { requirePq: true }), 'tls_version');
    assert.equal(serverHelloRefusal(tls12, { requirePq: false }), 'tls_version');
  });

  test('handles handshake fragmented across multiple TLS 0x16 records', () => {
    const hs = buildServerHelloHandshake({
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: NAMED_GROUP_X25519MLKEM768,
    });
    const split = Math.floor(hs.length / 2);
    const rec1 = buildTlsRecord(0x16, hs.subarray(0, split));
    const rec2 = buildTlsRecord(0x16, hs.subarray(split));
    assert.equal(inspectServerHandshake(rec1).status, 'incomplete');
    const full = inspectServerHandshake(Buffer.concat([rec1, rec2]));
    assert.equal(full.status, 'server_hello');
    assert.equal(full.selectedGroup, NAMED_GROUP_X25519MLKEM768);
    assert.equal(full.bytesConsumed, rec1.length + rec2.length);
  });

  test('recognizes HelloRetryRequest, alerts, post-HRR ChangeCipherSpec, and rejects plain HTTP', () => {
    const pqHrr = buildTlsRecord(0x16, buildServerHelloHandshake({
      hrr: true,
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: NAMED_GROUP_X25519MLKEM768,
    }));
    const parsedHrr = inspectServerHandshake(pqHrr);
    assert.equal(parsedHrr.status, 'server_hello');
    assert.equal(parsedHrr.isHelloRetryRequest, true);
    assert.equal(serverHelloRefusal(parsedHrr, { requirePq: true }), null);

    const classicalHrr = buildTlsRecord(0x16, buildServerHelloHandshake({
      hrr: true,
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: 0x001d,
    }));
    assert.equal(serverHelloRefusal(inspectServerHandshake(classicalHrr), { requirePq: true }), 'tls_kex');

    const ccs = buildTlsRecord(0x14, Buffer.from([0x01]));
    assert.equal(inspectServerHandshake(ccs, { allowChangeCipherSpec: false }).status, 'invalid');
    assert.equal(inspectServerHandshake(ccs, { allowChangeCipherSpec: true }).status, 'ccs');

    const alert = buildTlsRecord(0x15, Buffer.from([0x02, 0x28]));
    assert.equal(inspectServerHandshake(alert).status, 'alert');

    assert.deepEqual(
      inspectServerHandshake(Buffer.from('HTTP/1.1 200 OK\r\n\r\n')),
      { status: 'invalid', reason: 'tls_handshake' },
    );
  });
});

describe('internal HTTPS client and egress-guard strictTls enforcement', () => {
  let creds;
  let pqServer;
  let pqPort;
  let classicalServer;
  let classicalPort;
  let tls12Server;
  let tls12Port;
  let plainServer;
  let plainPort;

  before(async () => {
    creds = makeSelfSignedP384Cert();
    const handler = (_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': '2' }).end('ok');
    };
    pqServer = https.createServer({
      key: creds.key,
      cert: creds.cert,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ecdhCurve: 'X25519MLKEM768',
    }, handler);
    pqPort = await listen(pqServer);

    classicalServer = https.createServer({
      key: creds.key,
      cert: creds.cert,
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      ecdhCurve: 'X25519',
    }, handler);
    classicalPort = await listen(classicalServer);

    tls12Server = https.createServer({
      key: creds.key,
      cert: creds.cert,
      minVersion: 'TLSv1.2',
      maxVersion: 'TLSv1.2',
    }, handler);
    tls12Port = await listen(tls12Server);

    plainServer = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.end('HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok'));
    });
    plainPort = await listen(plainServer);
  });

  after(() => {
    pqServer.close();
    classicalServer.close();
    tls12Server.close();
    plainServer.close();
  });

  function directGet(port, agent) {
    return new Promise((resolve, reject) => {
      const req = https.get({
        host: '127.0.0.1',
        port,
        servername: 'internal.test',
        ca: creds.cert,
        agent,
      }, (res) => {
        let body = '';
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body, protocol: res.socket.getProtocol() }));
      });
      req.once('error', reject);
    });
  }

  test('createInternalHttpsAgent enforces TLS 1.3 + X25519MLKEM768 and ignores caller downgrade options', async () => {
    const strictAgent = createInternalHttpsAgent({ strictPq: true, keepAlive: false });
    const downgradedCallerAgent = createInternalHttpsAgent({
      strictPq: true,
      keepAlive: false,
      minVersion: 'TLSv1.2',
      ecdhCurve: 'X25519',
      secureContext: tls.createSecureContext({ minVersion: 'TLSv1.2', ecdhCurve: 'X25519' }),
    });
    const compatAgent = createInternalHttpsAgent({ strictPq: false, keepAlive: false });
    try {
      const ok = await directGet(pqPort, strictAgent);
      assert.equal(ok.status, 200);
      assert.equal(ok.body, 'ok');
      assert.equal(ok.protocol, 'TLSv1.3');

      await assert.rejects(directGet(classicalPort, strictAgent));
      await assert.rejects(directGet(tls12Port, strictAgent));

      const okIgnoringDowngrade = await directGet(pqPort, downgradedCallerAgent);
      assert.equal(okIgnoringDowngrade.status, 200);
      await assert.rejects(directGet(classicalPort, downgradedCallerAgent));
      await assert.rejects(directGet(tls12Port, downgradedCallerAgent));

      const compatPq = await directGet(pqPort, compatAgent);
      assert.equal(compatPq.status, 200);
      const compatClassical = await directGet(classicalPort, compatAgent);
      assert.equal(compatClassical.status, 200);
      await assert.rejects(directGet(tls12Port, compatAgent));
    } finally {
      strictAgent.destroy();
      downgradedCallerAgent.destroy();
      compatAgent.destroy();
    }
  });

  test('strictTls egress proxy allows TLS 1.3 + X25519MLKEM768, blocks downgrades, and keeps external hosts compatible', async () => {
    const { lines, log } = collectingLog();
    let internalTargetPort = pqPort;
    let externalTargetPort = tls12Port;

    const lookup = async (host) => {
      const normalized = host.toLowerCase().replace(/\.+$/, '');
      if (normalized === 'internal.test' || normalized === 'external.test') {
        return [{ address: FAKE_PUBLIC, family: 4 }];
      }
      throw Object.assign(new Error('not found'), { code: 'ENOTFOUND' });
    };
    const connect = (options) => {
      const normalized = options.host.toLowerCase().replace(/\.+$/, '');
      const targetPort = normalized === 'internal.test' ? internalTargetPort : externalTargetPort;
      const socket = net.connect({ host: '127.0.0.1', port: targetPort });
      Object.defineProperty(socket, 'remoteAddress', { get: () => FAKE_PUBLIC });
      return socket;
    };

    const proxy = await startEgressProxy({
      lookup,
      connect,
      log,
      logHosts: false,
      httpsOnly: true,
      strictTls: [{ host: 'internal.test', port: 443 }],
      requirePq: true,
    });

    try {
      // 1. Internal host with TLS 1.3 + X25519MLKEM768 succeeds even if client also allows TLS 1.2 + X25519.
      internalTargetPort = pqPort;
      const ok = await httpsGetViaConnectProxy(proxy.port, {
        host: 'internal.test',
        port: 443,
        ca: creds.cert,
        tlsOptions: { minVersion: 'TLSv1.2', ecdhCurve: 'X25519MLKEM768:X25519' },
      });
      assert.equal(ok.protocol, 'TLSv1.3');
      assert.match(ok.data, /\r\n\r\nok$/);

      // 2. Internal host downgraded to classical TLS 1.3 (X25519) is refused by the guard even when client allows X25519.
      const beforeKex = proxy.refusals();
      internalTargetPort = classicalPort;
      await assert.rejects(httpsGetViaConnectProxy(proxy.port, {
        host: 'internal.test',
        port: 443,
        ca: creds.cert,
        tlsOptions: { minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768:X25519' },
      }));
      assert.equal(proxy.refusals(), beforeKex + 1);
      assert.ok(lines.some((l) => l === '[EGRESS_REFUSED] reason=tls_kex host=-'), lines.join('\n'));

      // 2b. Trailing-dot FQDN spelling of the internal host cannot bypass strictTls.
      const beforeDotKex = proxy.refusals();
      await assert.rejects(httpsGetViaConnectProxy(proxy.port, {
        host: 'internal.test.',
        port: 443,
        ca: creds.cert,
        tlsOptions: {
          servername: 'internal.test',
          minVersion: 'TLSv1.3',
          ecdhCurve: 'X25519MLKEM768:X25519',
        },
      }));
      assert.equal(proxy.refusals(), beforeDotKex + 1);

      // 3. Internal host downgraded to TLS 1.2 is refused by the guard even when client allows TLS 1.2.
      const beforeVer = proxy.refusals();
      internalTargetPort = tls12Port;
      await assert.rejects(httpsGetViaConnectProxy(proxy.port, {
        host: 'internal.test',
        port: 443,
        ca: creds.cert,
        tlsOptions: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' },
      }));
      assert.equal(proxy.refusals(), beforeVer + 1);
      assert.ok(lines.some((l) => l === '[EGRESS_REFUSED] reason=tls_version host=-'), lines.join('\n'));

      // 4. Non-TLS response on strictTls port 443 is refused as tls_handshake.
      const beforeHs = proxy.refusals();
      internalTargetPort = plainPort;
      await assert.rejects(httpsGetViaConnectProxy(proxy.port, {
        host: 'internal.test',
        port: 443,
        ca: creds.cert,
        tlsOptions: { minVersion: 'TLSv1.3' },
      }));
      assert.equal(proxy.refusals(), beforeHs + 1);
      assert.ok(lines.some((l) => l === '[EGRESS_REFUSED] reason=tls_handshake host=-'), lines.join('\n'));

      // 5. Arbitrary external host (not in strictTls) keeps TLS 1.2 and classical TLS 1.3 compatibility.
      externalTargetPort = tls12Port;
      const extTls12 = await httpsGetViaConnectProxy(proxy.port, {
        host: 'external.test',
        port: 443,
        ca: creds.cert,
        tlsOptions: { minVersion: 'TLSv1.2', maxVersion: 'TLSv1.3' },
      });
      assert.equal(extTls12.protocol, 'TLSv1.2');
      assert.match(extTls12.data, /\r\n\r\nok$/);

      externalTargetPort = classicalPort;
      const extClassical = await httpsGetViaConnectProxy(proxy.port, {
        host: 'external.test',
        port: 443,
        ca: creds.cert,
        tlsOptions: { minVersion: 'TLSv1.3', ecdhCurve: 'X25519MLKEM768:X25519' },
      });
      assert.equal(extClassical.protocol, 'TLSv1.3');
      assert.match(extClassical.data, /\r\n\r\nok$/);
    } finally {
      await proxy.close();
    }
  });

  test('strictTls handles fragmented ServerHello and HelloRetryRequest + ChangeCipherSpec', async () => {
    const { lines, log } = collectingLog();
    const hrrRecord = buildTlsRecord(0x16, buildServerHelloHandshake({
      hrr: true,
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: NAMED_GROUP_X25519MLKEM768,
    }));
    const ccsRecord = buildTlsRecord(0x14, Buffer.from([0x01]));
    const realHello = buildTlsRecord(0x16, buildServerHelloHandshake({
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: NAMED_GROUP_X25519MLKEM768,
    }));
    const trailingPayload = Buffer.from('ENCRYPTED-RECORD-BYTES');

    const mockUpstream = net.createServer((socket) => {
      let turn = 0;
      socket.on('error', () => {});
      socket.on('data', () => {
        turn += 1;
        if (turn === 1) {
          // Send HRR + CCS fragmented in small chunks.
          const first = Buffer.concat([hrrRecord, ccsRecord]);
          socket.write(first.subarray(0, 7));
          setTimeout(() => socket.write(first.subarray(7)), 5);
        } else {
          // Send real ServerHello + trailing bytes fragmented in small chunks.
          const second = Buffer.concat([realHello, trailingPayload]);
          socket.write(second.subarray(0, 3));
          setTimeout(() => socket.write(second.subarray(3)), 5);
        }
      });
    });
    const mockPort = await listen(mockUpstream);

    const proxy = await startEgressProxy({
      lookup: async () => [{ address: FAKE_PUBLIC, family: 4 }],
      connect: () => {
        const socket = net.connect({ host: '127.0.0.1', port: mockPort });
        Object.defineProperty(socket, 'remoteAddress', { get: () => FAKE_PUBLIC });
        return socket;
      },
      log,
      strictTls: [{ host: 'internal.test', port: 443 }],
      requirePq: true,
    });

    try {
      const received = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: proxy.port,
          method: 'CONNECT',
          path: 'internal.test:443',
        });
        req.once('error', reject);
        req.once('connect', (res, socket) => {
          assert.equal(res.statusCode, 200);
          let got = Buffer.alloc(0);
          let sentSecond = false;
          socket.on('error', reject);
          socket.on('data', (chunk) => {
            got = Buffer.concat([got, chunk]);
            if (!sentSecond && got.length >= hrrRecord.length + ccsRecord.length) {
              sentSecond = true;
              socket.write(Buffer.from('client-hello-2'));
            }
            if (got.length >= hrrRecord.length + ccsRecord.length + realHello.length + trailingPayload.length) {
              socket.destroy();
              resolve(got);
            }
          });
          socket.write(Buffer.from('client-hello-1'));
        });
        req.end();
      });

      assert.ok(received.equals(Buffer.concat([hrrRecord, ccsRecord, realHello, trailingPayload])));
      assert.equal(proxy.refusals(), 0, lines.join('\n'));
    } finally {
      await proxy.close();
      mockUpstream.close();
    }
  });

  test('strictTls refuses classical HelloRetryRequest and plain HTTP even when httpsOnly is false', async () => {
    const { lines, log } = collectingLog();
    const classicalHrr = buildTlsRecord(0x16, buildServerHelloHandshake({
      hrr: true,
      supportedVersion: TLS_VERSION_1_3,
      keyShareGroup: 0x001d,
    }));
    const mockUpstream = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.once('data', () => socket.write(classicalHrr));
    });
    const mockPort = await listen(mockUpstream);

    const proxy = await startEgressProxy({
      lookup: async () => [{ address: FAKE_PUBLIC, family: 4 }],
      connect: () => {
        const socket = net.connect({ host: '127.0.0.1', port: mockPort });
        Object.defineProperty(socket, 'remoteAddress', { get: () => FAKE_PUBLIC });
        return socket;
      },
      log,
      httpsOnly: false,
      strictTls: [{ host: 'internal.test', port: 443 }],
      requirePq: true,
    });

    try {
      // Plain HTTP targeting the strictTls origin is refused with 403.
      const httpStatus = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: proxy.port,
          method: 'GET',
          path: 'http://internal.test:443/secret',
        }, (res) => {
          res.resume();
          resolve(res.statusCode);
        });
        req.once('error', reject);
        req.end();
      });
      assert.equal(httpStatus, 403);
      assert.ok(lines.some((l) => l.includes('reason=scheme') && l.includes('host=internal.test')), lines.join('\n'));

      // Classical HRR is refused before any bytes reach the client.
      const before = proxy.refusals();
      const gotBytes = await new Promise((resolve, reject) => {
        const req = http.request({
          host: '127.0.0.1',
          port: proxy.port,
          method: 'CONNECT',
          path: 'internal.test:443',
        });
        req.once('error', reject);
        req.once('connect', (res, socket) => {
          assert.equal(res.statusCode, 200);
          let bytes = 0;
          socket.on('data', (c) => { bytes += c.length; });
          socket.on('error', () => {});
          socket.once('close', () => resolve(bytes));
          socket.write(Buffer.from('client-hello'));
        });
        req.end();
      });
      assert.equal(gotBytes, 0);
      assert.equal(proxy.refusals(), before + 1);
      assert.ok(lines.some((l) => l.includes('reason=tls_kex') && l.includes('host=internal.test')), lines.join('\n'));
    } finally {
      await proxy.close();
      mockUpstream.close();
    }
  });

  // Each way the export service's print origin can be out of reach, with short leg limits (ops I-3811): the guard
  // answers or closes at once, names the leg in its answer, and logs one line naming the origin, never another host.
  test('a failed leg to a strict origin ends at once, is named in the answer and logged; another host\'s is not logged', { timeout: 10_000 }, async () => {
    const { lines, log } = collectingLog();
    const alert = buildTlsRecord(0x15, Buffer.from([0x02, 0x28]));
    const upstreams = {
      silent: net.createServer((socket) => { socket.on('error', () => {}); socket.resume(); }),
      partial: net.createServer((socket) => {
        socket.on('error', () => {});
        socket.once('data', () => socket.write(Buffer.from([0x16, 0x03, 0x03, 0x00, 0x7a, 0x02])));
      }),
      closed: net.createServer((socket) => { socket.on('error', () => {}); socket.once('data', () => socket.end()); }),
      alert: net.createServer((socket) => { socket.on('error', () => {}); socket.once('data', () => socket.end(alert)); }),
      refused: net.createServer(),
    };
    const ports = {};
    for (const [name, server] of Object.entries(upstreams)) ports[name] = await listen(server);
    await new Promise((resolve) => upstreams.refused.close(resolve));
    let mode;
    const proxy = await startEgressProxy({
      lookup: async () => {
        if (mode === 'dns_error') throw Object.assign(new Error('try again'), { code: 'EAI_AGAIN' });
        if (mode === 'dns_hang') return new Promise(() => {});
        return [{ address: FAKE_PUBLIC, family: 4 }];
      },
      connect: () => {
        // A connection attempt nobody answers: neither connected nor refused.
        if (mode === 'dropped') return new net.Socket();
        const socket = net.connect({ host: '127.0.0.1', port: ports[mode] });
        Object.defineProperty(socket, 'remoteAddress', { get: () => FAKE_PUBLIC });
        return socket;
      },
      log,
      logHosts: false,
      httpsOnly: true,
      strictTls: [{ host: 'internal.test', port: 443 }],
      lookupTimeoutMs: 50,
      connectTimeoutMs: 50,
      helloTimeoutMs: 50,
    });
    // CONNECT, then a ClientHello's first bytes on a tunnel: the answer, its failed leg, and the bytes that came back.
    const open = (target) => new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: target });
      req.once('error', reject);
      req.once('connect', (res, socket) => {
        const answer = { status: res.statusCode, leg: res.headers['x-egress-failed'], bytes: 0 };
        if (res.statusCode !== 200) {
          socket.destroy();
          return resolve(answer);
        }
        socket.on('data', (chunk) => { answer.bytes += chunk.length; });
        socket.on('error', () => {});
        socket.once('close', () => resolve(answer));
        return socket.write(Buffer.from([0x16, 0x03, 0x01]));
      });
      req.end();
    });
    const legLine = (prefix) => lines.find((l) => l.startsWith(`[EGRESS_LEG_FAILED] ${prefix}`));
    const origin = 'origin=internal.test:443';
    try {
      for (const [name, answer, line] of [
        ['dns_error', { status: 502, leg: 'dns', bytes: 0 }, `leg=dns code=EAI_AGAIN ${origin} address=- ms=`],
        ['dns_hang', { status: 502, leg: 'dns', bytes: 0 }, `leg=dns code=timeout ${origin} address=- ms=`],
        ['refused', { status: 502, leg: 'connect', bytes: 0 }, `leg=connect code=ECONNREFUSED ${origin} address=${FAKE_PUBLIC} ms=`],
        ['dropped', { status: 502, leg: 'connect', bytes: 0 }, `leg=connect code=timeout ${origin} address=${FAKE_PUBLIC} ms=`],
        ['silent', { status: 200, leg: undefined, bytes: 0 }, `leg=tls code=timeout ${origin} address=${FAKE_PUBLIC} ms=`],
        ['partial', { status: 200, leg: undefined, bytes: 0 }, `leg=tls code=timeout ${origin} address=${FAKE_PUBLIC} ms=`],
        ['closed', { status: 200, leg: undefined, bytes: 0 }, `leg=tls code=closed ${origin} address=${FAKE_PUBLIC} ms=`],
        // The alert itself still reaches the client, which reports it.
        ['alert', { status: 200, leg: undefined, bytes: alert.length }, `leg=tls code=alert_40 ${origin} address=${FAKE_PUBLIC} ms=`],
      ]) {
        mode = name;
        assert.deepEqual(await open('internal.test:443'), answer, name);
        assert.ok(legLine(line), `${name}: ${lines.join('\n')}`);
      }
      const logged = lines.length;
      for (const name of ['dns_error', 'refused']) {
        mode = name;
        assert.equal((await open('external.test:443')).status, 502, name);
      }
      assert.equal(lines.length, logged, 'a host the service does not own is logged');
      assert.equal(proxy.refusals(), 0, 'an unreachable origin is not a refusal');
    } finally {
      await proxy.close();
      for (const server of Object.values(upstreams)) server.close();
    }
  });
});

describe('exportGuardOptions and Dockerfile PQ TLS configuration', () => {
  test('exportGuardOptions enables strictTls for remote HTTPS:443 print origins and trusted for loopback', () => {
    assert.deepEqual(exportGuardOptions(printOrigin('https://app.youlearn.ai/export-print')), {
      logHosts: false,
      trusted: [],
      httpsOnly: true,
      strictTls: [{ host: 'app.youlearn.ai', port: 443 }],
      requirePq: true,
    });
    assert.deepEqual(exportGuardOptions(printOrigin('http://localhost:3000/export-print')), {
      logHosts: false,
      trusted: [{ host: 'localhost', port: 3000 }],
      httpsOnly: true,
      strictTls: [],
      requirePq: true,
    });
    assert.deepEqual(exportGuardOptions(printOrigin('http://app.youlearn.ai/export-print')), {
      logHosts: false,
      trusted: [],
      httpsOnly: true,
      strictTls: [],
      requirePq: true,
    });
    assert.deepEqual(exportGuardOptions(null), {
      logHosts: false,
      trusted: [],
      httpsOnly: true,
      strictTls: [],
      requirePq: true,
    });
  });

  test('Dockerfile and Dockerfile.video pin node:24.24.0-slim, set TLS 1.3 minimum, and verify OpenSSL PQ KEX', () => {
    for (const file of ['Dockerfile', 'Dockerfile.video']) {
      const content = fs.readFileSync(path.join(ROOT, file), 'utf8');
      assert.match(content, /^FROM node:24\.24\.0-slim$/m, `${file} base image`);
      assert.match(content, /^ENV NODE_OPTIONS=--tls-min-v1\.3$/m, `${file} NODE_OPTIONS`);
      assert.match(content, /verifyRuntimePqTls\(\{\s*requireMinTls13Default:\s*true\s*\}\)/, `${file} PQ TLS check`);
    }
  });
});
