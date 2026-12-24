// Entry point of the export renderer service (ops I-1313). It runs from the interactive renderer's image
// (Dockerfile.video) with its own entry point, as the layout checker does: Cloud Run
// `--command node --args export-server.mjs`.
//
// It makes PDFs and Word files (export-docx.mjs: pandoc in a worker thread, started on the first Word file).
//
// EXPORT_PRINT_URL: the web app's print page (for example https://app.youlearn.ai/export-print). The renderer
// opens it with the output's language appended (/en, /ar), never a URL from a request. A print page on this
// machine (http://localhost:3000/export-print, local development) is the one origin the egress guard lets
// through without its address check, by its exact host and port; every other loopback or private address stays
// refused. The guard runs HTTPS-only here: public addresses on port 443 and nothing else (export-renderer.mjs
// says what the page may request). RENDER_API_KEY: the key the backend sends, always required.
//
// The port opens once Chromium is up and a connection to the print page's host has opened, or the wait for one has
// run out (egress-guard.mjs waitForConnection, ops I-3811): the service with a fixed egress address starts before its
// network does, and an export it took then would fail as unreachable.
import { GuardedBrowser } from './guarded-browser.mjs';
import { listenWhenReady } from './check-app.mjs';
import { waitForConnection } from './egress-guard.mjs';
import { listenAddress } from './listen-address.mjs';
import { createExportApp, UNREACHABLE_EXPORTS_BEFORE_RESTART } from './export-app.mjs';
import { WordConverter } from './export-docx.mjs';
import {
  createExportRenderer, DEFAULT_EXPORT_SERVER_CONCURRENCY, ExportFailed, exportGuardOptions, parseMaxConcurrency,
  printOrigin,
} from './export-renderer.mjs';
import { configureNodeInternalTls } from './tls-policy.mjs';

// Playwright's route.fetch() in export-renderer.mjs only fetches EXPORT_PRINT_URL's
// own origin from Node; enforce TLS 1.3 + X25519MLKEM768 on that internal client.
configureNodeInternalTls({ strictPq: true });

const printUrl = process.env.EXPORT_PRINT_URL || '';
const origin = printOrigin(printUrl);
if (!origin) {
  // eslint-disable-next-line no-console
  console.error('[EXPORT] EXPORT_PRINT_URL is not an http(s) URL: every export is refused');
} else if (!origin.reachable) {
  // eslint-disable-next-line no-console
  console.error('[EXPORT] EXPORT_PRINT_URL must be https on port 443, or on this machine: every export is refused');
}
const guard = exportGuardOptions(origin);
if (guard.trusted.length) {
  // eslint-disable-next-line no-console
  console.warn('[EXPORT] the print page is on this machine: its origin alone skips the egress address check');
}

// As in check-server.mjs: a Chromium that never gets ready is ended by exiting the process (Playwright's exit
// handler kills it), and Cloud Run starts a fresh instance. The outputs are students' text: the egress guard's
// refusals name no host.
const browser = new GuardedBrowser({
  killable: true,
  guard,
  onStuckLaunch: () => {
    // eslint-disable-next-line no-console
    console.error('[EXPORT] restarting the instance: Chromium did not start');
    setTimeout(() => process.exit(1), 2000);
  },
});
const maxConcurrency = parseMaxConcurrency(
  process.env.EXPORT_MAX_CONCURRENCY,
  DEFAULT_EXPORT_SERVER_CONCURRENCY,
  { tag: 'EXPORT' },
);
const word = new WordConverter({ maxIdleWorkers: maxConcurrency });
// An instance that cannot reach the print page fails every export it gets while a fresh one works (ops I-3811): it
// takes no new export, and once the ones still running have answered, it exits and Cloud Run starts another.
const app = createExportApp({
  render: origin?.reachable
    ? createExportRenderer(browser, { printUrl, word, options: { maxConcurrency } })
    : async () => {
      throw new ExportFailed('config', 'unconfigured');
    },
  restart: ({ running }) => {
    // eslint-disable-next-line no-console
    console.error('[EXPORT] restarting the instance: the print page was unreachable for '
      + `${UNREACHABLE_EXPORTS_BEFORE_RESTART} export(s) in a row; still running=${running}`);
    process.exit(1);
  },
});

let closing = false;
const listening = listenWhenReady(app, browser, {
  ...listenAddress(), closing: () => closing, tag: 'EXPORT', name: 'Export renderer',
  // A print page the guard would refuse is never connected to: every export answers unconfigured.
  network: origin?.reachable
    ? () => waitForConnection(origin, { trusted: guard.trusted, tag: 'EXPORT', closing: () => closing })
    : undefined,
});

const shutdown = async () => {
  closing = true;
  await Promise.all([browser.close(), word.close()]);
  const server = await listening.catch(() => null);
  if (server) server.close(() => process.exit(0));
  else process.exit(0);
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
