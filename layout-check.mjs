// The layout check for a generated interactive (ops I-610, plan 012 in the youlearn hub).
//
// After the model writes an interactive, the backend sends its HTML here. The page is mounted the way the web app's
// modal shows it (a sandboxed srcdoc iframe in a dialog of 95vw x 95vh under a 52 px header), at a phone width (390,
// 2x, touch) and a desktop width (1280), both at once in two browser contexts. Text is measured, not judged by a
// vision model (round 3: DOM measurement found 16 of 22 human-marked defects on 8 pages and agreed on 8 of 8 pages):
//   overlap  - two pieces of text overlap (HTML, SVG <text>, and canvas fillText/strokeText, hooked before the page's
//              scripts)
//   cut      - text runs past the edge of its canvas, its SVG, a clipping (overflow hidden) box, or the screen
//   crossed  - canvas text drawn over strokes or edges, or SVG text crossed by another shape's stroke
//   covered  - canvas text painted over later, or SVG text under a shape drawn after it
//   wide     - the page is wider than the screen
// The page is measured 2.5, 4.5 and 6.5 s after its frame's load event; a finding counts when seen in 2 of the 3
// samples (a page-too-wide finding always counts). Use the first control as the clip renderer does (pickControl,
// video-renderer.mjs) and watch for errors for 2 s. Then check for swallowed tags and try up to two dropdowns
// if time remains. The answer: up to 20 findings in priority order, errors as fingerprints
// per width and phase, each width's screenshot with its findings boxed and numbered, and timings.
//
// The page runs in the GuardedBrowser (guarded-browser.mjs): the sandbox on and every request through the egress
// guard. Everything a page frame returns to Node is the page's own and may be forged (a page can replace the
// built-ins the measurement uses), so only checked types, clamped numbers and shortened strings pass. Logs carry
// codes, counts and times only: an error's message and the page's text go to the caller in the answer and never
// into a log line. One check at a time per instance; a hard deadline ends a check that runs too long.

import { createHash } from 'node:crypto';
import {
  createConcurrencyGate, DEFAULT_SERVER_CONCURRENCY, MAX_SERVER_CONCURRENCY, parseMaxConcurrency,
} from './concurrency-gate.mjs';
import { errorCode } from './request-errors.mjs';
import { AVOID, PREFER, pickControl, sanitizeTarget } from './video-renderer.mjs';

export const DEFAULT_CHECK_SERVER_CONCURRENCY = DEFAULT_SERVER_CONCURRENCY;
export const MAX_CHECK_SERVER_CONCURRENCY = MAX_SERVER_CONCURRENCY;

export const CHECK_DEFAULTS = Object.freeze({
  widths: Object.freeze([390, 1280]),
  minWidth: 320,
  maxWidth: 1920,
  // Under this width the page is opened as on a phone: 844 px tall, 2 device pixels per CSS pixel, touch.
  phoneBelow: 768,
  // Sample moments after the frame's load event. Round 3's checker and the round-4 spike used these three; samples
  // ending at 4.5 s flagged a heart animation people judged clean (15 of 16 pages agreed instead of 16 of 16).
  samplesMs: Object.freeze([2500, 4500, 6500]),
  minSeen: 2,
  // A frame that has not fired its load event by then makes the answer "inconclusive" (the page ships as written).
  loadTimeoutMs: 8000,
  // After the control is used, how long script errors are still counted (the clip renderer films 3.6 s after its use);
  // less when the deadline less answerReserveMs comes first.
  controlWatchMs: 2000,
  // A slider is moved this many steps with the arrow key after it is clicked.
  rangeSteps: 3,
  // The whole check; past it the answer is "timed_out". Load (8 s) + samples (6.5 s) + control (2 s) fits.
  deadlineMs: 20_000,
  // Closing the contexts after a check, before Chromium is reset when that stalls.
  teardownMs: 5000,
  maxFindings: 20,
  // Distinct page errors kept per width and phase (load, control): an error that varies every frame can't crowd out
  // the control's, and one width can't crowd out the other.
  maxErrorsPerPhase: 5,
  // One step that runs page code (a measurement, the control's click, the screenshot): past it the page frame is
  // asked a trivial evaluate, for up to hangConfirmMs more. A page that answers is slow, not stopped: the step's own
  // answer is used if it comes within lateStepGraceMs of that, else the step is skipped, and the check goes on. A
  // page that does not answer counts as hung (a script error "Hang" in that phase), and the width ends with what it
  // has. On Cloud Run, the screenshot of a three.js page did not come in 8 s while its frame answered at once; with
  // no confirmation it was called hung (I-610, 2026-10-24).
  stepTimeoutMs: 3000,
  // Cut to what the deadline leaves less answerReserveMs, so a check with a hang still answers before its deadline.
  // A window cut under minHangConfirmMs calls nothing hung: the check answers "timed_out", as past its deadline.
  hangConfirmMs: 5000,
  minHangConfirmMs: 1000,
  answerReserveMs: 1000,
  // A measurement or control pick answers before the trivial evaluate (the frame runs them in turn); a screenshot or a
  // click does not go through that queue, so it gets this much longer once the page has answered.
  lateStepGraceMs: 500,
  shotQuality: 70,
  maxConcurrency: 1,
  earlyExitSettled: true,
});

/** Parse a positive-integer concurrency env var for check-server, clamping to max and falling back safely when invalid. */
export function parseCheckMaxConcurrency(raw, fallback = DEFAULT_CHECK_SERVER_CONCURRENCY, {
  log = console, max = MAX_CHECK_SERVER_CONCURRENCY,
} = {}) {
  return parseMaxConcurrency(raw, fallback, { log, tag: 'CHECK_LAYOUT', max });
}

// Finding types in the order they are sent and numbered: what students notice first.
export const FINDING_TYPES = Object.freeze(['overlap', 'cut', 'wide', 'covered', 'crossed']);
const TYPE_RANK = new Map(FINDING_TYPES.map((t, i) => [t, i]));
const MAX_SAMPLE_FINDINGS = 200;
const TEXT_MAX = 120;
const MESSAGE_MAX = 200;
const BOX_LIMIT = 100_000;

export class CheckBusy extends Error {
  constructor() {
    super('A check is already running on this instance');
    this.name = 'CheckBusy';
  }
}

/** A check that failed, named by stage and an allowlisted code only (a Playwright error quotes page text). */
export class CheckFailed extends Error {
  constructor(stage, code) {
    super(`Check failed at ${stage} (${code})`);
    this.name = 'CheckFailed';
    this.stage = stage;
    this.code = code;
  }
}

class CheckTimeout extends Error {
  constructor() {
    super('Check passed its deadline');
    this.name = 'CheckTimeout';
  }
}

class StepTimeout extends Error {}

// What a page step answers when the page did not answer in time (HUNG), or answered the trivial evaluate but not
// the step itself in time (SKIPPED: alive, nothing to use from that step).
const HUNG = Symbol('hung');
const SKIPPED = Symbol('skipped');
const HANG_MESSAGES = {
  load: 'The page stopped responding while it was measured (a script that never returns)',
  control: 'The page stopped responding after a button, slider, diagram or menu was used (a handler that never returns)',
};

// `promise`, or a StepTimeout after `ms`.
function within(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new StepTimeout(`step over ${ms} ms`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * How a step that runs page code ended. Past stepTimeoutMs, the step and `probe()` race for up to hangConfirmMs, or
 * until `until` (a Date.now() time) if that is sooner:
 * - 'done' { value, late }: the step answered, in time or late (a step's own error is thrown instead);
 * - 'skipped': the page answered `probe()` but the step had not come lateStepGraceMs later;
 * - 'hung': neither answered within a window of at least minHangConfirmMs;
 * - 'unconfirmed': neither answered, but `until` left a shorter window: too short to call the page hung.
 * Every wait ends by `until`: a step that starts late is 'unconfirmed' or 'skipped' at `until`, not past it.
 * @param {Promise} promise the step
 * @param {() => Promise} probe a trivial evaluate in the page frame; a rejection counts as an answer (not a loop)
 */
export async function settleStep(promise, probe, {
  stepTimeoutMs, hangConfirmMs, minHangConfirmMs = 0, lateStepGraceMs, until = Infinity,
}) {
  const left = () => Math.max(0, until - Date.now());
  try {
    return { outcome: 'done', value: await within(promise, Math.min(stepTimeoutMs, left())), late: false };
  } catch (error) {
    if (!(error instanceof StepTimeout)) throw error;
  }
  const confirmMs = Math.min(hangConfirmMs, left());
  const step = promise.then((value) => ({ value }), (error) => ({ error }));
  const probed = Promise.resolve().then(probe).then(() => null, () => null);
  const first = await within(Promise.race([step, probed]), confirmMs).catch(() => undefined);
  if (first === undefined) return { outcome: confirmMs >= minHangConfirmMs ? 'hung' : 'unconfirmed' };
  if (first !== null) {
    if ('error' in first) throw first.error;
    return { outcome: 'done', value: first.value, late: true };
  }
  try {
    return { outcome: 'done', value: await within(promise, Math.min(lateStepGraceMs, left())), late: true };
  } catch (error) {
    if (error instanceof StepTimeout) return { outcome: 'skipped' };
    throw error;
  }
}

// Resolves at `at` (a Date.now() time), or rejects with CheckTimeout when the check is stopped first.
function waitUntil(at, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new CheckTimeout());
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new CheckTimeout());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, Math.max(0, at - Date.now()));
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** The browser context settings for a width: a phone under phoneBelow, else a desktop. */
export function profileFor(width, o = CHECK_DEFAULTS) {
  if (width < o.phoneBelow) {
    return { viewport: { width, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
  }
  return { viewport: { width, height: 800 }, deviceScaleFactor: 1, isMobile: false, hasTouch: false };
}

/** The widths a request asked for, checked: 1 or 2 distinct integers in [minWidth, maxWidth]; else null. */
export function parseWidths(raw, o = CHECK_DEFAULTS) {
  if (raw === undefined) return [...o.widths];
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) return null;
  if (!raw.every((w) => Number.isInteger(w) && w >= o.minWidth && w <= o.maxWidth)) return null;
  return new Set(raw).size === raw.length ? [...raw] : null;
}

// The host page: the web modal's dialog, the page's iframe (sandbox allow-scripts, as interactive-ui-modal.tsx
// mounts it), and an overlay for the numbered boxes on the screenshot. The iframe's opaque origin can't reach it.
const HOST = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>html,body{margin:0;height:100%;background:rgba(0,0,0,.8);font-family:-apple-system,system-ui,sans-serif}
.dlg{position:fixed;left:50%;top:50%;transform:translate(-50%,-50%);width:100%;height:100%;max-width:95vw;max-height:95vh;border-radius:12px;overflow:hidden;background:#fff;display:flex;flex-direction:column}
.hdr{flex-shrink:0;background:#f5f5f5;padding:12px 16px;height:28px}.body{flex:1;min-height:0;background:#fff}iframe{display:block;height:100%;width:100%;border:0}
#ov{position:fixed;inset:0;pointer-events:none;z-index:9}</style></head>
<body><div class="dlg"><div class="hdr"></div><div class="body"><iframe id="f" sandbox="allow-scripts"></iframe></div></div><div id="ov"></div></body></html>`;

// Runs in the host page: puts the page into the iframe and resolves on the frame's load event.
function mountPage(html) {
  return new Promise((resolve) => {
    const frame = document.getElementById('f');
    frame.addEventListener('load', () => resolve(), { once: true });
    frame.srcdoc = html;
  });
}

// Runs in the host page: draws each finding's box and number over the iframe (boxes in frame CSS px).
function drawBoxes({ boxes, left, top }) {
  const overlay = document.getElementById('ov');
  overlay.textContent = '';
  for (const { n, box } of boxes) {
    const mark = document.createElement('div');
    mark.style.cssText = `position:absolute;box-sizing:border-box;border:2px solid #e60000;left:${left + box[0] - 2}px;`
      + `top:${top + box[1] - 2}px;width:${box[2] - box[0] + 4}px;height:${box[3] - box[1] + 4}px`;
    const tag = document.createElement('span');
    tag.textContent = String(n);
    tag.style.cssText = `position:absolute;left:-2px;${box[1] < 16 ? 'top:0' : 'top:-16px'};background:#e60000;`
      + 'color:#fff;font:bold 12px/14px Arial,sans-serif;padding:0 3px';
    mark.appendChild(tag);
    overlay.appendChild(mark);
  }
}

// Runs in every frame before the page's scripts. Records each canvas text draw with its box in canvas pixels, the
// edge density of the pixels under it (before drawing) and a copy of its pixels just after drawing. A full-canvas
// clearRect/fillRect or a width/height reset forgets that canvas's earlier texts, so the list is what is on screen.
const HOOK = () => {
  if (window.__lc || window === window.top) return;
  const LC = (window.__lc = {
    texts: [], seq: 0, ops: 0, domMut: 0, observerActive: false,
    pendingTimers: new Set(), pendingIntervals: new Set(), untrackedTimer: false,
    ids: new WeakMap(), n: 0, tainted: false,
  });
  const origSetTimeout = window.setTimeout;
  const origClearTimeout = window.clearTimeout;
  const origSetInterval = window.setInterval;
  const origClearInterval = window.clearInterval;
  window.setTimeout = function (fn, delay, ...args) {
    if (typeof fn !== "function") {
      LC.untrackedTimer = true;
      return origSetTimeout.call(window, fn, delay, ...args);
    }
    let id;
    const wrapped = function (...cbArgs) {
      LC.pendingTimers.delete(id);
      return fn.apply(this, cbArgs);
    };
    id = origSetTimeout.call(window, wrapped, delay, ...args);
    LC.pendingTimers.add(id);
    return id;
  };
  window.clearTimeout = function (id) {
    LC.pendingTimers.delete(Number(id));
    return origClearTimeout.call(window, id);
  };
  window.setInterval = function (fn, delay, ...args) {
    const id = origSetInterval.call(window, fn, delay, ...args);
    LC.pendingIntervals.add(id);
    return id;
  };
  window.clearInterval = function (id) {
    LC.pendingIntervals.delete(Number(id));
    return origClearInterval.call(window, id);
  };
  const MO = typeof MutationObserver === "function" ? MutationObserver : null;
  const startObserver = () => {
    if (LC.observerActive || !MO || !document.documentElement) return;
    try {
      const observer = new MO(() => { LC.domMut += 1; });
      observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
      LC.observerActive = true;
      document.removeEventListener("readystatechange", startObserver);
    } catch {}
  };
  if (document.documentElement) startObserver();
  else {
    document.addEventListener("readystatechange", startObserver);
    document.addEventListener("DOMContentLoaded", startObserver, { once: true });
  }
  for (const Ctor of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    if (!Ctor || !Ctor.prototype) continue;
    for (const k of ["drawArrays", "drawElements"]) {
      const orig = Ctor.prototype[k];
      if (typeof orig === "function") {
        Ctor.prototype[k] = function () {
          LC.ops += 1;
          return orig.apply(this, arguments);
        };
      }
    }
  }
  const P = CanvasRenderingContext2D.prototype;
  const cid = (cv) => { if (!LC.ids.has(cv)) LC.ids.set(cv, ++LC.n); return LC.ids.get(cv); };
  const forget = (cv) => { const id = cid(cv); LC.texts = LC.texts.filter((t) => t.canvas !== id); };
  const edgeFrac = (img, w, h) => {
    if (w < 3 || h < 3) return 0;
    const d = img.data, L = new Float32Array(w * h);
    for (let i = 0; i < w * h; i++) { const a = d[i * 4 + 3] / 255; L[i] = a * (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) + (1 - a) * 255; }
    let e = 0;
    for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) { const i = y * w + x; if (Math.abs(L[i + 1] - L[i]) + Math.abs(L[i + w] - L[i]) > 60) e++; }
    return e / ((w - 1) * (h - 1));
  };
  const box = (ctx, text, x, y, maxW) => {
    const m = ctx.measureText(text);
    let l = x - m.actualBoundingBoxLeft, r = x + m.actualBoundingBoxRight;
    if (maxW !== undefined && m.width > maxW && m.width > 0) { const s = maxW / m.width; l = x - m.actualBoundingBoxLeft * s; r = x + m.actualBoundingBoxRight * s; }
    const t = y - m.actualBoundingBoxAscent, b = y + m.actualBoundingBoxDescent;
    const T = ctx.getTransform();
    const pts = [[l, t], [r, t], [l, b], [r, b]].map(([px, py]) => [T.a * px + T.c * py + T.e, T.b * px + T.d * py + T.f]);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  };
  const read = (ctx, bx) => {
    const cv = ctx.canvas, x0 = Math.max(0, Math.floor(bx[0])), y0 = Math.max(0, Math.floor(bx[1]));
    const x1 = Math.min(cv.width, Math.ceil(bx[2])), y1 = Math.min(cv.height, Math.ceil(bx[3]));
    if (x1 - x0 < 2 || y1 - y0 < 2 || LC.tainted) return null;
    try { return { img: ctx.getImageData(x0, y0, x1 - x0, y1 - y0), x0, y0, w: x1 - x0, h: y1 - y0 }; } catch { LC.tainted = true; return null; }
  };
  for (const k of ["stroke", "fill", "drawImage", "putImageData"]) {
    const orig = P[k];
    if (typeof orig === "function") {
      P[k] = function () {
        LC.ops += 1;
        return orig.apply(this, arguments);
      };
    }
  }
  for (const k of ["fillText", "strokeText"]) {
    const orig = P[k];
    P[k] = function (text, x, y, maxW) {
      LC.ops += 1;
      const s = String(text);
      if (!s.trim() || !this.canvas || !(this.canvas instanceof HTMLCanvasElement)) return orig.apply(this, arguments);
      let bx = null, under = null;
      try { bx = box(this, s, x, y, maxW); const r = read(this, bx); if (r) under = edgeFrac(r.img, r.w, r.h); } catch {}
      const out = orig.apply(this, arguments);
      if (bx) {
        const id = cid(this.canvas);
        // replace an earlier draw of the same text at the same spot (static labels redrawn each frame)
        LC.texts = LC.texts.filter((t) => !(t.canvas === id && t.full === s && Math.abs(t.box[0] - bx[0]) < 0.5 && Math.abs(t.box[1] - bx[1]) < 0.5));
        const after = read(this, bx);
        LC.texts.push({ seq: ++LC.seq, canvas: id, full: s, text: s.slice(0, 60), font: this.font, box: bx, under, after, ctx: this });
        if (LC.texts.length > 400) LC.texts.splice(0, LC.texts.length - 400);
      }
      return out;
    };
  }
  const full = (ctx, x, y, w, h) => {
    const T = ctx.getTransform(), cv = ctx.canvas;
    const x0 = T.a * x + T.e, y0 = T.d * y + T.f, x1 = T.a * (x + w) + T.e, y1 = T.d * (y + h) + T.f;
    return Math.abs(x1 - x0) * Math.abs(y1 - y0) >= 0.9 * cv.width * cv.height;
  };
  const cr = P.clearRect; P.clearRect = function (x, y, w, h) { LC.ops += 1; if (this.canvas instanceof HTMLCanvasElement && full(this, x, y, w, h)) forget(this.canvas); return cr.apply(this, arguments); };
  const fr = P.fillRect; P.fillRect = function (x, y, w, h) { LC.ops += 1; if (this.canvas instanceof HTMLCanvasElement && full(this, x, y, w, h)) forget(this.canvas); return fr.apply(this, arguments); };
  for (const dim of ["width", "height"]) {
    const d = Object.getOwnPropertyDescriptor(HTMLCanvasElement.prototype, dim);
    Object.defineProperty(HTMLCanvasElement.prototype, dim, { get: d.get, set(v) { LC.ops += 1; forget(this); d.set.call(this, v); }, configurable: true });
  }
};

// Runs inside the page frame at a sample moment; returns findings in frame CSS px.
function measure() {
  const W = document.documentElement.clientWidth, H = innerHeight;
  const out = [];
  const short = (s) => s.replace(/\s+/g, " ").trim().slice(0, 50);
  const desc = (el) => { if (!el) return "?"; let s = el.tagName.toLowerCase(); if (el.id) s += "#" + el.id; else if (el.classList && el.classList.length) s += "." + [...el.classList].slice(0, 2).join("."); return s; };
  const visible = (el) => { for (let e = el; e && e.nodeType === 1; e = e.parentElement) { const cs = getComputedStyle(e); if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) < 0.15) return false; if (cs.clipPath && /inset\((50|100)%/.test(cs.clipPath)) return false; if (cs.position === "absolute" && cs.clip && cs.clip.startsWith("rect(0")) return false; } return true; };
  // clip rect of a label: the intersection of its own element (a text's container clips it too; a canvas's own box is
  // the canvas-edge check) and its ancestors with overflow other than visible, and any ancestor <svg>. Overflow does
  // not apply to inline HTML boxes, so they never clip; an <svg> clips to its viewport however it is displayed.
  const clips = new Map();
  const clipOf = (el, self) => {
    const memo = `${self}`;
    if (!clips.has(el)) clips.set(el, {});
    const cached = clips.get(el);
    if (cached[memo]) return cached[memo];
    let c = { l: -1e9, t: -1e9, r: 1e9, b: 1e9, by: null };
    for (let e = self ? el : el.parentElement; e && e !== document.documentElement; e = e.parentElement) {
      const cs = getComputedStyle(e);
      const isSvgRoot = e.tagName.toLowerCase() === "svg" && cs.overflow !== "visible";
      // an <svg> clips to its viewport even when displayed inline
      if (!isSvgRoot && cs.display === "inline") continue;
      const clips = isSvgRoot || ["hidden", "clip"].includes(cs.overflowX) || ["hidden", "clip"].includes(cs.overflowY);
      if (!clips) continue;
      const r = e.getBoundingClientRect();
      const nc = { l: Math.max(c.l, r.left), t: Math.max(c.t, r.top), r: Math.min(c.r, r.right), b: Math.min(c.b, r.bottom) };
      if (nc.r - nc.l < c.r - c.l || nc.b - nc.t < c.b - c.t) nc.by = desc(e); else nc.by = c.by;
      c = nc;
    }
    cached[memo] = c;
    return c;
  };
  const labels = [];
  // HTML and SVG text: one box per line fragment
  const walker = document.createTreeWalker(document.body || document.documentElement, NodeFilter.SHOW_TEXT);
  let n;
  while ((n = walker.nextNode())) {
    const t = n.data.trim(); if (!t || (t.match(/[\p{L}\p{N}]/gu) || []).length < 2) continue;
    const el = n.parentElement; if (!el || ["SCRIPT", "STYLE", "TITLE", "OPTION", "NOSCRIPT"].includes(el.tagName) || !visible(el)) continue;
    if (el.closest(".katex-mathml, .MathJax, mjx-assistive-mml")) continue;
    const rg = document.createRange(); rg.selectNodeContents(n);
    for (const r of rg.getClientRects()) {
      if (r.width < 2 || r.height < 2) continue;
      // the line box is taller than the ink: keep the band from 20% to 85% of its height (caps and x-height)
      labels.push({ kind: el instanceof SVGElement ? "svg" : "html", text: short(t), el, box: [r.left, r.top + 0.2 * r.height, r.right, r.bottom - 0.15 * r.height] });
    }
  }
  // canvas text from the hook, mapped to CSS px
  const LC = window.__lc;
  const canvases = [...document.querySelectorAll("canvas")];
  const cvById = new Map();
  if (LC) for (const cv of canvases) if (LC.ids.has(cv)) cvById.set(LC.ids.get(cv), cv);
  const changed = (a, b) => { // fraction of text pixels in `a` that differ now in `b`
    if (!a || !b || a.data.length !== b.data.length) return 0;
    let n = 0, ch = 0; for (let i = 0; i < a.data.length; i += 4) { n++; if (Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) + Math.abs(a.data[i + 3] - b.data[i + 3]) > 80) ch++; }
    return n ? ch / n : 0;
  };
  if (LC) for (const t of LC.texts) {
    if ((t.text.match(/[\p{L}\p{N}]/gu) || []).length < 2) continue; // particle glyphs (+, -, dots) and single letters
    const cv = cvById.get(t.canvas); if (!cv || !cv.isConnected || !visible(cv)) continue;
    const r = cv.getBoundingClientRect(); if (r.width < 4 || !cv.width) continue;
    const sx = r.width / cv.width, sy = r.height / cv.height;
    const b = [r.left + t.box[0] * sx, r.top + t.box[1] * sy, r.left + t.box[2] * sx, r.top + t.box[3] * sy];
    let cov = 0;
    if (t.after) { try { const now = t.ctx.getImageData(t.after.x0, t.after.y0, t.after.w, t.after.h); cov = changed(t.after.img, now); } catch {} }
    const cutBy = [];
    if (t.box[0] < -1 || t.box[2] > cv.width + 1 || t.box[1] < -1 || t.box[3] > cv.height + 1) cutBy.push("the canvas edge");
    labels.push({ kind: "canvas", text: short(t.text), el: cv, cvbox: true, box: b, under: t.under, covered: cov, cutBy, seq: t.seq });
  }
  // the part of each label that can be seen: its box inside its clip rect and the screen's width (null: none)
  for (const L of labels) {
    const c = clipOf(L.el, L.kind !== "canvas");
    const v = [Math.max(L.box[0], c.l, 0), Math.max(L.box[1], c.t), Math.min(L.box[2], c.r, W), Math.min(L.box[3], c.b)];
    if (L.kind === "canvas") {
      // a canvas shows only its bitmap: text drawn past it is not painted
      const r = L.el.getBoundingClientRect();
      v[0] = Math.max(v[0], r.left); v[1] = Math.max(v[1], r.top); v[2] = Math.min(v[2], r.right); v[3] = Math.min(v[3], r.bottom);
    }
    L.vis = v[2] - v[0] > 1 && v[3] - v[1] > 1 ? v : null;
  }
  // cut text
  for (const L of labels) {
    const [l, t, r, b] = L.box;
    if (L.kind === "canvas" && L.cutBy.length) {
      // drawn wholly past the canvas: not shown at all, as text scrolled out of a clipping box
      if (L.vis) out.push({ type: "cut", where: L.cutBy[0], text: L.text, kind: L.kind, box: L.box });
      continue;
    }
    const c = clipOf(L.el, L.kind !== "canvas");
    const vis = { l: Math.max(c.l, 0), r: Math.min(c.r, W), t: c.t, b: c.b };
    const outX = Math.max(0, vis.l - l) + Math.max(0, r - vis.r), outY = Math.max(0, c.t - t) + Math.max(0, b - c.b);
    if (b < c.t || t > c.b || r < vis.l || l > vis.r) continue; // fully hidden (scrolled away in a clipped box): not a visible defect
    if (outX > 2 || outY > 3) out.push({ type: "cut", where: (r > W || l < 0) && !(c.r < W && c.l > 0) ? "the screen edge" : (c.by || "a clipping box"), text: L.text, kind: L.kind, box: L.box, by_px: Math.round(Math.max(outX, outY)) });
  }
  // overlaps between texts from different elements / draw calls
  const area = (b) => Math.max(0, b[2] - b[0]) * Math.max(0, b[3] - b[1]);
  for (let i = 0; i < labels.length; i++) for (let j = i + 1; j < labels.length; j++) {
    const a = labels[i], b = labels[j];
    if (a.el === b.el && a.kind !== "canvas") continue;
    if (a.kind === "canvas" && b.kind === "canvas" && a.seq === b.seq) continue;
    if (a.kind !== "canvas" && b.kind !== "canvas" && (a.el.contains(b.el) || b.el.contains(a.el))) continue;
    // the parts that can be seen: text clipped away by an overflow box is not painted where its box says
    const av = a.vis, bv = b.vis;
    if (!av || !bv) continue;
    const ix = Math.min(av[2], bv[2]) - Math.max(av[0], bv[0]), iy = Math.min(av[3], bv[3]) - Math.max(av[1], bv[1]);
    if (ix <= 1 || iy <= 2) continue;
    const frac = (ix * iy) / Math.max(1, Math.min(area(av), area(bv)));
    if (frac > 0.15) out.push({ type: "overlap", text: `${a.text} | ${b.text}`, kind: `${a.kind}+${b.kind}`, box: [Math.min(av[0], bv[0]), Math.min(av[1], bv[1]), Math.max(av[2], bv[2]), Math.max(av[3], bv[3])], frac: +frac.toFixed(2) });
  }
  // canvas text crossed by drawing under it, or covered by drawing after it
  for (const L of labels.filter((x) => x.kind === "canvas" && x.vis)) {
    if (L.covered > 0.25) out.push({ type: "covered", text: L.text, kind: "canvas", box: L.box, frac: +L.covered.toFixed(2), note: "painted over after the text was drawn" });
    else if (L.under != null && L.under > 0.06) out.push({ type: "crossed", text: L.text, kind: "canvas", box: L.box, frac: +L.under.toFixed(2), note: "drawn over lines or shape edges" });
  }
  // HTML text over a canvas: edge density of the canvas pixels under it
  for (const L of labels.filter((x) => x.kind === "html" && x.vis)) {
    const [l, t, r, b] = L.box, cx = (l + r) / 2, cy = (t + b) / 2;
    for (const cv of canvases) {
      const cr = cv.getBoundingClientRect();
      if (cx < cr.left || cx > cr.right || cy < cr.top || cy > cr.bottom || !cv.width) continue;
      if (L.el.compareDocumentPosition(cv) & Node.DOCUMENT_POSITION_FOLLOWING && getComputedStyle(cv).position === "static") continue;
      try {
        const ctx = cv.getContext("2d"); if (!ctx) continue;
        const sx = cv.width / cr.width, sy = cv.height / cr.height;
        const x0 = Math.max(0, Math.floor((l - cr.left) * sx)), y0 = Math.max(0, Math.floor((t - cr.top) * sy));
        const w = Math.min(cv.width - x0, Math.ceil((r - l) * sx)), h = Math.min(cv.height - y0, Math.ceil((b - t) * sy));
        if (w < 3 || h < 3) continue;
        const img = ctx.getImageData(x0, y0, w, h), d = img.data, Lm = new Float32Array(w * h);
        for (let i = 0; i < w * h; i++) { const a = d[i * 4 + 3] / 255; Lm[i] = a * (0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]) + (1 - a) * 255; }
        let e = 0; for (let y = 0; y < h - 1; y++) for (let x = 0; x < w - 1; x++) { const i = y * w + x; if (Math.abs(Lm[i + 1] - Lm[i]) + Math.abs(Lm[i + w] - Lm[i]) > 60) e++; }
        const f = e / ((w - 1) * (h - 1));
        if (f > 0.06) out.push({ type: "crossed", text: L.text, kind: "html-over-canvas", box: L.box, frac: +f.toFixed(2), note: "sits on lines or shape edges of the canvas drawing" });
      } catch {}
    }
  }
  // SVG text crossed by strokes or partly covered by fills of other shapes in the same <svg>
  for (const L of labels.filter((x) => x.kind === "svg" && x.vis)) {
    const svg = L.el.ownerSVGElement || L.el.closest("svg"); if (!svg) continue;
    const [l, t, r, b] = L.box; const pts = [];
    for (let i = 1; i <= 7; i++) for (let j = 1; j <= 3; j++) pts.push([l + (r - l) * i / 8, t + (b - t) * j / 4]);
    const textEl = L.el.closest("text") || L.el;
    let worst = null;
    for (const g of svg.querySelectorAll("path,line,polyline,polygon,rect,circle,ellipse")) {
      if (g.closest("defs,clipPath,mask,marker,pattern,symbol") || !visible(g) || textEl.contains(g) || g.contains(textEl)) continue;
      const cs = getComputedStyle(g);
      const gr = g.getBoundingClientRect(); if (gr.right < l || gr.left > r || gr.bottom < t || gr.top > b) continue;
      const M = g.getScreenCTM(); if (!M) continue; const inv = M.inverse();
      const hasStroke = cs.stroke !== "none" && parseFloat(cs.strokeWidth) > 0 && parseFloat(cs.strokeOpacity) > 0.2;
      const hasFill = cs.fill !== "none" && parseFloat(cs.fillOpacity) > 0.35 && parseFloat(cs.opacity) > 0.35;
      let inStroke = 0, inFill = 0;
      for (const [x, y] of pts) {
        const p = new DOMPoint(x, y).matrixTransform(inv);
        try { if (hasStroke && g.isPointInStroke(p)) inStroke++; if (hasFill && g.isPointInFill(p)) inFill++; } catch {}
      }
      const after = textEl.compareDocumentPosition(g) & Node.DOCUMENT_POSITION_FOLLOWING;
      let kind = null;
      if (inStroke >= 2) kind = "crossed";
      else if (hasFill && inFill > 2 && inFill < pts.length - 2) kind = after ? "covered" : "crossed";
      else if (hasFill && after && inFill >= pts.length - 2) kind = "covered";
      if (kind && (!worst || inStroke + inFill > worst.n)) worst = { kind, n: inStroke + inFill, by: desc(g) };
    }
    if (worst) out.push({ type: worst.kind, text: L.text, kind: "svg", box: L.box, note: worst.kind === "covered" ? `under ${worst.by}` : `crossed by ${worst.by}` });
  }
  // page wider than the screen
  const sw = Math.max(document.documentElement.scrollWidth, document.body ? document.body.scrollWidth : 0);
  if (sw > W + 1) {
    const wide = [...document.body.querySelectorAll("*")].filter((e) => { const r = e.getBoundingClientRect(); return r.right > W + 1 && r.width > 0 && visible(e); })
      .filter((e, _, all) => !all.some((o) => o !== e && o.contains(e))).slice(0, 4).map((e) => `${desc(e)} (${Math.round(e.getBoundingClientRect().width)} px wide, right edge at ${Math.round(e.getBoundingClientRect().right)})`);
    out.push({ type: "wide", text: `page is ${sw - W} px wider than the screen`, kind: "page", box: [W, 0, sw, H], note: wide.join("; ") });
  }
  let runningAnims = -1;
  try {
    runningAnims = typeof document.getAnimations === "function"
      ? document.getAnimations().filter((a) => a.playState === "running").length
      : -1;
  } catch {}
  const fontsLoaded = Boolean(document.fonts && document.fonts.status === "loaded");
  const pendingTimers = LC
    ? (LC.untrackedTimer ? 1 : LC.pendingTimers.size + LC.pendingIntervals.size)
    : -1;
  return {
    W,
    H,
    scrollW: sw,
    labels: labels.length,
    canvasTexts: labels.filter((x) => x.kind === "canvas").length,
    tainted: !!(LC && LC.tainted),
    domMut: LC ? LC.domMut : -1,
    canvasOps: LC ? LC.ops : -1,
    observerActive: !!(LC && LC.observerActive),
    runningAnims,
    pendingTimers,
    fontsLoaded,
    findings: out,
  };
}

// Chromium can recover a missing quote without a script error. A swallowed tag can
// leave a quote in an attribute name, or a new "name=value" pair if it ate an assignment.
function swallowedTags(html) {
  const found = [];
  const hasMenus = !!document.querySelector('select');
  // An opening tag with a quote still open at EOF never reaches the live DOM.
  // Close either quote in a detached template only. Its scripts never run and the
  // marker becomes an attribute only when the parser was still inside a tag.
  const roots = [document];
  try {
    const template = document.createElement('template');
    // Keep character references literal so escaped examples cannot resemble tag
    // boundaries, even when the actual swallowed text contains other entities.
    template.innerHTML = html.replaceAll('&', '&amp;') + `"' data-check-eof="">`;
    roots.push(template.content);
  } catch { /* The live DOM still works if the page restricts HTML assignment. */ }
  for (const root of roots) {
    for (const el of root.querySelectorAll('*')) {
      const names = el.getAttributeNames();
      if (names.length < 2) continue;
      const eof = root !== document ? names.indexOf('data-check-eof') : -1;
      // The spare single quote becomes a bare attribute for a double-quoted value.
      // Earlier attributes may contain valid literal markup such as a tooltip.
      const unfinished = eof > 0 ? names[eof - (names[eof - 1] === "'" ? 2 : 1)] : null;
      for (const name of unfinished ? [unfinished] : names) {
        const value = el.getAttribute(name) || '';
        const end = value.indexOf('>');
        if (end < 0 || !/<\/?[a-z]/i.test(value.slice(end + 1))) continue;
        const strayName = names.some((n) => /["'<]/.test(n));
        // Two adjacent missing quotes can leave only a bare name after a tag
        // ending in an unfinished assignment, e.g. <section class="a><div id="b>.
        const assignment = /<[a-z][^<>]*\s[\w:-]+=\s*$/i.test(value.slice(end + 1))
          // Fragments omit html/head/body. In the live DOM require literal source
          // evidence as well, since the browser has already decoded entities.
          && (root !== document || html.includes(value))
          && names.some((n) => n !== name && (!el.getAttribute(n) || /["']$/.test(el.getAttribute(n))));
        if (!strayName && !assignment && !unfinished) continue;
        const tag = el.localName;
        const prefix = end <= 32 ? value.slice(0, end) : null;
        if (!found.some((f) => f.tag === tag && f.name === name && f.prefix === prefix)) {
          found.push({ tag, name, prefix });
          if (found.length === 3) return { found, hasMenus };
        }
        break;
      }
    }
  }
  return { found, hasMenus };
}

// All missing-quote locations share one fingerprint per width: correcting one can expose
// the next tag, which is still the same parse failure. Hints are for the repair model only.
function markupError(raw, html, empty) {
  const identifier = (s) => typeof s === 'string' && /^[a-z][a-z0-9:_-]{0,39}$/i.test(s);
  const hints = [];
  for (const item of Array.isArray(raw) ? raw.slice(0, 3) : []) {
    if (!identifier(item?.tag) || !identifier(item.name)) continue;
    const { tag, name, prefix } = item;
    let hint = `Check the closing quote of ${name} in <${tag}>.`;
    if (typeof prefix === 'string' && /^[\w .:-]{0,32}$/.test(prefix)) {
      for (const quote of ['"', "'"]) {
        const start = `<${tag} ${name}=${quote}${prefix}>`;
        if (html.includes(start) && html.indexOf(start) === html.lastIndexOf(start)) {
          const exact = `Replace ${start} with ${start.slice(0, -1)}${quote}>.`;
          if (exact.length <= MESSAGE_MAX) hint = exact;
          break;
        }
      }
    }
    hints.push(hint);
  }
  if (!hints.length) return null;
  const cause = 'The missing quote swallowed later elements.';
  const advice = 'Fix this before treating null references or waiting for elements.';
  const message = `${cause} ${advice}`;
  const record = errorRecord({ name: 'MarkupError', message }, 'load');
  let text = hints[0];
  for (const hint of hints.slice(1)) {
    if (text.length + 1 + hint.length <= MESSAGE_MAX) text += ` ${hint}`;
  }
  const context = 'An empty dropdown was visible. ';
  if (empty && context.length + text.length <= MESSAGE_MAX) text = context + text;
  for (const sentence of [cause, advice]) {
    if (text.length + 1 + sentence.length > MESSAGE_MAX) break;
    text += ` ${sentence}`;
  }
  record.message = pageText(text, MESSAGE_MAX);
  return record;
}

// In the page, try a real alternative in at most two enabled dropdowns. Ignore list
// boxes, disabled groups and hidden placeholders. A dependency can replace the next menu.
function probeMenus() {
  const changed = new Set();
  const tried = new Set();
  let empty = false;
  for (let attempt = 0; attempt < 2; attempt++) {
    for (const [index, menu] of document.querySelectorAll('select').entries()) {
      // A redraw can replace the control itself. Prefer a stable id, then its position.
      const key = menu.id || index;
      if (changed.has(menu) || tried.has(key) || !menu.isConnected || menu.multiple || menu.size > 1 || menu.matches(':disabled')
        || menu.closest('[inert], [aria-disabled="true"], [aria-busy="true"], [aria-hidden="true"]')
        || !menu.checkVisibility({ opacityProperty: true, visibilityProperty: true })
        || !menu.getClientRects().length) continue;
      if (!menu.options.length) empty = true;
      const option = Array.from(menu.options).find((item) => !item.selected && item.value !== ''
        && !item.matches(':disabled') && !item.closest('[hidden]'));
      if (!option) continue;
      changed.add(menu);
      tried.add(key);
      menu.selectedIndex = option.index;
      menu.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
      menu.dispatchEvent(new Event('change', { bubbles: true }));
      break;
    }
    if (changed.size === 0) break;
  }
  return { changed: changed.size > 0, empty };
}

// Strings from the page: control characters out, shortened. Anything that isn't a string is empty.
function pageText(value, max) {
  if (typeof value !== 'string') return '';
  let out = '';
  for (const ch of value.slice(0, max * 2)) {
    const code = ch.codePointAt(0);
    out += code < 32 || code === 127 ? ' ' : ch;
    if (out.length >= max) break;
  }
  return out.slice(0, max);
}

function clampNumber(value) {
  return Number.isFinite(value) ? Math.round(Math.min(Math.max(value, -BOX_LIMIT), BOX_LIMIT)) : null;
}

/**
 * One sample as measure() reported it, checked in Node (a page can forge it): known finding types only, a box of
 * four finite numbers, short strings, at most MAX_SAMPLE_FINDINGS findings. Returns { viewportWidth, viewportHeight,
 * pageWidth, findings }.
 */
export function sanitizeSample(raw) {
  const sample = raw && typeof raw === 'object' ? raw : {};
  const findings = [];
  const listed = Array.isArray(sample.findings) ? sample.findings : [];
  // The page-too-wide finding comes last from measure(): it goes first, so the cap never drops it.
  const wideFirst = [
    ...listed.filter((f) => f?.type === 'wide').slice(0, 1), ...listed.filter((f) => f?.type !== 'wide'),
  ];
  for (const f of wideFirst.slice(0, MAX_SAMPLE_FINDINGS)) {
    if (!f || typeof f !== 'object' || !TYPE_RANK.has(f.type) || !Array.isArray(f.box) || f.box.length !== 4) continue;
    const box = f.box.map(clampNumber);
    if (box.some((v) => v === null)) continue;
    const kind = /^[a-z+-]{1,40}$/.test(f.kind) ? f.kind : 'unknown';
    findings.push({
      type: f.type,
      kind,
      text: pageText(f.text, TEXT_MAX),
      box,
      where: typeof f.where === 'string' ? pageText(f.where, TEXT_MAX) : null,
      note: typeof f.note === 'string' ? pageText(f.note, TEXT_MAX) : null,
    });
  }
  const size = (v) => (Number.isFinite(v) && v >= 0 ? Math.round(Math.min(v, BOX_LIMIT)) : 0);
  const nonNegInt = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : null);
  return {
    viewportWidth: size(sample.W),
    viewportHeight: size(sample.H),
    pageWidth: size(sample.scrollW),
    findings,
    stability: {
      observerActive: sample.observerActive === true,
      domMutations: nonNegInt(sample.domMut),
      canvasOps: nonNegInt(sample.canvasOps),
      runningAnimations: nonNegInt(sample.runningAnims),
      pendingTimers: nonNegInt(sample.pendingTimers),
      fontsLoaded: sample.fontsLoaded === true,
    },
  };
}

function findingKey(f) {
  return f.type === 'wide' ? 'wide' : `${f.type}|${f.kind}|${f.text}`;
}

/**
 * Whether two consecutive sanitized samples prove the layout is completely static and settled (zero DOM or canvas
 * mutations, zero running animations, fonts loaded, identical viewport/page dimensions and identical finding set).
 * Fails safe (returns false) if any stability counter is missing or forged.
 */
export function isSampleSettled(prev, curr) {
  const a = prev?.stability;
  const b = curr?.stability;
  if (!a || !b) return false;
  if (!a.observerActive || !b.observerActive) return false;
  if (!a.fontsLoaded || !b.fontsLoaded) return false;
  if (a.domMutations === null || b.domMutations === null || a.domMutations !== b.domMutations) return false;
  if (a.canvasOps === null || b.canvasOps === null || a.canvasOps !== b.canvasOps) return false;
  if (a.runningAnimations !== 0 || b.runningAnimations !== 0) return false;
  if (a.pendingTimers !== 0 || b.pendingTimers !== 0) return false;
  if (curr.viewportWidth <= 0 || prev.viewportWidth !== curr.viewportWidth || prev.pageWidth !== curr.pageWidth) {
    return false;
  }
  const keysA = new Set((prev.findings || []).map(findingKey));
  const keysB = new Set((curr.findings || []).map(findingKey));
  if (keysA.size !== keysB.size) return false;
  for (const key of keysA) {
    if (!keysB.has(key)) return false;
  }
  return true;
}

/**
 * An uncaught page error as a record: its name (a plain identifier, else "Error"), the first line of its message
 * (shortened) and a fingerprint of the two with every run of digits as "#" (an error that quotes a changing number,
 * such as a radius or a frame count, is one error). The message goes to the caller only, never into a log.
 */
export function errorRecord(error, phase) {
  const rawName = typeof error?.name === 'string' ? error.name : '';
  const name = /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(rawName) ? rawName : 'Error';
  const rawMessage = typeof error?.message === 'string' ? error.message : String(error ?? '');
  const firstLine = rawMessage.split('\n', 1)[0];
  const shape = firstLine.replace(/[0-9]+/g, '#');
  const fp = createHash('sha256').update(`${name}\n${shape}`, 'utf8').digest('hex').slice(0, 12);
  return { phase, fp, name, message: pageText(firstLine, MESSAGE_MAX) };
}

/**
 * The findings to send: every width's persistent findings in priority order (type, then how many samples saw it,
 * then width order), at most `max`, numbered 1, 2, ... per width in that order (the numbers drawn on its screenshot).
 * @param {Map<number, object[]|null>} perWidth persistent findings per width, in the request's width order
 * @returns {{ ordered: object[], byWidth: Map<number, object[]> }}
 */
export function selectFindings(perWidth, max) {
  const widthOrder = [...perWidth.keys()];
  const all = [];
  for (const [width, list] of perWidth) for (const [i, f] of (list || []).entries()) all.push({ ...f, width, i });
  all.sort((a, b) => TYPE_RANK.get(a.type) - TYPE_RANK.get(b.type) || b.seen - a.seen
    || widthOrder.indexOf(a.width) - widthOrder.indexOf(b.width) || a.i - b.i);
  const byWidth = new Map(widthOrder.map((w) => [w, []]));
  const ordered = all.slice(0, max).map(({ i: _i, ...f }) => {
    const mine = byWidth.get(f.width);
    const numbered = { n: mine.length + 1, ...f };
    mine.push(numbered);
    return numbered;
  });
  return { ordered, byWidth };
}

// Each width's task reports its persistent findings once; all of them get the selection when the last one has.
function createGate(widths, max) {
  const reported = new Map();
  let release;
  const selection = new Promise((resolve) => { release = resolve; });
  return {
    selection,
    arrive(width, list) {
      if (!reported.has(width)) {
        reported.set(width, list);
        if (reported.size === widths.length) {
          release(selectFindings(new Map(widths.map((w) => [w, reported.get(w)])), max));
        }
      }
      return selection.then((s) => s.byWidth.get(width) || []);
    },
  };
}

/**
 * A checkLayout bound to one GuardedBrowser.
 * @param {import('./guarded-browser.mjs').GuardedBrowser} guardedBrowser
 * @param {{ options?: object, log?: Console }} [config]
 */
export function createLayoutChecker(guardedBrowser, { options = {}, log = console } = {}) {
  const o = { ...CHECK_DEFAULTS, ...options };
  if (!Number.isInteger(o.maxConcurrency) || o.maxConcurrency < 1) {
    throw new RangeError('maxConcurrency must be a positive integer');
  }
  if (typeof o.earlyExitSettled !== 'boolean') {
    throw new TypeError('earlyExitSettled must be a boolean');
  }
  const slots = createConcurrencyGate(o.maxConcurrency);

  // One width: open, load, sample, report to the gate, screenshot with the boxes, use the first control, watch.
  async function checkWidth(width, html, { signal, contexts, gate, progress, deadlineAt }) {
    let arrived = false;
    const stage = (name) => { progress.byWidth[width] = name; };
    try {
      stage('open');
      const context = await guardedBrowser.newContext(profileFor(width, o));
      if (signal.aborted) {
        // The deadline passed while it opened: the teardown may have run already, so it is closed here.
        await within(context.close(), o.teardownMs).catch(() => {});
        throw new CheckTimeout();
      }
      contexts.push(context);
      await context.addInitScript(HOOK);
      const page = await context.newPage();
      // Distinct by phase and fingerprint as they come, at most maxErrorsPerPhase a phase, so an error thrown every
      // frame can't crowd out a new one.
      const errors = new Map();
      const perPhase = { load: 0, control: 0 };
      let phase = 'load';
      const keep = (record) => {
        const key = `${record.phase}|${record.fp}`;
        if (errors.has(key) || perPhase[record.phase] >= o.maxErrorsPerPhase) return;
        errors.set(key, record);
        perPhase[record.phase] += 1;
      };
      page.on('pageerror', (error) => {
        // Only synchronous dispatch proves attribution. A timer that fires during the
        // menu watch must retain its original fingerprint for the backend's recheck.
        const failure = /^\s*at probeMenus \(/m.test(error.stack || '')
          ? { name: error.name, message: `While changing a dropdown: ${error.message}` }
          : error;
        keep(errorRecord(failure, phase));
      });
      await page.setContent(HOST, { waitUntil: 'load' });
      const frameElement = await page.$('#f');
      const frame = await frameElement.contentFrame();
      // A step that runs page code (settleStep). Past stepTimeoutMs, the page frame is asked a trivial evaluate: the
      // frame's main thread runs one task at a time, so it answers once a long task ends (a slow page) and never in
      // an endless loop. Answered: the step's own answer if it comes soon after, else SKIPPED. Neither answered
      // within hangConfirmMs (cut to the deadline): HUNG, with a "Hang" error for the phase; if the deadline left
      // less than minHangConfirmMs to ask, the check is "timed_out".
      let hadLateOrSkipped = false;
      const step = async (promise, optional = false) => {
        const t0 = Date.now();
        const r = await settleStep(promise, () => frame.evaluate(() => true), {
          stepTimeoutMs: o.stepTimeoutMs, hangConfirmMs: o.hangConfirmMs, minHangConfirmMs: o.minHangConfirmMs,
          lateStepGraceMs: o.lateStepGraceMs, until: deadlineAt - o.answerReserveMs,
        });
        if (r.outcome === 'done' && !r.late) return r.value;
        hadLateOrSkipped = true;
        const stageName = progress.byWidth[width];
        // Times and codes only.
        log.info(`[CHECK_LAYOUT] slow step width=${width} stage=${stageName} ms=${Date.now() - t0} outcome=${r.outcome}`);
        if (r.outcome === 'hung') {
          keep(errorRecord({ name: 'Hang', message: HANG_MESSAGES[phase] }, phase));
          return HUNG;
        }
        // Too close to the deadline to tell slow from stopped: the check ran out of time ("timed_out", which the
        // backend's guard treats as no answer), never a "Hang" it did not confirm.
        if (r.outcome === 'unconfirmed') {
          if (optional) return SKIPPED;
          throw new CheckTimeout();
        }
        if (r.outcome === 'skipped') {
          // When the skipped step ends after all (or fails with its context), for the logs: how long it really took.
          promise.then(() => true, () => false).then((ok) => log.info(
            `[CHECK_LAYOUT] skipped step ended width=${width} stage=${stageName} ms=${Date.now() - t0} ok=${ok}`));
          return SKIPPED;
        }
        return r.value;
      };

      // Extra diagnostics must never turn an otherwise usable answer into a timeout.
      const optionalProbe = (fn, arg) => {
        if (deadlineAt - o.answerReserveMs - Date.now() < o.minHangConfirmMs) return SKIPPED;
        return step(frame.evaluate(fn, arg).catch(() => null), true);
      };

      stage('load');
      const tMount = Date.now();
      const loaded = await within(page.evaluate(mountPage, html), o.loadTimeoutMs).then(
        () => true,
        (error) => {
          if (error instanceof StepTimeout) return false;
          throw error;
        },
      );
      if (signal.aborted) throw new CheckTimeout();
      if (!loaded) {
        arrived = true;
        gate.arrive(width, null);
        return {
          width, loaded: false, loadMs: null, pageWidth: 0, wide: false, control: 'none', shot: null, persistentCount: 0,
          errors: [...errors.values()],
        };
      }
      const tLoad = Date.now();
      const loadMs = tLoad - tMount;

      stage('sample');
      const seen = new Map();
      let last = sanitizeSample(null);
      let prevSample = null;
      let consecutiveSettled = 0;
      const requiredSettledPairs = Math.max(1, o.minSeen - 1);
      // Wider than the screen at any sample: also when the cap leaves its finding out, the guard needs it.
      let wide = false;
      let hung = false;
      for (const [sample, ms] of o.samplesMs.entries()) {
        await waitUntil(tLoad + ms, signal);
        // A page that breaks the measurement (it replaced a built-in it uses) gives an empty sample.
        const raw = await step(frame.evaluate(measure).catch(() => null));
        if (raw === HUNG) {
          hung = true;
          break;
        }
        // Alive but this sample's measurement did not come back: the sample does not count.
        if (raw === SKIPPED) continue;
        last = sanitizeSample(raw);
        if (last.viewportWidth > 0 && last.pageWidth > last.viewportWidth + 1) wide = true;
        for (const f of last.findings) {
          // One "wide" finding a width, whatever the overflow measured at each sample.
          const key = findingKey(f);
          const entry = seen.get(key) || { ...f, seen: 0, sample: -1 };
          // Once per sample (two labels with the same text count once), with that sample's first box: the latest
          // box, since the screenshot is taken right after the last sample.
          if (entry.sample === sample) continue;
          seen.set(key, { ...entry, text: f.text, box: f.box, where: f.where, note: f.note, seen: entry.seen + 1, sample });
        }
        if (prevSample && isSampleSettled(prevSample, last)) {
          consecutiveSettled += 1;
        } else {
          consecutiveSettled = 0;
        }
        if (
          o.earlyExitSettled
          && !hadLateOrSkipped
          && consecutiveSettled >= requiredSettledPairs
          && sample < o.samplesMs.length - 1
        ) {
          break;
        }
        prevSample = last;
      }
      const persistent = [...seen.values()].filter((f) => f.type === 'wide' || f.seen >= o.minSeen);
      arrived = true;
      const mine = await gate.arrive(width, persistent);
      if (signal.aborted) throw new CheckTimeout();
      const diagnostics = [];
      const result = (fields) => ({
        width, loaded: true, loadMs, pageWidth: last.pageWidth, wide, control: 'none', shot: null,
        persistentCount: persistent.length,
        errors: [
          ...[...diagnostics, ...errors.values()].filter((e) => e.phase === 'load').slice(0, o.maxErrorsPerPhase),
          ...[...errors.values()].filter((e) => e.phase === 'control'),
        ],
        ...fields,
      });
      // A page that stopped answering: what was measured, and its "Hang" error.
      if (hung) return result({});

      stage('screenshot');
      let shot = null;
      const frameBox = await frameElement.boundingBox();
      if (mine.length > 0 && frameBox) {
        const taken = await step((async () => {
          await page.evaluate(drawBoxes, {
            boxes: mine.filter((f) => f.type !== 'wide').map((f) => ({ n: f.n, box: f.box })),
            left: frameBox.x,
            top: frameBox.y,
          });
          const jpeg = await page.screenshot({ type: 'jpeg', quality: o.shotQuality, clip: frameBox });
          await page.evaluate(drawBoxes, { boxes: [], left: 0, top: 0 });
          return jpeg;
        })());
        if (taken === HUNG) return result({});
        if (taken !== SKIPPED) shot = taken.toString('base64');
      }

      stage('control');
      phase = 'control';
      const picked = await step(
        frame.evaluate(pickControl, { preferSource: PREFER.source, avoidSource: AVOID.source }).catch(() => null),
      );
      if (picked === HUNG) return result({ shot });
      const target = picked === SKIPPED ? null
        : sanitizeTarget(picked, last.viewportWidth || width, last.viewportHeight || 1);
      let control = 'none';
      if (target && frameBox) {
        control = target.kind;
        // A click waits for the page to take it: a handler that never returns (for (;;) {}) hangs it.
        const used = await step((async () => {
          await page.mouse.click(frameBox.x + target.x, frameBox.y + target.y);
          if (target.kind === 'range') for (let i = 0; i < o.rangeSteps; i += 1) await page.keyboard.press('ArrowRight');
        })());
        if (used === HUNG) return result({ shot, control });
      }
      // Cut to the deadline less the reserve: a page whose steps were slow still answers, instead of "timed_out".
      const now = Date.now();
      const watchUntil = Math.min(now + o.controlWatchMs, deadlineAt - o.answerReserveMs);
      if (watchUntil - now < o.controlWatchMs) {
        log.info(`[CHECK_LAYOUT] control watch cut width=${width} ms=${Math.max(0, watchUntil - now)}`);
      }
      await waitUntil(watchUntil, signal);
      // Finish the full primary watch first. A menu can reset the lesson and cancel
      // a pending button callback. Nothing mandatory may wait behind these probes.
      const inspected = await optionalProbe(swallowedTags, html);
      if (inspected === HUNG || inspected === SKIPPED) return result({ shot, control });
      let empty = false;
      if (inspected?.hasMenus === true) {
        const menus = await optionalProbe(probeMenus);
        empty = menus?.empty === true;
        if (menus?.changed === true) {
          await waitUntil(Math.min(Date.now() + o.controlWatchMs, deadlineAt - o.answerReserveMs), signal);
        }
      }
      // Empty can be intentional. Use it only as context for a proven error.
      const markup = markupError(inspected?.found, html, empty);
      if (markup) diagnostics.push(markup);
      return result({ shot, control });
    } finally {
      // A width that ends early (an error, the deadline) still reports, so the other width never waits on it.
      if (!arrived) gate.arrive(width, null);
    }
  }

  /**
   * Check the layout of `html` at `widths`. Resolves the answer the HTTP route returns (without `success`).
   * @throws {CheckBusy} another check is running here
   * @throws {CheckFailed} anything but the deadline, named by stage and code only
   */
  return async function checkLayout({ html, widths = [...o.widths] }) {
    if (!slots.tryAcquire()) throw new CheckBusy();
    const t0 = Date.now();
    const warm = guardedBrowser.running();
    const controller = new AbortController();
    const { signal } = controller;
    const contexts = [];
    // Each width's stage, for the logs: "sample,control".
    const progress = { byWidth: {} };
    const stageText = () => (Object.keys(progress.byWidth).length
      ? widths.map((w) => progress.byWidth[w] || '-').join(',') : 'launch');
    const stopped = new Promise((_, reject) => {
      signal.addEventListener('abort', () => reject(new CheckTimeout()), { once: true });
    });
    stopped.catch(() => {});
    const deadlineAt = t0 + o.deadlineMs;
    const timer = setTimeout(() => controller.abort(), o.deadlineMs);
    let launchMs = 0;
    let tasks = [];
    try {
      let results;
      try {
        await Promise.race([guardedBrowser.browser(), stopped]);
        launchMs = Date.now() - t0;
        const gate = createGate(widths, o.maxFindings);
        tasks = widths.map((w) => checkWidth(w, html, { signal, contexts, gate, progress, deadlineAt }));
        results = await Promise.race([Promise.all(tasks), stopped]);
        const { ordered } = await gate.selection;
        const status = results.every((r) => r.loaded) ? 'ok' : 'inconclusive';
        const errors = results.flatMap((r) => r.errors.map((e) => ({ width: r.width, ...e })));
        const answer = {
          status,
          warm,
          findings_total: results.reduce((sum, r) => sum + r.persistentCount, 0),
          findings: ordered.map(({ n, width, type, kind, text, box, where, note, seen }) => (
            { n, width, type, kind, text, box, where, note, seen })),
          errors,
          widths: Object.fromEntries(results.map((r) => [String(r.width), {
            loaded: r.loaded, load_ms: r.loadMs, page_width: r.pageWidth, wide: r.wide, control: r.control, shot: r.shot,
          }])),
          timings: { total_ms: Date.now() - t0, launch_ms: launchMs },
        };
        log.info(`[CHECK_LAYOUT] status=${status} widths=${widths.join(',')} findings=${ordered.length} `
          + `errors=${errors.length} loaded=${results.map((r) => Number(r.loaded)).join(',')} `
          + `load_ms=${results.map((r) => r.loadMs ?? '-').join(',')} control=${results.map((r) => r.control).join(',')} `
          + `warm=${warm} launch_ms=${launchMs} ms=${answer.timings.total_ms}`);
        return answer;
      } catch (error) {
        if (error instanceof CheckTimeout) {
          log.warn(`[CHECK_LAYOUT] status=timed_out stage=${stageText()} warm=${warm} ms=${Date.now() - t0}`);
          return {
            status: 'timed_out', warm, findings_total: 0, findings: [], errors: [], widths: {},
            timings: { total_ms: Date.now() - t0, launch_ms: launchMs },
          };
        }
        // Its stage and code only: the error's message can quote the page.
        const code = errorCode(error);
        log.error(`[CHECK_LAYOUT] failed stage=${stageText()} code=${code}`);
        throw new CheckFailed(stageText(), code);
      }
    } finally {
      try {
        clearTimeout(timer);
        controller.abort();
        // Close the contexts within the teardown budget; a context that won't close (a page stuck in a loop holds
        // its renderer) ends with Chromium, and the next check launches a new one.
        const teardownUntil = Date.now() + o.teardownMs;
        const closeBudgetMs = slots.active > 1 ? Math.floor(o.teardownMs / 2) : o.teardownMs;
        const closeUntil = Date.now() + closeBudgetMs;
        const closed = await within(Promise.all(contexts.map((c) => c.close().catch(() => {}))), closeBudgetMs)
          .then(() => true, () => false);
        // Every width's task, not the first to fail: one stuck in newContext needs the reset too.
        const ended = await within(Promise.allSettled(tasks), Math.max(0, closeUntil - Date.now()))
          .then(() => true, () => false);
        if (!closed || !ended) {
          log.warn(`[CHECK_LAYOUT] teardown stalled (closed=${closed} ended=${ended}); resetting the browser`);
          try {
            await slots.beginReset(Math.max(0, teardownUntil - Date.now()));
            await guardedBrowser.reset().catch(() => {});
          } finally {
            slots.endReset();
          }
        }
      } finally {
        slots.release();
      }
    }
  };
}

