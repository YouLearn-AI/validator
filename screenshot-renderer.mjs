import { GuardedBrowser } from './guarded-browser.mjs';
import { checkUrl } from './egress-guard.mjs';

export const DEFAULT_MAX_CONCURRENCY = 4;
const PAINT_SETTLE_TIMEOUT_MS = 5000;

function resolveMaxConcurrency(value) {
  if (value === undefined) {
    const fromEnv = Number.parseInt(process.env.SCREENSHOT_MAX_CONCURRENCY || '', 10);
    return Number.isInteger(fromEnv) && fromEnv >= 1 ? fromEnv : DEFAULT_MAX_CONCURRENCY;
  }
  if (!Number.isInteger(value) || value < 1) {
    throw new Error('maxConcurrency must be a positive integer');
  }
  return value;
}

function createSemaphore(limit) {
  let active = 0;
  const queue = [];
  return {
    async acquire() {
      if (active < limit) {
        active += 1;
        return;
      }
      await new Promise((resolve) => queue.push(resolve));
    },
    release() {
      const next = queue.shift();
      if (next) {
        next();
      } else if (active > 0) {
        active -= 1;
      }
    },
  };
}

async function waitForPaintReady(page) {
  await page.evaluate(async (timeoutMs) => {
    const bounded = (promise) => Promise.race([
      promise.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, timeoutMs)),
    ]);

    const fontsReady = document.fonts && document.fonts.ready ? bounded(document.fonts.ready) : Promise.resolve();
    const imagesReady = Promise.all(
      Array.from(document.images, (img) => {
        if (img.complete) {
          return typeof img.decode === 'function' ? bounded(img.decode()) : Promise.resolve();
        }
        return bounded(new Promise((resolve) => {
          img.addEventListener('load', () => {
            if (typeof img.decode === 'function') img.decode().catch(() => {}).finally(resolve);
            else resolve();
          }, { once: true });
          img.addEventListener('error', resolve, { once: true });
        }));
      }),
    );

    await Promise.all([fontsReady, imagesReady]);
    await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  }, PAINT_SETTLE_TIMEOUT_MS);
}

// The shared, guarded browser (sandbox on, all traffic through the egress
// guard). Tests make their own with createScreenshotRenderer.
const defaultBrowser = new GuardedBrowser();

/**
 * A renderScreenshot bound to one GuardedBrowser.
 * @param {GuardedBrowser} guardedBrowser
 * @param {{ checkOptions?: object, maxConcurrency?: number }} [options]
 */
export function createScreenshotRenderer(guardedBrowser, { checkOptions = {}, maxConcurrency } = {}) {
  const semaphore = createSemaphore(resolveMaxConcurrency(maxConcurrency));

  /**
   * Render a URL or HTML content and capture a screenshot
   * @param {Object} options - Render options
   * @param {string} [options.url] - URL to capture (http or https, public addresses only)
   * @param {string} [options.html] - HTML content to render
   * @param {number} [options.width=1280] - Viewport width
   * @param {number} [options.height=720] - Viewport height
   * @param {'png'|'jpeg'} [options.format='jpeg'] - Image format
   * @param {number} [options.quality=80] - JPEG quality (1-100, ignored for PNG)
   * @param {number} [options.scale=1] - Device scale factor (1 = 1x, 2 = Retina)
   * @returns {Promise<string>} Base64-encoded screenshot
   * @throws {UrlRefused} when the URL is not a public http(s) address
   */
  return async function renderScreenshot({ url, html, width = 1280, height = 720, format = 'jpeg', quality = 80, scale = 1 }) {
    const hasUrl = typeof url === 'string' && url.trim().length > 0;
    // Refused before a browser is touched; the egress proxy checks again, and
    // checks every subresource and redirect, when Chromium connects.
    if (hasUrl) await checkUrl(url.trim(), checkOptions);

    await semaphore.acquire();
    let context;
    try {
      context = await guardedBrowser.newContext({
        viewport: { width, height },
        deviceScaleFactor: scale,
      });

      const page = await context.newPage();
      if (hasUrl) {
        await page.goto(url.trim(), {
          waitUntil: 'load',
          timeout: 30000,
        });
      } else {
        await page.setContent(html, {
          waitUntil: 'load',
          timeout: 30000,
        });
      }

      await waitForPaintReady(page);

      // Capture screenshot
      const screenshotOpts = { type: format, fullPage: false };
      if (format === 'jpeg') {
        screenshotOpts.quality = quality;
      }
      const screenshot = await page.screenshot(screenshotOpts);

      // Convert to base64
      return screenshot.toString('base64');
    } finally {
      if (context) await context.close();
      semaphore.release();
    }
  };
}

export const renderScreenshot = createScreenshotRenderer(defaultBrowser);

/**
 * Close the browser instance (for graceful shutdown)
 */
export async function closeBrowser() {
  await defaultBrowser.close();
}
