import { createApp } from './app.mjs';
import { closeBrowser } from './screenshot-renderer.mjs';
import { listenAddress, listenArgs } from './listen-address.mjs';

const app = createApp();
const address = listenAddress();

const server = app.listen(...listenArgs(address), () => {
  // eslint-disable-next-line no-console
  console.log(`Validator service listening on http://localhost:${address.port}`);
});

// Graceful shutdown
const shutdown = async () => {
  // eslint-disable-next-line no-console
  console.log('Shutting down gracefully...');
  await closeBrowser();
  server.close(() => {
    // eslint-disable-next-line no-console
    console.log('Server closed');
    process.exit(0);
  });
};

process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
