// Egress guard: the one check for every address a render may reach (ops I-602).
//
// The renderer runs untrusted HTML and JavaScript (interactives are written by a
// model or a user) in Chromium. Without a guard, a page, one of its subresources,
// a redirect or a WebSocket can reach the Cloud metadata server
// (169.254.169.254, metadata.google.internal), the container's own ports
// (127.0.0.1) or a private network, and the screenshot carries the answer back.
//
// A destination may be reached only when its scheme is http(s) (ws(s) for
// WebSockets) and every address its host resolves to (all A and AAAA records) is
// a public internet address. The host is resolved, never pattern-matched, so
// 2130706433, 127.1 and 0x7f.1 are judged by the address they reach. The address
// policy is the same as pdf-extract's url_guard.py (ops I-325).
//
// Enforcement is an egress proxy in this process that Chromium must use for all
// of its traffic (guarded-browser.mjs launches it with --proxy-server and
// <-loopback>, so even 127.0.0.1 goes through it). Each connection is checked
// when it is made, and the proxy connects to the address it checked, so a DNS
// answer that changes after the check (DNS rebinding) reaches nothing. Chromium
// follows a redirect with a new request through the proxy, so every hop is
// checked. HTTPS and WebSockets arrive as CONNECT tunnels and are checked the
// same way. A Playwright route alone would not cover this: it does not see
// WebSocket or service-worker traffic, and Chromium resolves the name again
// after the route's check.
//
// A refusal is logged once as [EGRESS_REFUSED] reason=<reason> host=<host>; the
// line names the host only, never the URL, whose query can carry tokens. With
// logHosts false (the layout checker, whose pages are model-written HTML that
// can put its text in a hostname) the host is left out too: host=-.
//
// The service's own origins (`trusted` and `strictTls`: configuration, never a
// page's text) also get one line per failed leg of the way there (ops I-3811):
// [EGRESS_LEG_FAILED] leg=<dns|connect|tls> code=<code> origin=<host:port>
// address=<addresses> ms=<leg's ms>. A refused or failed connection is answered
// with its leg in the x-egress-failed header, so a client of the proxy (the
// export renderer's route.fetch) can tell "the guard could not get there" from
// an answer of the origin.

import dns from 'node:dns/promises';
import http from 'node:http';
import net from 'node:net';
import { setTimeout as pause } from 'node:timers/promises';
import ipaddr from 'ipaddr.js';
import {
  inspectServerHandshake,
  MAX_HANDSHAKE_BUFFER_BYTES,
  serverHelloRefusal,
} from './tls-policy.mjs';

const METADATA_HOSTS = new Set(['metadata', 'metadata.google.internal']);
const METADATA_ADDRESSES = new Set(['169.254.169.254', 'fd00:ec2::254']);

// ipaddr.js range names -> refusal reasons. Only 'unicast' (a public address)
// passes; a range not listed here is refused as not_global.
const RANGE_REASONS = {
  unspecified: 'unspecified',
  broadcast: 'broadcast',
  multicast: 'multicast',
  linkLocal: 'link_local',
  loopback: 'loopback',
  carrierGradeNat: 'cgnat',
  private: 'private',
  uniqueLocal: 'private',
  reserved: 'reserved',
  rfc6052: 'nat64',
  rfc6145: 'nat64',
  '6to4': 'embedded_ipv4',
  teredo: 'embedded_ipv4',
};

const PROXY_SOCKET_IDLE_MS = 60_000;
const HTTPS_PORT = 443;
// The limits of each leg before a byte reaches the client. Node's lookup has none of its own, and a strict-TLS
// origin (the export service's print page) that sends no ServerHello would otherwise hold its tunnel open until
// PROXY_SOCKET_IDLE_MS, past the renderer's 30 s page load (ops I-3811). The lookup's limit leaves room for one
// resolver retry (glibc waits 5 s per try); the three add up to that page load at most.
const PROXY_LOOKUP_TIMEOUT_MS = 10_000;
const PROXY_CONNECT_TIMEOUT_MS = 15_000;
const STRICT_TLS_HELLO_TIMEOUT_MS = 5_000;
// The limits of waitForConnection (ops I-3811). A new instance with a fixed egress address had no network for its first
// 7 to 15 s (10 of 12 starts, 2026-12-24), and a SYN lost in that time is sent again only 1, 3, 7 and 15 s after the
// first: short tries find the network about a second after it comes. A lookup keeps PROXY_LOOKUP_TIMEOUT_MS, or what is
// left of the limit: the resolver retries by itself, and one given up early would still hold a thread of the pool that
// Chromium's launch shares. No try starts after WAIT_LIMIT_MS, and the last one's connection and pause end within 2 s
// of it: far under the 240 s Cloud Run gives an instance to open its port, and with time left for an export whose
// caller waits 115 s.
const WAIT_TRY_TIMEOUT_MS = 1_000;
const WAIT_PAUSE_MS = 250;
const WAIT_LIMIT_MS = 60_000;
// The header on the proxy's own failure answers: the leg that failed (dns, connect).
export const EGRESS_FAILED_HEADER = 'x-egress-failed';
// An alert record: a 5-byte record header, then the alert's level and description.
const TLS_ALERT_DESCRIPTION_OFFSET = 6;
const HOP_BY_HOP = ['connection', 'keep-alive', 'proxy-connection', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade'];

export class UrlRefused extends Error {
  constructor(reason, host) {
    super(`URL refused: only public http(s) addresses are rendered (${reason})`);
    this.name = 'UrlRefused';
    this.reason = reason;
    this.host = host;
  }
}

export class DnsUnavailable extends Error {
  constructor(host, cause) {
    super(`Lookup of ${host} failed for now`);
    this.name = 'DnsUnavailable';
    this.cause = cause;
  }
}

class LegTimeout extends Error {
  constructor(leg) {
    super(`${leg} timed out`);
    this.name = 'LegTimeout';
  }
}

const SYSTEM_CODE = /^[A-Z][A-Z0-9_]*$/;

/** A failed leg's code: a refusal's reason, "timeout", or the system code (ECONNREFUSED, EAI_AGAIN); never a message. */
function legCode(error) {
  if (error instanceof UrlRefused) return error.reason;
  const source = error instanceof DnsUnavailable ? error.cause : error;
  if (source instanceof LegTimeout) return 'timeout';
  return SYSTEM_CODE.test(String(source?.code ?? '')) ? source.code : 'error';
}

/**
 * One leg of the way to an upstream failed: dns (the lookup and the address check) or connect (TCP, and the check
 * of the address it reached). `cause` is the UrlRefused, DnsUnavailable or socket error; `address` the addresses
 * tried ("-" before any); `ms` the leg's own time.
 */
class LegFailed extends Error {
  constructor(leg, cause, address, ms) {
    super(`The ${leg} leg failed`, { cause });
    this.name = 'LegFailed';
    this.leg = leg;
    this.code = legCode(cause);
    this.address = address;
    this.ms = ms;
  }
}

// `promise`, or the error `timeoutError()` makes after `ms`.
function withinLeg(promise, ms, timeoutError) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(timeoutError()), ms); }),
  ]).finally(() => clearTimeout(timer));
}

function refuse(reason, host, log, logHost = true) {
  log.warn(`[EGRESS_REFUSED] reason=${reason} host=${(logHost && host) || '-'}`);
  return new UrlRefused(reason, host);
}

/** Why `address` may not be reached, or null for a public address. */
export function addressRefusal(address) {
  let ip;
  try {
    ip = ipaddr.parse(String(address).replace(/^\[|\]$/g, ''));
  } catch {
    return 'malformed';
  }
  if (ip.kind() === 'ipv6' && ip.isIPv4MappedAddress()) ip = ip.toIPv4Address();
  // IPv4-compatible ::a.b.c.d (deprecated, RFC 4291), which ipaddr.js calls
  // unicast in its hex form (::a9fe:a9fe); :: and ::1 are judged below.
  if (ip.kind() === 'ipv6' && ip.parts.slice(0, 6).every((p) => p === 0) && (ip.parts[6] !== 0 || ip.parts[7] > 1)) {
    return 'embedded_ipv4';
  }
  if (METADATA_ADDRESSES.has(ip.toNormalizedString()) || METADATA_ADDRESSES.has(ip.toString())) return 'metadata';
  const range = ip.range();
  if (range === 'unicast') return null;
  return RANGE_REASONS[range] || 'not_global';
}

function nameRefusal(host) {
  const name = host.toLowerCase().replace(/\.$/, '');
  if (METADATA_HOSTS.has(name) || name.endsWith('.internal')) return 'metadata';
  if (name === 'localhost' || name.endsWith('.localhost')) return 'loopback';
  return null;
}

const NO_ADDRESS_CODES = new Set(['ENOTFOUND', 'ENODATA', 'EAI_NONAME', 'EAI_NODATA', 'EAI_ADDRFAMILY', 'EINVAL', 'ERR_INVALID_ARG_VALUE']);

async function defaultLookup(host) {
  return dns.lookup(host, { all: true, verbatim: true });
}

/**
 * `host`'s addresses when every one of them is public; otherwise throws
 * UrlRefused (or DnsUnavailable when the resolver did not answer).
 * @param {string} host
 * @param {{ lookup?: (host: string) => Promise<{address: string, family: number}[]>, log?: Console, logHosts?: boolean }} [options]
 * @returns {Promise<string[]>}
 */
export async function publicAddresses(host, { lookup = defaultLookup, log = console, logHosts = true } = {}) {
  const bare = String(host || '').replace(/^\[|\]$/g, '');
  if (!bare) throw refuse('malformed', host, log, logHosts);
  const nameReason = nameRefusal(bare);
  if (nameReason) throw refuse(nameReason, bare, log, logHosts);
  let records;
  try {
    records = await lookup(bare);
  } catch (error) {
    if (NO_ADDRESS_CODES.has(error?.code)) throw refuse('unresolvable', bare, log, logHosts);
    throw new DnsUnavailable(bare, error);
  }
  const addresses = [...new Set((records || []).map((r) => r.address))];
  if (addresses.length === 0) throw refuse('unresolvable', bare, log, logHosts);
  for (const address of addresses) {
    const reason = addressRefusal(address);
    if (reason) throw refuse(reason, bare, log, logHosts);
  }
  return addresses;
}

/**
 * The scheme check, with no lookup: throws UrlRefused unless `url` is an
 * absolute http(s) URL with a host. file:, data:, chrome: and the rest are
 * refused before anything opens them.
 * @returns {URL}
 */
export function checkRequestUrl(url, { log = console, logHosts = true } = {}) {
  let parsed;
  try {
    parsed = new URL(String(url).trim());
  } catch {
    throw refuse('malformed', '', log);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw refuse('scheme', parsed.hostname, log, logHosts);
  if (!parsed.hostname) throw refuse('malformed', '', log);
  if (parsed.username || parsed.password) throw refuse('credentials', parsed.hostname, log, logHosts);
  return parsed;
}

/** The whole check for a URL: scheme, name, and every address it resolves to. */
export async function checkUrl(url, options = {}) {
  const parsed = checkRequestUrl(url, options);
  await publicAddresses(parsed.hostname, options);
  return parsed;
}

function defaultConnect(options) {
  return net.connect(options);
}

// A lookup that answers only the addresses already checked, so the socket can
// reach nothing else, whatever DNS says by the time it connects.
function pinnedLookup(addresses) {
  const records = addresses.map((address) => ({ address, family: net.isIPv6(address) ? 6 : 4 }));
  return (_hostname, options, callback) => {
    const cb = typeof options === 'function' ? options : callback;
    if (options && options.all) cb(null, records);
    else cb(null, records[0].address, records[0].family);
  };
}

/**
 * The exact origins a proxy lets through without the address check, as "host:port" keys. Only the export
 * service passes one: its own print page when that page is on this machine (local development,
 * export-server.mjs). One host and one port each, never a range or a scheme: every other port on that host,
 * and every other address, is checked as usual. Production passes none (its print page is a public address).
 * @param {Iterable<{ host: string, port: number }>} origins
 * @returns {Set<string>}
 */
export function trustedOriginKeys(origins = []) {
  return new Set([...origins].map(({ host, port }) => originKey(host, port)));
}

function originKey(host, port) {
  return `${String(host).toLowerCase().replace(/^\[|\]$/g, '')}:${Number(port)}`;
}

// Trailing DNS dots name the same host (RFC 1034); strip them so FQDN form
// (`internal.test.`) cannot bypass a strict-TLS origin rule.
function strictOriginKey(host, port) {
  return `${String(host).toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '')}:${Number(port)}`;
}

// Connect to one of the checked addresses (Node tries each in turn, both
// families, as Chromium would), then check the address the socket reached
// before any byte is sent. A trusted origin (trustedOriginKeys) is connected
// as named, with no check. Every failure is a LegFailed naming its leg.
async function connectChecked(host, port, {
  lookup, connect, log, logHosts, trusted, lookupTimeoutMs, connectTimeoutMs,
}) {
  const bare = net.isIP(host) ? host : host.replace(/^\[|\]$/g, '');
  const isTrusted = trusted.has(originKey(host, port));
  let addresses = [bare];
  if (!isTrusted) {
    const lookupStarted = Date.now();
    try {
      addresses = await withinLeg(
        publicAddresses(host, { lookup, log, logHosts }),
        lookupTimeoutMs,
        () => new DnsUnavailable(bare, new LegTimeout('dns')),
      );
    } catch (error) {
      throw new LegFailed('dns', error, '-', Date.now() - lookupStarted);
    }
  }
  const tried = addresses.join(',');
  const connectStarted = Date.now();
  const socket = isTrusted
    ? connect({ host: bare, port, autoSelectFamily: true })
    : connect({ host: bare, port, lookup: pinnedLookup(addresses), autoSelectFamily: true });
  try {
    await withinLeg(new Promise((resolve, reject) => {
      socket.once('connect', resolve);
      socket.once('error', reject);
    }), connectTimeoutMs, () => new LegTimeout('connect'));
  } catch (error) {
    socket.destroy();
    throw new LegFailed('connect', error, tried, Date.now() - connectStarted);
  }
  const peer = socket.remoteAddress;
  const reason = isTrusted ? null : (peer === undefined ? 'no_peer' : addressRefusal(peer));
  if (reason) {
    socket.destroy();
    throw new LegFailed('connect', refuse(reason, host, log, logHosts), peer ?? tried, Date.now() - connectStarted);
  }
  socket.setTimeout(PROXY_SOCKET_IDLE_MS, () => socket.destroy());
  return socket;
}

/**
 * Waits until a connection to `host`:`port` opens, in short tries on connectChecked: the addresses the proxy would
 * connect to, checked the same way, and nothing sent. Returns when one opened, when the limit passed or when
 * `closing()` says the process is shutting down, and logs one line, the last failed leg on it when none opened. The
 * tries themselves log nothing.
 * @param {{ host: string, port: number }} origin one of the service's own origins, never a page's
 * @param {{ lookup?: Function, connect?: Function, trusted?: Iterable<{ host: string, port: number }>, log?: Console,
 *   tag: string, closing?: () => boolean, tryTimeoutMs?: number, pauseMs?: number, limitMs?: number }} options
 *   lookup, connect, trusted: as startEgressProxy's. tag: the service's log tag.
 */
export async function waitForConnection({ host, port }, {
  lookup = defaultLookup, connect = defaultConnect, trusted = [], log = console, tag, closing = () => false,
  tryTimeoutMs = WAIT_TRY_TIMEOUT_MS, pauseMs = WAIT_PAUSE_MS, limitMs = WAIT_LIMIT_MS,
}) {
  const deps = {
    lookup, connect, log: { warn() {} }, logHosts: false, trusted: trustedOriginKeys(trusted),
    connectTimeoutMs: tryTimeoutMs,
  };
  const started = Date.now();
  let left = limitMs;
  let tries = 0;
  let failed;
  do {
    tries += 1;
    try {
      const socket = await connectChecked(host, port, {
        ...deps, lookupTimeoutMs: Math.min(PROXY_LOOKUP_TIMEOUT_MS, left),
      });
      socket.destroy();
      log.log(`[${tag}] network ready ms=${Date.now() - started} tries=${tries}`);
      return;
    } catch (error) {
      failed = error;
    }
    await pause(pauseMs);
    left = limitMs - (Date.now() - started);
  } while (!closing() && left > 0);
  log.warn(`[${tag}] network not ready, gave up waiting ms=${Date.now() - started} tries=${tries} leg=${failed.leg} `
    + `code=${failed.code}`);
}

function parseConnectTarget(target) {
  const value = String(target || '');
  const colon = value.lastIndexOf(':');
  if (colon <= 0) return null;
  const host = value.slice(0, colon).replace(/^\[|\]$/g, '');
  const portText = value.slice(colon + 1);
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (!host || port < 1 || port > 65535) return null;
  return { host, port };
}

const isRefusal = (error) => error instanceof UrlRefused || error?.cause instanceof UrlRefused;

function statusFor(error) {
  return isRefusal(error) ? 403 : 502;
}

// Gates upstream -> client bytes on a strict-TLS CONNECT tunnel until a real
// TLS 1.3 (and optionally X25519MLKEM768) ServerHello is verified, then pipes.
// onRefuse(reason): the hello broke the policy. onLegFailed(code): the tls leg
// failed, that way or another (no hello in helloTimeoutMs, the upstream closed,
// reset or sent an alert before one).
function pipeStrictTlsUpstream(upstream, clientSocket, {
  requirePq, helloTimeoutMs, onRefuse, onLegFailed,
}) {
  let buffered = Buffer.alloc(0);
  let seenHrr = false;
  let allowCcs = false;
  let settled = false;

  const cleanup = () => {
    clearTimeout(helloTimer);
    upstream.off('data', onData);
    upstream.off('end', onEnd);
    upstream.off('error', onError);
    upstream.off('close', onClose);
  };

  const end = (code) => {
    if (settled) return;
    settled = true;
    cleanup();
    onLegFailed(code);
    upstream.destroy();
    clientSocket.destroy();
  };

  const fail = (reason) => {
    if (settled) return;
    onRefuse(reason);
    end(reason);
  };

  const helloTimer = setTimeout(() => end('timeout'), helloTimeoutMs);

  const onClose = () => {
    settled = true;
    cleanup();
  };

  const onEnd = () => end('closed');

  const onError = (error) => end(legCode(error));

  const onData = (chunk) => {
    if (settled) return;
    buffered = buffered.length === 0 ? chunk : Buffer.concat([buffered, chunk]);

    while (buffered.length > 0) {
      const result = inspectServerHandshake(buffered, { allowChangeCipherSpec: allowCcs });
      if (result.status === 'incomplete') {
        if (buffered.length > MAX_HANDSHAKE_BUFFER_BYTES) fail('tls_handshake');
        return;
      }
      if (result.status === 'invalid') {
        fail(result.reason);
        return;
      }
      if (result.status === 'alert') {
        settled = true;
        cleanup();
        // The alert's description byte (RFC 8446 section 6): 40 handshake_failure, 70 protocol_version, ...
        onLegFailed(`alert_${buffered[TLS_ALERT_DESCRIPTION_OFFSET] ?? 'short'}`);
        if (!clientSocket.destroyed) clientSocket.end(buffered.subarray(0, result.bytesConsumed));
        upstream.destroy();
        return;
      }
      if (result.status === 'ccs') {
        if (!clientSocket.destroyed) clientSocket.write(buffered.subarray(0, result.bytesConsumed));
        buffered = buffered.subarray(result.bytesConsumed);
        allowCcs = false;
        continue;
      }
      const refusal = serverHelloRefusal(result, { requirePq });
      if (refusal) {
        fail(refusal);
        return;
      }
      if (result.isHelloRetryRequest) {
        if (seenHrr) {
          fail('tls_handshake');
          return;
        }
        seenHrr = true;
        allowCcs = true;
        if (!clientSocket.destroyed) clientSocket.write(buffered.subarray(0, result.bytesConsumed));
        buffered = buffered.subarray(result.bytesConsumed);
        continue;
      }
      settled = true;
      upstream.pause();
      cleanup();
      if (clientSocket.destroyed) {
        buffered = Buffer.alloc(0);
        upstream.destroy();
        return;
      }
      clientSocket.write(buffered);
      buffered = Buffer.alloc(0);
      upstream.pipe(clientSocket);
      upstream.resume();
      return;
    }
  };

  upstream.on('data', onData);
  upstream.once('end', onEnd);
  upstream.once('error', onError);
  upstream.once('close', onClose);
}

/**
 * Start the egress proxy on 127.0.0.1 (a free port). Chromium sends it
 * absolute-form requests for http:// and CONNECT for https:// and WebSockets.
 * `lookup` and `connect` exist for tests (a fake public name, a local server);
 * production uses the system resolver and net.connect. `logHosts` false leaves
 * the host out of every refusal line. `trusted`: exact origins let through
 * without the address check (trustedOriginKeys; the export service's local
 * print page only). `httpsOnly` (the export service): only what a print needs,
 * HTTPS on port 443 (images and the public print page); plain http and every
 * other port are refused before any lookup, except a trusted origin.
 * `strictTls`: exact internal origins (host + port) whose CONNECT tunnels must
 * negotiate TLS 1.3 (and X25519MLKEM768 when `requirePq` is true); other hosts
 * are piped unchanged so arbitrary external URLs keep compatibility.
 * `lookupTimeoutMs`, `connectTimeoutMs`, `helloTimeoutMs`: each leg's limit
 * (tests pass shorter ones).
 * @returns {Promise<{ server: http.Server, url: string, port: number, refusals: () => number, close: () => Promise<void> }>}
 */
export async function startEgressProxy({
  lookup = defaultLookup,
  connect = defaultConnect,
  log = console,
  logHosts = true,
  trusted = [],
  httpsOnly = false,
  strictTls = [],
  requirePq = true,
  lookupTimeoutMs = PROXY_LOOKUP_TIMEOUT_MS,
  connectTimeoutMs = PROXY_CONNECT_TIMEOUT_MS,
  helloTimeoutMs = STRICT_TLS_HELLO_TIMEOUT_MS,
} = {}) {
  const deps = {
    lookup, connect, log, logHosts, trusted: trustedOriginKeys(trusted), lookupTimeoutMs, connectTimeoutMs,
  };
  const strictTlsKeys = new Set([...strictTls].map(({ host, port }) => strictOriginKey(host, port)));
  const isTrusted = (host, port) => deps.trusted.has(originKey(host, port));
  const isStrictTls = (host, port) => strictTlsKeys.has(strictOriginKey(host, port));
  let refusals = 0;
  const counted = (error) => {
    if (isRefusal(error)) refusals += 1;
    return error;
  };
  // One line per failed leg to one of the service's own origins, which its configuration names: never a host a
  // page asked for.
  const legFailed = (host, port, { leg, code, address, ms }) => {
    if (!isTrusted(host, port) && !isStrictTls(host, port)) return;
    log.warn(`[EGRESS_LEG_FAILED] leg=${leg} code=${code} origin=${strictOriginKey(host, port)} address=${address} `
      + `ms=${ms}`);
  };
  // connectChecked's failure, counted and logged; anything but a LegFailed is the proxy's own fault and goes on to
  // the request's catch-all (a 502, or the tunnel closed).
  const connectFailed = (host, port, error) => {
    if (!(error instanceof LegFailed)) throw error;
    counted(error);
    legFailed(host, port, error);
    return statusFor(error);
  };

  const server = http.createServer((req, res) => {
    forwardHttp(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
    });
  });

  async function forwardHttp(req, res) {
    let target;
    try {
      target = new URL(req.url);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const port = Number(target.port || 80);
    if (
      target.protocol !== 'http:'
      || isStrictTls(target.hostname, port)
      || (httpsOnly && !isTrusted(target.hostname, port))
    ) {
      counted(refuse('scheme', target.hostname, log, logHosts));
      res.writeHead(403).end();
      return;
    }
    let upstreamSocket;
    try {
      upstreamSocket = await connectChecked(target.hostname, port, deps);
    } catch (error) {
      res.writeHead(connectFailed(target.hostname, port, error), { [EGRESS_FAILED_HEADER]: error.leg }).end();
      return;
    }
    const headers = { ...req.headers };
    for (const name of HOP_BY_HOP) delete headers[name];
    headers.host = target.host;
    // One connection per request: the socket was made for this checked host.
    headers.connection = 'close';
    const upstream = http.request({
      method: req.method,
      path: `${target.pathname}${target.search}`,
      headers,
      setHost: false,
      createConnection: () => upstreamSocket,
    });
    res.on('close', () => upstream.destroy());
    upstream.on('response', (upRes) => {
      const out = { ...upRes.headers };
      for (const name of HOP_BY_HOP) delete out[name];
      const status = upRes.statusCode;
      try {
        // writeHead throws on a status outside 100-999 or a header it won't
        // write; an upstream server picks both, so neither may reach it unchecked.
        if (!Number.isInteger(status) || status < 200 || status > 599) throw new Error(`bad upstream status ${status}`);
        res.writeHead(status, out);
      } catch {
        upRes.destroy();
        upstreamSocket.destroy();
        if (!res.headersSent) res.writeHead(502);
        res.end();
        return;
      }
      upRes.on('error', () => res.destroy());
      upRes.pipe(res);
    });
    upstream.on('error', () => {
      if (!res.headersSent) res.writeHead(502);
      res.end();
      upstreamSocket.destroy();
    });
    req.pipe(upstream);
  }

  server.on('connect', (req, clientSocket, head) => {
    tunnel(req, clientSocket, head).catch(() => clientSocket.destroy());
  });

  async function tunnel(req, clientSocket, head) {
    clientSocket.on('error', () => {});
    const target = parseConnectTarget(req.url);
    if (!target) {
      counted(refuse('malformed', '', log));
      clientSocket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
      return;
    }
    if (httpsOnly && target.port !== HTTPS_PORT && !isTrusted(target.host, target.port)) {
      counted(refuse('port', target.host, log, logHosts));
      clientSocket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
      return;
    }
    let upstream;
    try {
      upstream = await connectChecked(target.host, target.port, deps);
    } catch (error) {
      const status = connectFailed(target.host, target.port, error);
      clientSocket.end(`HTTP/1.1 ${status} ${status === 403 ? 'Forbidden' : 'Bad Gateway'}\r\n`
        + `${EGRESS_FAILED_HEADER}: ${error.leg}\r\n\r\n`);
      return;
    }
    upstream.on('error', () => clientSocket.destroy());
    clientSocket.on('close', () => upstream.destroy());
    upstream.on('close', () => clientSocket.destroy());
    clientSocket.setTimeout(PROXY_SOCKET_IDLE_MS, () => clientSocket.destroy());
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) upstream.write(head);
    if (isStrictTls(target.host, target.port)) {
      const address = upstream.remoteAddress ?? '-';
      const helloStarted = Date.now();
      pipeStrictTlsUpstream(upstream, clientSocket, {
        requirePq,
        helloTimeoutMs,
        onRefuse: (reason) => counted(refuse(reason, target.host, log, logHosts)),
        onLegFailed: (code) => legFailed(target.host, target.port, {
          leg: 'tls', code, address, ms: Date.now() - helloStarted,
        }),
      });
    } else {
      upstream.pipe(clientSocket);
    }
    clientSocket.pipe(upstream);
  }

  // A plain ws:// upgrade sent to the proxy is never forwarded (Chromium uses
  // CONNECT for WebSockets through a proxy); Node closes an upgrade nobody handles.
  server.on('upgrade', (_req, socket) => socket.destroy());
  server.on('clientError', (_error, socket) => socket.destroy());

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address();
  return {
    server,
    port,
    url: `http://127.0.0.1:${port}`,
    refusals: () => refusals,
    close: () => new Promise((resolve) => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
