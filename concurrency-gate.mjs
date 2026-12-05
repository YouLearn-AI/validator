/**
 * Shared bounded non-blocking concurrency gate with drain-before-reset support and env parsing
 * for multi-context Chromium services (export-renderer.mjs and layout-check.mjs).
 */

export const DEFAULT_SERVER_CONCURRENCY = 2;
export const MAX_SERVER_CONCURRENCY = 4;

/** Parse a positive-integer concurrency env var, clamping to max and falling back safely when unset or invalid. */
export function parseMaxConcurrency(raw, fallback = DEFAULT_SERVER_CONCURRENCY, {
  log = console, tag = 'VALIDATOR', max = MAX_SERVER_CONCURRENCY,
} = {}) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback;
  const text = String(raw).trim();
  if (/^[1-9]\d*$/.test(text)) {
    const parsed = Number.parseInt(text, 10);
    if (Number.isSafeInteger(parsed) && parsed >= 1) {
      if (parsed > max) {
        log.warn(`[${tag}] clamping max concurrency from ${parsed} to ${max}`);
        return max;
      }
      return parsed;
    }
  }
  log.warn(`[${tag}] ignoring invalid max concurrency; using default=${fallback}`);
  return fallback;
}

/** Non-blocking bounded slot gate that refuses new admissions while a shared-browser reset is draining. */
export function createConcurrencyGate(limit) {
  let active = 0;
  let resettingCount = 0;
  const drainWaiters = new Set();
  const notifyDrain = () => {
    for (const check of [...drainWaiters]) check();
  };
  return {
    tryAcquire() {
      if (resettingCount > 0 || active >= limit) return false;
      active += 1;
      return true;
    },
    release() {
      if (active > 0) active -= 1;
      notifyDrain();
    },
    async beginReset(waitMs) {
      resettingCount += 1;
      notifyDrain();
      if (active <= resettingCount) return;
      await new Promise((resolve) => {
        let timer;
        const done = () => {
          if (active > resettingCount) return;
          clearTimeout(timer);
          drainWaiters.delete(done);
          resolve();
        };
        timer = setTimeout(() => {
          drainWaiters.delete(done);
          resolve();
        }, Math.max(0, waitMs));
        drainWaiters.add(done);
      });
    },
    endReset() {
      if (resettingCount > 0) resettingCount -= 1;
      notifyDrain();
    },
    get active() {
      return active;
    },
  };
}
