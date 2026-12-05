// A Word file (.docx) of what the print page drew (ops I-1313): the same parts the PDF prints, made editable.
//
// The renderer draws the document on the web app's print page exactly as for a PDF, then:
//   1. wordSource (run in the page) reads the drawn page into HTML that pandoc reads: math as KaTeX's own MathML,
//      which holds the TeX (pandoc writes it as a Word equation); each picture (a diagram, a timeline, an image,
//      anything drawn) marked to be captured; each block of text wrapped in a <div dir> set from its own first
//      strong letter, as the page's dir="auto" and unicode-bidi: plaintext set it (pandoc writes right-to-left
//      paragraphs and runs from that).
//   2. The renderer captures each marked picture as a PNG from the page (wordPictures).
//   3. A WordConverter turns HTML and pictures into a .docx with pandoc (export-docx-worker.mjs), in a worker
//      thread that is terminated when the render's deadline passes. Its tables get a thin grid, as the chat's do,
//      a right-to-left table lays its columns out right to left (rightToLeftTables), and a part the page starts on
//      a new page (an answer key) starts a new page in Word too (pageBreaks).
// Nothing here parses the answer's text: the page draws it with the chat's components, and pandoc reads the
// page's HTML. Logs hold codes, counts and times only.

import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';
import zlib from 'node:zlib';

const deflateAsync = promisify(zlib.deflate);
const inflateAsync = promisify(zlib.inflate);

const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const MAX_BAND_HEIGHT_CSS = 2400;
const MAX_BAND_GAP_CSS = 500;
const MAX_BAND_AREA_CSS = 688 * 2400;
const CROP_CONCURRENCY = 6;

export const DOCX_TYPE = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document';
// A .docx is a zip file.
export const DOCX_MAGIC = Buffer.from('PK\u0003\u0004', 'latin1');

// The bookmark wordSource gives each part the page starts on a new page; pageBreaks removes it once it placed the
// break. (pandoc renames a name that starts with "_", Word's hidden bookmarks: Word names start with a letter.)
export const PAGE_BREAK_BOOKMARK = 'export_page_break_';

// The two paragraph styles wordSource gives a block the page keeps whole (CSS break-inside: avoid: a timeline's
// step, a card, a callout), in turn, so keepTogether sees where one block ends and the next begins.
export const KEPT_STYLES = Object.freeze(['Kept Together', 'Kept Together Next']);

export const WORD_LIMITS = Object.freeze({
  // wordSource runs in the page and can't import: the bookmark it names each new page's part with.
  pageBreakBookmark: PAGE_BREAK_BOOKMARK,
  keptStyles: KEPT_STYLES,
  // A picture's size in the file, in CSS pixels (pandoc reads them at 96 per inch): at most the text width of a
  // Letter or A4 page with pandoc's 1-inch margins (6.3 in) and its text height (9 in).
  maxWidth: 600,
  maxHeight: 860,
  // A picture taller than a page at that width (a long timeline) goes in as several pictures, one per page, cut
  // between its parts where it can be; no capture is larger than a page.
  // The most captures one file makes, and their total area in CSS pixels (about 40 pages at the print page's
  // width); the rest are left out and counted.
  maxPictures: 120,
  maxArea: 688 * 40_000,
  // Pictures are captured at twice their CSS size, so they stay sharp when printed.
  deviceScaleFactor: 2,
});

export class WordFailed extends Error {
  constructor(code) {
    super(`Word conversion failed (${code})`);
    this.name = 'WordFailed';
    this.code = code;
  }
}

/**
 * Runs in the print page (page.evaluate) after it drew the document. Returns the drawn document as HTML for
 * pandoc, and the captures it names (picture-<n>.png), each a rectangle of the page in document coordinates.
 * Must stay self-contained: Playwright sends its source to the page.
 * @param {{ pageBreakBookmark: string, maxWidth: number, maxHeight: number, maxPictures: number,
 *   maxArea: number }} limits
 * @returns {{ html: string, pictures: { name: string, clip: { x: number, y: number, width: number,
 *   height: number } }[], skipped: number }}
 */
export function wordSource(limits) {
  const root = document.querySelector('.export-print') || document.body;
  // Right-to-left scripts: Hebrew, Arabic, Syriac, Thaana, NKo, Samaritan, Mandaic, Arabic Extended and their
  // presentation forms.
  const RTL = /[\u0590-\u08FF\uFB1D-\uFDFF\uFE70-\uFEFF]/u;
  const LETTER = /\p{L}/u;
  const PICTURES = 'figure, img, svg, canvas, video, picture';
  const TEXT_BLOCKS = 'p, h1, h2, h3, h4, h5, h6, blockquote, pre';
  const TEXT_CELLS = 'li, td, th, dt, dd, figcaption';

  // Hidden on the page (a diagram's controls, a collapsed part): left out of the file too.
  for (const element of root.querySelectorAll('*')) {
    if (getComputedStyle(element).display === 'none') element.setAttribute('data-export-hidden', '');
  }

  // Math: KaTeX's MathML holds the TeX the student saw, which pandoc reads into a Word equation. A formula
  // KaTeX drew without MathML is captured as a picture.
  const formulas = [...root.querySelectorAll('.katex-display, .katex')].filter(
    (element) => !element.parentElement?.closest('.katex-display, .katex'),
  );

  /** The direction a block's own text sets, as dir="auto": its first letter outside math, else its parent's. */
  const direction = (element) => {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT, {
      acceptNode: (node) => (node.parentElement?.closest('.katex, [data-export-hidden]')
        ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT),
    });
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const char of node.data) {
        if (LETTER.test(char)) return RTL.test(char) ? 'rtl' : 'ltr';
      }
    }
    return getComputedStyle(element).direction === 'rtl' ? 'rtl' : 'ltr';
  };

  /** Where to cut a picture `height` tall into slices of at most `slice`: between its parts where it can. */
  const cuts = (element, top, height, slice) => {
    const parts = [...element.querySelectorAll('*')]
      .map((part) => part.getBoundingClientRect())
      .filter((box) => box.height > 0 && box.height < slice)
      .map((box) => [box.top - top, box.bottom - top]);
    const inside = (y) => parts.some(([a, b]) => a < y - 0.5 && y + 0.5 < b);
    const ends = [];
    for (let from = 0; height - from > slice;) {
      const limit = from + slice;
      const candidates = parts.flatMap(([a, b]) => [a, b]).filter((y) => y > from + slice / 2 && y <= limit);
      const cut = Math.floor([limit, ...candidates].filter((y) => !inside(y)).sort((a, b) => b - a)[0] ?? limit);
      ends.push(cut);
      from = cut;
    }
    ends.push(height);
    return ends;
  };

  // Each picture: its captures (one, or one per page for a tall one) and their size in the file.
  const groups = [];
  let captures = 0;
  let area = 0;
  let skipped = 0;
  const picture = (element) => {
    const box = element.getBoundingClientRect();
    if (box.width < 1 || box.height < 1) return;
    const scale = Math.min(1, limits.maxWidth / box.width);
    const slice = limits.maxHeight / scale;
    const ends = box.height > slice ? cuts(element, box.top, box.height, slice) : [box.height];
    if (captures + ends.length > limits.maxPictures || area + box.width * box.height > limits.maxArea) {
      skipped += 1;
      element.setAttribute('data-export-hidden', '');
      return;
    }
    const x = box.left + window.scrollX;
    const y = box.top + window.scrollY;
    const slices = ends.map((end, n) => {
      const from = n ? ends[n - 1] : 0;
      captures += 1;
      return {
        name: `picture-${captures - 1}.png`,
        clip: { x, y: y + from, width: box.width, height: end - from },
        size: [Math.round(box.width * scale), Math.round((end - from) * scale)],
      };
    });
    area += box.width * box.height;
    element.setAttribute('data-export-picture', String(groups.length));
    groups.push(slices);
  };
  for (const formula of formulas) {
    if (!formula.querySelector('math')) picture(formula);
  }
  for (const element of root.querySelectorAll(PICTURES)) {
    if (element.closest('[data-export-hidden], [data-export-picture], .katex')) continue;
    if (element.parentElement?.closest(PICTURES)) continue;
    picture(element);
  }
  for (const block of root.querySelectorAll(`${TEXT_BLOCKS}, ${TEXT_CELLS}`)) {
    if (!block.closest('[data-export-hidden], [data-export-picture]')) {
      block.setAttribute('data-export-dir', direction(block));
    }
  }
  // A block of text the page keeps whole (its CSS break-inside: avoid: a timeline's step, a card, a callout), no
  // taller than a page: its paragraphs are kept on one page in Word too (keepTogether). Each block takes the other of
  // the two styles from the block before it. A table row, a code block, a heading, a list item and a picture are
  // kept whole by Word's own rules; a picture inside the block stays one of its paragraphs.
  let kept = 0;
  for (const element of root.querySelectorAll('*')) {
    if (element.closest('[data-export-hidden], [data-export-picture], [data-export-kept]')) continue;
    if (getComputedStyle(element).breakInside !== 'avoid') continue;
    if (element.matches('table, thead, tbody, tr, td, th, pre, li, h1, h2, h3, h4, h5, h6, .katex, .katex-display')) continue;
    // A picture inside (a callout's icon, a card's chart) is captured on its own and kept with the block's text.
    if (element.getBoundingClientRect().height > limits.maxHeight) continue;
    element.setAttribute('data-export-kept', limits.keptStyles[kept % 2]);
    kept += 1;
  }
  // A part the page starts on a new page (its CSS break-before: an answer key): pandoc writes the element's id as a
  // bookmark before its first paragraph, and pageBreaks starts that paragraph on a new page.
  let breaks = 0;
  for (const element of root.querySelectorAll('*')) {
    if (element.closest('[data-export-hidden], [data-export-picture]')) continue;
    if (['page', 'left', 'right', 'recto', 'verso'].includes(getComputedStyle(element).breakBefore)) {
      element.setAttribute('data-export-break', String(breaks));
      breaks += 1;
    }
  }

  const copy = root.cloneNode(true);
  const MARKS = ['data-export-hidden', 'data-export-picture', 'data-export-dir', 'data-export-break', 'data-export-kept'];
  for (const element of root.querySelectorAll(MARKS.map((name) => `[${name}]`).join(', '))) {
    for (const name of MARKS) element.removeAttribute(name);
  }
  for (const element of copy.querySelectorAll('[data-export-break]')) {
    element.setAttribute('id', `${limits.pageBreakBookmark}${element.getAttribute('data-export-break')}`);
    element.removeAttribute('data-export-break');
  }
  copy.querySelectorAll('[data-export-hidden], script, style, link, noscript, template').forEach((e) => e.remove());
  // pandoc reads a div's data-custom-style as the Word style of the paragraphs in it.
  for (const element of copy.querySelectorAll('[data-export-kept]')) {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('data-custom-style', element.getAttribute('data-export-kept'));
    element.removeAttribute('data-export-kept');
    element.replaceWith(wrapper);
    wrapper.append(element);
  }
  // dir="auto" is the browser's to resolve: pandoc keeps it on a heading, where it outweighs the direction the
  // heading's wrapper sets below, and Word then sets an Arabic title left to right. The wrappers carry it instead.
  for (const element of copy.querySelectorAll('[dir]')) {
    if (!['ltr', 'rtl'].includes(element.getAttribute('dir'))) element.removeAttribute('dir');
  }
  // A button is a control and is left out, unless it holds a picture: the chat draws an image whiteboard's pictures
  // as buttons that open a viewer (image-whiteboard.tsx); the picture stays, its button goes (Codex review).
  for (const button of copy.querySelectorAll('button')) {
    if (button.querySelector('[data-export-picture]')) button.replaceWith(...button.childNodes);
    else button.remove();
  }
  for (const marked of copy.querySelectorAll('[data-export-picture]')) {
    const images = groups[Number(marked.getAttribute('data-export-picture'))].map(({ name, size }) => {
      const img = document.createElement('img');
      img.setAttribute('src', name);
      img.setAttribute('width', String(size[0]));
      img.setAttribute('height', String(size[1]));
      img.setAttribute('alt', '');
      if (groups[Number(marked.getAttribute('data-export-picture'))].length === 1) return img;
      // Slices of one picture, each in its own paragraph: they stack, a page each.
      const paragraph = document.createElement('p');
      paragraph.append(img);
      return paragraph;
    });
    marked.replaceWith(...images);
  }
  for (const formula of copy.querySelectorAll('.katex-display, .katex')) {
    if (formula.parentElement?.closest('.katex-display, .katex')) continue;
    const math = formula.querySelector('math');
    if (math) formula.replaceWith(math);
  }
  for (const block of copy.querySelectorAll('[data-export-dir]')) {
    const wrapper = document.createElement('div');
    wrapper.setAttribute('dir', block.getAttribute('data-export-dir'));
    block.removeAttribute('data-export-dir');
    if (block.matches(TEXT_CELLS)) {
      wrapper.append(...block.childNodes);
      block.append(wrapper);
    } else {
      block.replaceWith(wrapper);
      wrapper.append(block);
    }
  }
  return { html: copy.innerHTML, pictures: groups.flat().map(({ name, clip }) => ({ name, clip })), skipped };
}

/**
 * Group pictures into bounded vertical raster bands while keeping each picture's original index so the returned
 * PNG array preserves exact document order.
 * @param {{ name: string, clip: { x: number, y: number, width: number, height: number } }[]} pictures
 */
export function planPictureBands(pictures, {
  maxHeight = MAX_BAND_HEIGHT_CSS,
  maxGap = MAX_BAND_GAP_CSS,
  maxArea = MAX_BAND_AREA_CSS,
} = {}) {
  const entries = pictures.map((picture, index) => ({ ...picture, index }));
  entries.sort((a, b) => a.clip.y - b.clip.y || a.clip.x - b.clip.x || a.index - b.index);
  const bands = [];
  let current = null;
  for (const entry of entries) {
    const { clip } = entry;
    const valid = clip && Number.isFinite(clip.x) && Number.isFinite(clip.y)
      && Number.isFinite(clip.width) && Number.isFinite(clip.height)
      && clip.x >= 0 && clip.y >= 0 && clip.width > 0 && clip.height > 0;
    if (!valid) {
      bands.push({ clip: null, items: [entry] });
      continue;
    }
    const x1 = Math.max(0, Math.floor(clip.x));
    const y1 = Math.max(0, Math.floor(clip.y));
    const x2 = Math.max(x1 + 1, Math.ceil(clip.x + clip.width));
    const y2 = Math.max(y1 + 1, Math.ceil(clip.y + clip.height));
    if (current) {
      const nx1 = Math.min(current.x1, x1);
      const ny1 = Math.min(current.y1, y1);
      const nx2 = Math.max(current.x2, x2);
      const ny2 = Math.max(current.y2, y2);
      const gap = y1 - current.y2;
      const height = ny2 - ny1;
      const area = (nx2 - nx1) * height;
      if (height <= maxHeight && gap <= maxGap && area <= maxArea) {
        current.x1 = nx1;
        current.y1 = ny1;
        current.x2 = nx2;
        current.y2 = ny2;
        current.items.push(entry);
        continue;
      }
    }
    current = { x1, y1, x2, y2, items: [entry] };
    bands.push(current);
  }
  return bands.map((band) => (band.clip === null
    ? band
    : {
      clip: { x: band.x1, y: band.y1, width: band.x2 - band.x1, height: band.y2 - band.y1 },
      items: band.items,
    }));
}

/** Decode an 8-bit non-interlaced RGB/RGBA PNG into raw pixel bytes, yielding periodically to keep the event loop responsive. */
export async function decodePng(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('invalid_png');
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idat = [];
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    if (offset + 12 + length > buf.length) throw new Error('truncated_png');
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const data = buf.subarray(offset + 8, offset + 8 + length);
    if (type === 'IHDR') {
      if (length !== 13) throw new Error('invalid_ihdr');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idat.push(data);
    } else if (type === 'IEND') {
      break;
    }
    offset += 12 + length;
  }
  if (width < 1 || height < 1 || bitDepth !== 8 || (colorType !== 6 && colorType !== 2) || interlace !== 0) {
    throw new Error('unsupported_png');
  }
  const bpp = colorType === 6 ? 4 : 3;
  const stride = width * bpp;
  const raw = await inflateAsync(Buffer.concat(idat));
  if (raw.length < height * (stride + 1)) throw new Error('truncated_idat');
  const pixels = Buffer.allocUnsafe(height * stride);
  for (let y = 0; y < height; y += 1) {
    if (y > 0 && (y & 127) === 0) await new Promise((resolve) => setImmediate(resolve));
    const filter = raw[y * (stride + 1)];
    const src = y * (stride + 1) + 1;
    const dst = y * stride;
    if (filter === 0) {
      raw.copy(pixels, dst, src, src + stride);
    } else if (filter === 1) {
      for (let i = 0; i < stride; i += 1) {
        pixels[dst + i] = (raw[src + i] + (i >= bpp ? pixels[dst + i - bpp] : 0)) & 0xff;
      }
    } else if (filter === 2) {
      for (let i = 0; i < stride; i += 1) {
        pixels[dst + i] = (raw[src + i] + (y > 0 ? pixels[dst - stride + i] : 0)) & 0xff;
      }
    } else if (filter === 3) {
      for (let i = 0; i < stride; i += 1) {
        const a = i >= bpp ? pixels[dst + i - bpp] : 0;
        const b = y > 0 ? pixels[dst - stride + i] : 0;
        pixels[dst + i] = (raw[src + i] + ((a + b) >> 1)) & 0xff;
      }
    } else if (filter === 4) {
      for (let i = 0; i < stride; i += 1) {
        const a = i >= bpp ? pixels[dst + i - bpp] : 0;
        const b = y > 0 ? pixels[dst - stride + i] : 0;
        const c = (i >= bpp && y > 0) ? pixels[dst - stride + i - bpp] : 0;
        const p = a + b - c;
        const pa = Math.abs(p - a);
        const pb = Math.abs(p - b);
        const pc = Math.abs(p - c);
        const pr = pa <= pb && pa <= pc ? a : (pb <= pc ? b : c);
        pixels[dst + i] = (raw[src + i] + pr) & 0xff;
      }
    } else {
      throw new Error('unknown_filter');
    }
  }
  return { width, height, bpp, colorType, pixels };
}

function pngChunk(type, data) {
  const out = Buffer.allocUnsafe(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  data.copy(out, 8);
  out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)) >>> 0, 8 + data.length);
  return out;
}

async function encodePngCrop(decoded, x, y, w, h) {
  const { width, bpp, colorType, pixels } = decoded;
  const srcStride = width * bpp;
  const rowBytes = w * bpp;
  const raw = Buffer.allocUnsafe(h * (rowBytes + 1));
  for (let row = 0; row < h; row += 1) {
    const dst = row * (rowBytes + 1);
    raw[dst] = 0;
    const src = (y + row) * srcStride + x * bpp;
    pixels.copy(raw, dst + 1, src, src + rowBytes);
  }
  const compressed = await deflateAsync(raw, { level: 3 });
  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = colorType;
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([PNG_SIGNATURE, pngChunk('IHDR', ihdr), pngChunk('IDAT', compressed), pngChunk('IEND', Buffer.alloc(0))]);
}

/**
 * Decode a single band PNG and encode cropped sub-PNGs for each item in parallel using libuv's zlib pool.
 * @param {Buffer} bandBytes
 * @param {{ x: number, y: number, width: number, height: number }} bandClip
 * @param {{ index: number, name: string, clip: { x: number, y: number, width: number, height: number } }[]} items
 */
export async function cropPngBand(bandBytes, bandClip, items, { concurrency = CROP_CONCURRENCY } = {}) {
  const decoded = await decodePng(bandBytes);
  const sx = decoded.width / bandClip.width;
  const sy = decoded.height / bandClip.height;
  const scale = Math.round(sx);
  if (scale < 1 || Math.abs(sx - scale) > 0.01 || Math.abs(sy - scale) > 0.01) {
    throw new Error('scale_mismatch');
  }
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Math.min(Math.max(1, concurrency), items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < items.length) {
      const pos = cursor;
      cursor += 1;
      const { index, name, clip } = items[pos];
      const cx = Math.max(0, Math.round((clip.x - bandClip.x) * scale));
      const cy = Math.max(0, Math.round((clip.y - bandClip.y) * scale));
      const cw = Math.min(decoded.width - cx, Math.max(1, Math.round(clip.width * scale)));
      const ch = Math.min(decoded.height - cy, Math.max(1, Math.round(clip.height * scale)));
      if (cx >= decoded.width || cy >= decoded.height || cw < 1 || ch < 1) {
        throw new Error('crop_out_of_bounds');
      }
      results[pos] = { index, name, bytes: await encodePngCrop(decoded, cx, cy, cw, ch) };
    }
  }));
  return results;
}

/** Each capture wordSource named, as PNG bytes, in its order: a rectangle of the page, never larger than a page. */
export async function wordPictures(page, pictures, timeout) {
  if (pictures.length === 0) return [];
  const captureOne = (clip) => page.screenshot({ type: 'png', clip, fullPage: true, animations: 'disabled', timeout });
  if (pictures.length === 1) {
    const { name, clip } = pictures[0];
    return [{ name, bytes: await captureOne(clip) }];
  }

  const captured = new Array(pictures.length);
  const bands = planPictureBands(pictures);
  let pendingCrop = null;
  const flushCrop = async () => {
    if (!pendingCrop) return;
    const { promise, items } = pendingCrop;
    pendingCrop = null;
    const ok = await promise;
    if (!ok) {
      for (const { index, name, clip } of items) {
        captured[index] = { name, bytes: await captureOne(clip) };
      }
    }
  };
  try {
    for (const band of bands) {
      if (!band.clip || band.items.length === 1) {
        await flushCrop();
        for (const { index, name, clip } of band.items) {
          captured[index] = { name, bytes: await captureOne(clip) };
        }
        continue;
      }
      const bandBytes = await captureOne(band.clip);
      await flushCrop();
      const promise = cropPngBand(bandBytes, band.clip, band.items)
        .then((crops) => {
          for (const { index, name, bytes } of crops) captured[index] = { name, bytes };
          return true;
        })
        .catch(() => false);
      pendingCrop = { promise, items: band.items };
    }
    await flushCrop();
  } catch (error) {
    if (pendingCrop) await pendingCrop.promise.catch(() => {});
    throw error;
  }
  return captured;
}

/**
 * Each block wordSource styled KEPT_STYLES on one page: every paragraph of it but its last is kept with the next
 * (<w:keepNext />), and each is kept whole (<w:keepLines />), as the print page keeps the block whole. The style ids
 * are pandoc's: the names without spaces. A block's last paragraph is the one the next paragraph's style differs from
 * (the next block has the other style). Only pandoc's own markup is read.
 * @param {string} xml word/document.xml as pandoc wrote it
 * @returns {string}
 */
export function keepTogether(xml) {
  const ids = KEPT_STYLES.map((name) => name.replaceAll(' ', ''));
  const styleOf = (paragraph) => /<w:pStyle w:val="([^"]*)" \/>/.exec(paragraph.split('</w:pPr>')[0])?.[1] ?? null;
  const parts = xml.split(/(?=<w:p>|<w:p )/);
  return parts.map((part, n) => {
    const style = styleOf(part);
    if (!ids.includes(style)) return part;
    const tag = `<w:pStyle w:val="${style}" />`;
    // The split starts every part after the first at a paragraph: the next part is the next paragraph.
    const next = parts[n + 1];
    const keep = next && styleOf(next) === style ? '<w:keepNext /><w:keepLines />' : '<w:keepLines />';
    return part.replace(tag, `${tag}${keep}`);
  }).join('');
}

/**
 * pandoc writes no right-to-left layout for a table (jgm/pandoc#7695: its columns run left to right in Word, though
 * each cell's text is right to left). This gives each table of word/document.xml whose paragraphs are mostly right to
 * left (wordSource set each cell's direction from its own text) the table property that lays its columns out right to
 * left, <w:bidiVisual />, after its style as OOXML orders them. Only pandoc's own markup is read: a cell's text is
 * escaped inside <w:t>, so it can't open or close a table.
 * @param {string} xml word/document.xml as pandoc wrote it
 * @returns {string} the same, each right-to-left table marked
 */
export function rightToLeftTables(xml) {
  const tables = [];
  const open = [];
  for (const match of xml.matchAll(/<w:tbl>|<\/w:tbl>/g)) {
    if (match[0] === '<w:tbl>') open.push(match.index);
    else if (open.length) tables.push([open.pop(), match.index]);
  }
  const marks = [];
  for (const [start, end] of tables) {
    // The table's own paragraphs: a table nested in it is judged on its own.
    let own = '';
    let from = start;
    for (const [innerStart, innerEnd] of tables.filter(([a, b]) => a > start && b < end).sort((x, y) => x[0] - y[0])) {
      if (innerStart < from) continue;
      own += xml.slice(from, innerStart);
      from = innerEnd;
    }
    own += xml.slice(from, end);
    const paragraphs = own.split(/(?=<w:p>|<w:p )/).slice(1).filter((p) => p.includes('<w:t'));
    const rtl = paragraphs.filter((p) => /<w:bidi\s*\/>/.test(p.split('</w:pPr>')[0])).length;
    if (!paragraphs.length || rtl * 2 <= paragraphs.length) continue;
    const props = xml.indexOf('<w:tblPr>', start);
    if (props < 0 || props > end) continue;
    const style = /^<w:tblStyle [^>]*\/>/.exec(xml.slice(props + '<w:tblPr>'.length));
    marks.push(props + '<w:tblPr>'.length + (style ? style[0].length : 0));
  }
  let out = xml;
  for (const at of marks.sort((a, b) => b - a)) out = `${out.slice(0, at)}<w:bidiVisual />${out.slice(at)}`;
  return out;
}

/**
 * pandoc has no page break, so each part the page starts on a new page (wordSource bookmarked it
 * PAGE_BREAK_BOOKMARK<n>) gets one here: its first paragraph starts a new page (<w:pageBreakBefore />, in the place
 * OOXML orders it: after the style, keepNext and keepLines), or, when the part opens with a table, a paragraph that
 * holds only a page break goes before it. The bookmark then goes, so the student's file has none of ours. Only
 * pandoc's own markup is read: text is escaped inside <w:t>, so it can't hold a bookmark.
 * @param {string} xml word/document.xml as pandoc wrote it
 * @returns {string} the same, each such part on a new page
 */
export function pageBreaks(xml) {
  const marks = [...xml.matchAll(/<w:bookmarkStart w:id="(\d+)" w:name="([^"]*)" \/>/g)]
    .filter((match) => match[2].startsWith(PAGE_BREAK_BOOKMARK));
  let out = xml;
  // Last mark first: each break goes in after its own mark, so the marks before it keep their places.
  for (const match of [...marks].reverse()) {
    const at = match.index + match[0].length;
    const rest = out.slice(at);
    const paragraph = /<w:p>|<w:p /.exec(rest);
    const table = rest.indexOf('<w:tbl>');
    if (!paragraph || (table >= 0 && table < paragraph.index)) {
      if (table < 0) continue;
      out = `${out.slice(0, at + table)}<w:p><w:r><w:br w:type="page" /></w:r></w:p>${out.slice(at + table)}`;
      continue;
    }
    const open = at + paragraph.index + rest.slice(paragraph.index).indexOf('>') + 1;
    if (out.startsWith('<w:pPr>', open)) {
      const props = open + '<w:pPr>'.length;
      const lead = /^(<w:pStyle [^>]*\/>)?(<w:keepNext\s*\/>)?(<w:keepLines\s*\/>)?/.exec(out.slice(props))[0];
      out = `${out.slice(0, props + lead.length)}<w:pageBreakBefore />${out.slice(props + lead.length)}`;
    } else {
      out = `${out.slice(0, open)}<w:pPr><w:pageBreakBefore /></w:pPr>${out.slice(open)}`;
    }
  }
  // Then our bookmarks go: each start tag is unique by its id, and so is its end.
  for (const [tag, id] of marks) out = out.replace(tag, '').replace(`<w:bookmarkEnd w:id="${id}" />`, '');
  return out;
}

// The Word file's look, as close to the chat as Word allows (ops I-1313; Soami, 2026-11-29: "preserve the way it
// looks on the actual chat screen"). The chat's font, Geist, is not on a student's computer: the file names Arial,
// the sans face every Word, Pages, Google Docs and LibreOffice has. Body text 11 pt in near-black, headings bold in
// the same colour (pandoc's are blue serif), code on a light grey panel in a monospace face, kept on one page.
export const WORD_LOOK = Object.freeze({
  font: 'Arial',
  codeFont: 'Courier New',
  text: '171717',
  muted: '525252',
  codeFill: 'F5F5F5',
  // Half-points, as OOXML sizes text.
  bodySize: 22,
  codeSize: 18,
  headingSizes: Object.freeze({ Heading1: 34, Heading2: 30, Heading3: 26, Heading4: 24, Heading5: 22, Heading6: 22 }),
});

/** One style of styles.xml by id: its whole element, or null. */
function styleElement(xml, id) {
  const match = new RegExp(`<w:style [^>]*w:styleId="${id}"[^>]*>[\\s\\S]*?</w:style>`).exec(xml);
  return match ? match[0] : null;
}

/** A style's run properties replaced by `rPr` (added when it has none). */
function withRunProps(style, rPr) {
  if (/<w:rPr>[\s\S]*?<\/w:rPr>/.test(style)) return style.replace(/<w:rPr>[\s\S]*?<\/w:rPr>/, rPr);
  return style.replace('</w:style>', `${rPr}</w:style>`);
}

/** A style's paragraph properties with `props` added after its own (made when it has none). */
function withParagraphProps(style, props) {
  if (style.includes('</w:pPr>')) return style.replace('</w:pPr>', `${props}</w:pPr>`);
  if (/<w:pPr\s*\/>/.test(style)) return style.replace(/<w:pPr\s*\/>/, `<w:pPr>${props}</w:pPr>`);
  return style.replace(/(<w:rPr>|<\/w:style>)/, `<w:pPr>${props}</w:pPr>$1`);
}

/**
 * pandoc's styles.xml restyled to WORD_LOOK: the default font and size, headings bold near-black in the body font,
 * links in the chat's link blue, code in a monospace face on a grey panel and never split across pages. Only
 * pandoc's own style elements are rewritten; a style a later pandoc no longer writes is left as it is.
 * @param {string} xml word/styles.xml of pandoc's reference document
 * @returns {string}
 */
export function chatLookStyles(xml) {
  const L = WORD_LOOK;
  const fonts = (face) => `<w:rFonts w:ascii="${face}" w:hAnsi="${face}" w:cs="${face}" w:eastAsiaTheme="minorEastAsia" />`;
  let out = xml.replace(
    /<w:rPrDefault>\s*<w:rPr>[\s\S]*?<\/w:rPr>\s*<\/w:rPrDefault>/,
    (block) => block
      .replace(/<w:rFonts [^>]*\/>/, fonts(L.font))
      .replace(/<w:sz w:val="\d+" \/>/, `<w:sz w:val="${L.bodySize}" />`)
      .replace(/<w:szCs w:val="\d+" \/>/, `<w:szCs w:val="${L.bodySize}" />`)
      .replace('</w:rPr>', `<w:color w:val="${L.text}" /></w:rPr>`),
  );
  const restyle = (id, change) => {
    const style = styleElement(out, id);
    if (style) out = out.replace(style, change(style));
  };
  for (const [id, size] of Object.entries(L.headingSizes)) {
    restyle(id, (style) => withRunProps(style,
      `<w:rPr>${fonts(L.font)}<w:b /><w:bCs /><w:color w:val="${L.text}" /><w:sz w:val="${size}" /><w:szCs w:val="${size}" /></w:rPr>`));
  }
  for (const id of ['Title', 'TitleChar']) {
    restyle(id, (style) => withRunProps(style,
      `<w:rPr>${fonts(L.font)}<w:b /><w:bCs /><w:color w:val="${L.text}" /><w:sz w:val="40" /><w:szCs w:val="40" /></w:rPr>`));
  }
  restyle('Title', (style) => style.replace('<w:jc w:val="center" />', ''));
  restyle('Hyperlink', (style) => withRunProps(style, '<w:rPr><w:color w:val="1D4ED8" /><w:u w:val="single" /></w:rPr>'));
  restyle('SourceCode', (style) => withParagraphProps(style,
    `<w:keepLines /><w:shd w:val="clear" w:color="auto" w:fill="${L.codeFill}" /><w:spacing w:before="120" w:after="120" />`));
  restyle('VerbatimChar', (style) => withRunProps(style,
    `<w:rPr>${fonts(L.codeFont)}<w:sz w:val="${L.codeSize}" /><w:szCs w:val="${L.codeSize}" /></w:rPr>`));
  for (const id of ['Caption', 'ImageCaption', 'TableCaption']) {
    restyle(id, (style) => withRunProps(style, `<w:rPr><w:color w:val="${L.muted}" /><w:sz w:val="18" /></w:rPr>`));
  }
  return out;
}

/**
 * Every table row of word/document.xml kept on one page (<w:cantSplit />): a row cut by a page's foot, its cell's
 * text half on each page, is what a student called a cut. A row taller than a page still breaks: Word breaks it
 * itself. pandoc writes a header row's <w:trPr> (its repeat on each page, <w:tblHeader />); a body row has none.
 * @param {string} xml word/document.xml as pandoc wrote it
 * @returns {string}
 */
export function unsplitRows(xml) {
  return xml
    .replace(/<w:tr>(?!\s*<w:trPr>)/g, '<w:tr><w:trPr><w:cantSplit /></w:trPr>')
    .replace(/<w:tr>(\s*)<w:trPr>(?![\s\S]{0,40}<w:cantSplit)/g, '<w:tr>$1<w:trPr><w:cantSplit />');
}

const WORKER_URL = new URL('./export-docx-worker.mjs', import.meta.url);
// pandoc's own heap is WebAssembly memory, outside these limits; the deadline bounds a conversion's time.
const WORKER_LIMITS = Object.freeze({ maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64 });

/**
 * Pool of pandoc worker threads, started on demand and kept warm across conversions; a timed-out, aborted or
 * crashed conversion terminates only its own worker without disturbing concurrent conversions.
 */
export class WordConverter {
  constructor({ workerUrl = WORKER_URL, maxIdleWorkers = 2 } = {}) {
    if (!Number.isInteger(maxIdleWorkers) || maxIdleWorkers < 0) {
      throw new RangeError('maxIdleWorkers must be a non-negative integer');
    }
    this.workerUrl = workerUrl;
    this.maxIdleWorkers = maxIdleWorkers;
    this.workers = new Set();
    this.idle = [];
    this.next = 0;
    this.pending = new Map();
    this.signalTerminations = new WeakMap();
    this.closed = false;
  }

  get worker() {
    return this.idle[0] ?? this.workers.values().next().value ?? null;
  }

  start() {
    const worker = new Worker(this.workerUrl, { resourceLimits: WORKER_LIMITS });
    this.workers.add(worker);
    worker.on('message', ({ id, bytes, missing, code }) => {
      const job = this.pending.get(id);
      if (!job) return;
      this.settle(id);
      if (this.workers.has(worker) && !this.closed && this.idle.length < this.maxIdleWorkers) {
        this.idle.push(worker);
      } else {
        this.retireWorker(worker);
      }
      if (code) job.reject(new WordFailed(code));
      else job.resolve({ docx: Buffer.from(bytes), missing });
    });
    const fail = () => {
      this.removeWorker(worker);
      for (const [id, job] of [...this.pending]) {
        if (job.worker !== worker) continue;
        this.settle(id);
        job.reject(new WordFailed('worker_died'));
      }
    };
    worker.on('error', fail);
    worker.on('exit', fail);
    return worker;
  }

  removeWorker(worker) {
    this.workers.delete(worker);
    const idx = this.idle.indexOf(worker);
    if (idx >= 0) this.idle.splice(idx, 1);
  }

  retireWorker(worker) {
    this.removeWorker(worker);
    return worker.terminate().catch(() => {});
  }

  settle(id) {
    const job = this.pending.get(id);
    if (!job) return;
    clearTimeout(job.timer);
    if (job.signal && job.onAbort) job.signal.removeEventListener('abort', job.onAbort);
    this.pending.delete(id);
  }

  /**
   * @param {{ html: string, pictures: { name: string, bytes: Buffer }[], language: string }} source
   * @param {number} timeoutMs the time it may take; past it the worker is terminated
   * @param {{ signal?: AbortSignal }} [options]
   * @returns {Promise<{ docx: Buffer, missing: number }>}
   */
  convert({ html, pictures, language }, timeoutMs, { signal } = {}) {
    if (signal?.aborted) return Promise.reject(new WordFailed('timeout'));
    this.closed = false;
    const worker = this.idle.pop() || this.start();
    this.next += 1;
    const id = this.next;
    return new Promise((resolve, reject) => {
      const terminateFor = (code) => {
        if (!this.pending.has(id)) return;
        this.settle(id);
        const done = this.retireWorker(worker);
        if (signal) this.signalTerminations.set(signal, done);
        reject(new WordFailed(code));
      };
      const timer = setTimeout(() => terminateFor('timeout'), timeoutMs);
      const onAbort = signal ? () => terminateFor('timeout') : null;
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, worker, signal, onAbort });
      try {
        const images = pictures.map(({ name, bytes }) => ({ name, bytes: new Uint8Array(bytes) }));
        worker.postMessage({ id, html, images, metadata: { lang: language } });
      } catch {
        terminateFor('worker_died');
      }
    });
  }

  /** Wait for any worker terminated by signal to finish exiting. */
  async waitForAbort(signal) {
    const pending = signal ? this.signalTerminations.get(signal) : null;
    if (pending) await pending;
  }

  /** Ends all workers and fails pending jobs; the next conversion starts a fresh worker. */
  async close() {
    this.closed = true;
    const all = [...this.workers];
    this.workers.clear();
    this.idle.length = 0;
    for (const [id, job] of [...this.pending]) {
      this.settle(id);
      job.reject(new WordFailed('worker_died'));
    }
    await Promise.all(all.map((worker) => worker.terminate().catch(() => {})));
  }
}
