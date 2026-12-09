// Post-quantum TLS 1.3 policy for internal outbound paths.
//
// Node.js 24.24.0 bundles OpenSSL 3.5 (3.5.10), which puts X25519MLKEM768 (0x11ec) first
// in default ClientHello supported_groups and key_share, while still allowing
// TLS 1.2 unless restricted. This module:
//   - configures internal Node HTTPS clients (such as export-server.mjs's
//     Playwright route.fetch to EXPORT_PRINT_URL) for TLS 1.3 + X25519MLKEM768;
//   - inspects plaintext RFC 8446 ServerHello headers on egress-guard CONNECT
//     tunnels for designated internal origins so neither Node nor Chromium can
//     downgrade an internal peer to TLS < 1.3 or classical-only key exchange;
//   - verifies the running OpenSSL build's PQ defaults at container build time
//     and in tests.
//
// No cryptography is implemented here: OpenSSL (Node) and BoringSSL (Chromium)
// perform every handshake.

import https from 'node:https';
import net from 'node:net';
import tls from 'node:tls';

export const TLS_MIN_VERSION = 'TLSv1.3';
export const PQ_KEX_GROUP = 'X25519MLKEM768';
export const PQ_PREFERRED_GROUPS = 'X25519MLKEM768:X25519:prime256v1:secp384r1';

export const TLS_VERSION_1_3 = 0x0304;
export const NAMED_GROUP_X25519MLKEM768 = 0x11ec;
export const MAX_HANDSHAKE_BUFFER_BYTES = 32_768;

const TLS_CONTENT_CHANGE_CIPHER_SPEC = 0x14;
const TLS_CONTENT_ALERT = 0x15;
const TLS_CONTENT_HANDSHAKE = 0x16;
const TLS_RECORD_HEADER_BYTES = 5;
const TLS_MAX_RECORD_PAYLOAD = 16_384 + 256;

const HANDSHAKE_CLIENT_HELLO = 0x01;
const HANDSHAKE_SERVER_HELLO = 0x02;

const EXT_SUPPORTED_GROUPS = 0x000a;
const EXT_SUPPORTED_VERSIONS = 0x002b;
const EXT_KEY_SHARE = 0x0033;

// RFC 8446 section 4.1.3: SHA-256("HelloRetryRequest")
const HELLO_RETRY_REQUEST_RANDOM = Buffer.from(
  'cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c',
  'hex',
);

/**
 * TLS options for internal Node.js HTTPS clients. Requires TLS 1.3 and
 * X25519MLKEM768 by default; pass strictPq: false to prefer X25519MLKEM768
 * first while keeping classical fallback for peers that require it.
 */
export function internalTlsOptions({ strictPq = true } = {}) {
  return {
    minVersion: TLS_MIN_VERSION,
    ecdhCurve: strictPq ? PQ_KEX_GROUP : PQ_PREFERRED_GROUPS,
  };
}

/** An https.Agent configured with internalTlsOptions; caller options cannot downgrade policy fields. */
export function createInternalHttpsAgent({ strictPq = true, ...agentOptions } = {}) {
  const {
    minVersion: _minVersion,
    maxVersion: _maxVersion,
    ecdhCurve: _ecdhCurve,
    secureContext: _secureContext,
    secureProtocol: _secureProtocol,
    secureOptions: _secureOptions,
    ...safeAgentOptions
  } = agentOptions;
  const policy = internalTlsOptions({ strictPq });
  tls.createSecureContext(policy);
  return new https.Agent({
    ...safeAgentOptions,
    ...policy,
  });
}

/**
 * Sets process-wide Node.js TLS defaults for services whose Node HTTPS clients
 * only talk to internal YouLearn origins (export-server.mjs). Validates that
 * the current OpenSSL build accepts the configuration before changing defaults.
 */
export function configureNodeInternalTls({ strictPq = true } = {}) {
  const options = internalTlsOptions({ strictPq });
  tls.createSecureContext(options);
  tls.DEFAULT_MIN_VERSION = options.minVersion;
  tls.DEFAULT_ECDH_CURVE = options.ecdhCurve;
  return options;
}

// Reassemble one handshake message from one or more consecutive TLS 0x16 records.
function readHandshakeMessage(buffer) {
  let offset = 0;
  let totalPayload = 0;
  const fragments = [];
  let expectedLength = null;

  while (true) {
    if (offset + TLS_RECORD_HEADER_BYTES > buffer.length) return { status: 'incomplete' };
    const contentType = buffer[offset];
    if (contentType !== TLS_CONTENT_HANDSHAKE) return { status: 'invalid', reason: 'tls_handshake' };
    const recordLength = buffer.readUInt16BE(offset + 3);
    if (recordLength === 0 || recordLength > TLS_MAX_RECORD_PAYLOAD) {
      return { status: 'invalid', reason: 'tls_handshake' };
    }
    if (offset + TLS_RECORD_HEADER_BYTES + recordLength > buffer.length) return { status: 'incomplete' };

    const fragment = buffer.subarray(offset + TLS_RECORD_HEADER_BYTES, offset + TLS_RECORD_HEADER_BYTES + recordLength);
    fragments.push(fragment);
    totalPayload += recordLength;
    offset += TLS_RECORD_HEADER_BYTES + recordLength;

    if (totalPayload > MAX_HANDSHAKE_BUFFER_BYTES) return { status: 'invalid', reason: 'tls_handshake' };

    if (expectedLength === null && totalPayload >= 4) {
      const header = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
      const msgLength = (header[1] << 16) | (header[2] << 8) | header[3];
      if (4 + msgLength > MAX_HANDSHAKE_BUFFER_BYTES) return { status: 'invalid', reason: 'tls_handshake' };
      expectedLength = 4 + msgLength;
    }

    if (expectedLength !== null && totalPayload >= expectedLength) {
      const payload = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
      return {
        status: 'ok',
        msgType: payload[0],
        body: payload.subarray(4, expectedLength),
        bytesConsumed: offset,
        trailingInRecord: totalPayload - expectedLength,
      };
    }
  }
}

/**
 * Parses a TLS ClientHello from one or more TLS handshake records.
 * Returns { status: 'incomplete' | 'invalid' | 'client_hello', ... }.
 */
export function parseClientHello(buffer) {
  const msg = readHandshakeMessage(buffer);
  if (msg.status !== 'ok') return msg;
  if (msg.msgType !== HANDSHAKE_CLIENT_HELLO) return { status: 'invalid', reason: 'tls_handshake' };

  const body = msg.body;
  let offset = 0;
  if (body.length < 35) return { status: 'invalid', reason: 'tls_handshake' };
  const legacyVersion = body.readUInt16BE(offset);
  offset += 2 + 32; // legacy_version + random

  const sessionIdLength = body[offset];
  offset += 1 + sessionIdLength;
  if (offset + 2 > body.length) return { status: 'invalid', reason: 'tls_handshake' };

  const cipherSuitesLength = body.readUInt16BE(offset);
  offset += 2 + cipherSuitesLength;
  if (offset + 1 > body.length) return { status: 'invalid', reason: 'tls_handshake' };

  const compressionLength = body[offset];
  offset += 1 + compressionLength;
  if (offset > body.length) return { status: 'invalid', reason: 'tls_handshake' };

  const versions = [];
  const groups = [];
  const keyShares = [];

  if (offset < body.length) {
    if (offset + 2 > body.length) return { status: 'invalid', reason: 'tls_handshake' };
    const extensionsLength = body.readUInt16BE(offset);
    offset += 2;
    const extensionsEnd = offset + extensionsLength;
    if (extensionsEnd !== body.length) return { status: 'invalid', reason: 'tls_handshake' };

    while (offset < extensionsEnd) {
      if (offset + 4 > extensionsEnd) return { status: 'invalid', reason: 'tls_handshake' };
      const extType = body.readUInt16BE(offset);
      const extLen = body.readUInt16BE(offset + 2);
      offset += 4;
      if (offset + extLen > extensionsEnd) return { status: 'invalid', reason: 'tls_handshake' };
      const extData = body.subarray(offset, offset + extLen);
      offset += extLen;

      if (extType === EXT_SUPPORTED_GROUPS && extLen >= 2) {
        const listLen = extData.readUInt16BE(0);
        if (listLen + 2 !== extLen || listLen % 2 !== 0) return { status: 'invalid', reason: 'tls_handshake' };
        for (let i = 2; i < extLen; i += 2) groups.push(extData.readUInt16BE(i));
      } else if (extType === EXT_SUPPORTED_VERSIONS && extLen >= 1) {
        const listLen = extData[0];
        if (listLen + 1 !== extLen || listLen % 2 !== 0) return { status: 'invalid', reason: 'tls_handshake' };
        for (let i = 1; i < extLen; i += 2) versions.push(extData.readUInt16BE(i));
      } else if (extType === EXT_KEY_SHARE && extLen >= 2) {
        const listLen = extData.readUInt16BE(0);
        if (listLen + 2 !== extLen) return { status: 'invalid', reason: 'tls_handshake' };
        for (let i = 2; i < extLen;) {
          if (i + 4 > extLen) return { status: 'invalid', reason: 'tls_handshake' };
          const group = extData.readUInt16BE(i);
          const keyLen = extData.readUInt16BE(i + 2);
          i += 4 + keyLen;
          if (i > extLen) return { status: 'invalid', reason: 'tls_handshake' };
          keyShares.push(group);
        }
      }
    }
  }

  return {
    status: 'client_hello',
    legacyVersion,
    versions: versions.length > 0 ? versions : [legacyVersion],
    groups,
    keyShares,
    bytesConsumed: msg.bytesConsumed,
  };
}

/**
 * Inspects the initial upstream TLS record(s) on a strict-TLS CONNECT tunnel.
 * Recognizes ServerHello (including HelloRetryRequest), TLS alerts, and
 * optional post-HRR ChangeCipherSpec records (RFC 8446 appendix D.4).
 */
export function inspectServerHandshake(buffer, { allowChangeCipherSpec = false } = {}) {
  if (buffer.length < TLS_RECORD_HEADER_BYTES) return { status: 'incomplete' };
  const contentType = buffer[0];
  const recordLength = buffer.readUInt16BE(3);
  if (recordLength === 0 || recordLength > TLS_MAX_RECORD_PAYLOAD) {
    return { status: 'invalid', reason: 'tls_handshake' };
  }

  if (contentType === TLS_CONTENT_ALERT) {
    if (buffer.length < TLS_RECORD_HEADER_BYTES + recordLength) return { status: 'incomplete' };
    return { status: 'alert', bytesConsumed: TLS_RECORD_HEADER_BYTES + recordLength };
  }

  if (contentType === TLS_CONTENT_CHANGE_CIPHER_SPEC) {
    if (!allowChangeCipherSpec) return { status: 'invalid', reason: 'tls_handshake' };
    if (buffer.length < TLS_RECORD_HEADER_BYTES + recordLength) return { status: 'incomplete' };
    return { status: 'ccs', bytesConsumed: TLS_RECORD_HEADER_BYTES + recordLength };
  }

  if (contentType !== TLS_CONTENT_HANDSHAKE) return { status: 'invalid', reason: 'tls_handshake' };

  const msg = readHandshakeMessage(buffer);
  if (msg.status !== 'ok') return msg;
  if (msg.msgType !== HANDSHAKE_SERVER_HELLO) return { status: 'invalid', reason: 'tls_handshake' };

  const body = msg.body;
  if (body.length < 35) return { status: 'invalid', reason: 'tls_handshake' };
  const legacyVersion = body.readUInt16BE(0);
  const random = body.subarray(2, 34);
  const isHelloRetryRequest = random.equals(HELLO_RETRY_REQUEST_RANDOM);
  if (isHelloRetryRequest && msg.trailingInRecord > 0) {
    return { status: 'invalid', reason: 'tls_handshake' };
  }

  const sessionIdLength = body[34];
  let offset = 35 + sessionIdLength;
  if (offset + 3 > body.length) return { status: 'invalid', reason: 'tls_handshake' };
  offset += 3; // cipher_suite (2) + legacy_compression_method (1)

  let negotiatedVersion = legacyVersion;
  let selectedGroup = null;

  if (offset < body.length) {
    if (offset + 2 > body.length) return { status: 'invalid', reason: 'tls_handshake' };
    const extensionsLength = body.readUInt16BE(offset);
    offset += 2;
    const extensionsEnd = offset + extensionsLength;
    if (extensionsEnd !== body.length) return { status: 'invalid', reason: 'tls_handshake' };

    while (offset < extensionsEnd) {
      if (offset + 4 > extensionsEnd) return { status: 'invalid', reason: 'tls_handshake' };
      const extType = body.readUInt16BE(offset);
      const extLen = body.readUInt16BE(offset + 2);
      offset += 4;
      if (offset + extLen > extensionsEnd) return { status: 'invalid', reason: 'tls_handshake' };
      const extData = body.subarray(offset, offset + extLen);
      offset += extLen;

      if (extType === EXT_SUPPORTED_VERSIONS) {
        if (extLen !== 2) return { status: 'invalid', reason: 'tls_handshake' };
        negotiatedVersion = extData.readUInt16BE(0);
      } else if (extType === EXT_KEY_SHARE) {
        if (isHelloRetryRequest) {
          if (extLen !== 2) return { status: 'invalid', reason: 'tls_handshake' };
          selectedGroup = extData.readUInt16BE(0);
        } else {
          if (extLen < 4) return { status: 'invalid', reason: 'tls_handshake' };
          const keyLen = extData.readUInt16BE(2);
          if (4 + keyLen !== extLen) return { status: 'invalid', reason: 'tls_handshake' };
          selectedGroup = extData.readUInt16BE(0);
        }
      }
    }
  }

  return {
    status: 'server_hello',
    legacyVersion,
    negotiatedVersion,
    selectedGroup,
    isHelloRetryRequest,
    bytesConsumed: msg.bytesConsumed,
  };
}

/**
 * Policy decision for a parsed ServerHello: null when it meets TLS 1.3 and
 * (when requirePq is true) X25519MLKEM768 key exchange; otherwise a refusal code.
 */
export function serverHelloRefusal(hello, { requirePq = true } = {}) {
  if (hello.negotiatedVersion !== TLS_VERSION_1_3) return 'tls_version';
  if (requirePq && hello.selectedGroup !== NAMED_GROUP_X25519MLKEM768) return 'tls_kex';
  return null;
}

/**
 * Captures the ClientHello this Node.js runtime emits for `connectOptions`
 * over a loopback TCP socket without touching any external network.
 */
export async function captureClientHello(connectOptions = {}) {
  let received = null;
  const server = net.createServer((socket) => {
    let buffered = Buffer.alloc(0);
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffered = Buffer.concat([buffered, chunk]);
      const parsed = parseClientHello(buffered);
      if (parsed.status !== 'incomplete') {
        received = parsed;
        socket.destroy();
      }
    });
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });

  try {
    const { port } = server.address();
    const {
      host: _host,
      port: _port,
      path: _path,
      socket: _socket,
      lookup: _lookup,
      fd: _fd,
      ...tlsOptions
    } = connectOptions;
    await new Promise((resolve) => {
      const client = tls.connect({
        servername: 'pqc-probe.invalid',
        ...tlsOptions,
        host: '127.0.0.1',
        port,
      });
      client.on('error', () => resolve());
      client.on('close', () => resolve());
    });
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
  }

  if (!received || received.status !== 'client_hello') {
    throw new Error(`Failed to capture TLS ClientHello (${received?.reason || 'no_data'})`);
  }
  return received;
}

/**
 * Verifies that the running Node.js OpenSSL build supports X25519MLKEM768,
 * places X25519MLKEM768 first in default ClientHello group ordering and
 * key_share, and honors TLS 1.3 strict PQ configuration.
 */
export async function verifyRuntimePqTls({ requireMinTls13Default = false } = {}) {
  tls.createSecureContext(internalTlsOptions({ strictPq: true }));
  tls.createSecureContext(internalTlsOptions({ strictPq: false }));

  if (requireMinTls13Default && tls.DEFAULT_MIN_VERSION !== TLS_MIN_VERSION) {
    throw new Error(`Expected tls.DEFAULT_MIN_VERSION=${TLS_MIN_VERSION}, got ${tls.DEFAULT_MIN_VERSION}`);
  }

  const defaultClientHello = await captureClientHello();
  if (defaultClientHello.groups[0] !== NAMED_GROUP_X25519MLKEM768) {
    throw new Error(
      `Expected X25519MLKEM768 (0x11ec) first in default supported_groups, got 0x${(defaultClientHello.groups[0] ?? 0).toString(16)}`,
    );
  }
  if (defaultClientHello.keyShares[0] !== NAMED_GROUP_X25519MLKEM768) {
    throw new Error(
      `Expected X25519MLKEM768 (0x11ec) first in default ClientHello key_share, got 0x${(defaultClientHello.keyShares[0] ?? 0).toString(16)}`,
    );
  }
  if (
    requireMinTls13Default
    && (defaultClientHello.versions.length !== 1 || defaultClientHello.versions[0] !== TLS_VERSION_1_3)
  ) {
    throw new Error(
      `Expected default ClientHello to offer only TLS 1.3 (0x0304), got ${defaultClientHello.versions.map((v) => `0x${v.toString(16)}`).join(', ')}`,
    );
  }

  const strictClientHello = await captureClientHello(internalTlsOptions({ strictPq: true }));
  if (strictClientHello.versions.length !== 1 || strictClientHello.versions[0] !== TLS_VERSION_1_3) {
    throw new Error('Expected strict ClientHello to offer only TLS 1.3 (0x0304)');
  }
  if (strictClientHello.groups.length !== 1 || strictClientHello.groups[0] !== NAMED_GROUP_X25519MLKEM768) {
    throw new Error('Expected strict ClientHello to offer only X25519MLKEM768 (0x11ec)');
  }
  if (strictClientHello.keyShares.length !== 1 || strictClientHello.keyShares[0] !== NAMED_GROUP_X25519MLKEM768) {
    throw new Error('Expected strict ClientHello key_share to contain only X25519MLKEM768 (0x11ec)');
  }

  return {
    openssl: process.versions.openssl,
    defaultMinVersion: tls.DEFAULT_MIN_VERSION,
    defaultEcdhCurve: tls.DEFAULT_ECDH_CURVE,
    defaultClientHello,
    strictClientHello,
  };
}
