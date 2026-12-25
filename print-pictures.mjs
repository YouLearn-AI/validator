// The pictures of an exported PDF, at the size they print (ops I-3878).
//
// Chromium puts every pixel of a picture in the PDF, however small it prints, and stores a PNG or WebP one without
// loss, so a page with dozens of photos from the web can make a file larger than Cloud Run sends in one answer
// (32 MiB). So before the page prints, each picture with more pixels than `scale` times its printed size is drawn at
// that size on a layer over the page and captured as a JPEG, and the capture takes its place. The layer is a canvas
// drawn from the picture the page already holds: nothing is fetched again, and no picture is decoded outside
// the sandbox. The canvas itself can't be read (the picture is another site's), so the renderer captures the screen.
//
// Left as they are: a picture within that size, an SVG (it prints as lines, sharp at any size), the page's own
// drawings (data: and blob: URLs), and a picture that can't be captured.

export const PRINT_PICTURES = Object.freeze({
  // Twice the CSS size, as a Word file's pictures (export-docx.mjs): 192 dots per inch on paper.
  scale: 2,
  jpegQuality: 85,
  // Chromium captures no side longer than this.
  maxSide: 16_000,
});

const SVG_TYPE = /^image\/svg\+xml\b/i;

/** The address a picture was asked for at, before any redirect and with no #fragment: its element's currentSrc. */
function askedUrl(request) {
  let first = request;
  while (first.redirectedFrom()) first = first.redirectedFrom();
  return first.url().split('#', 1)[0];
}

/** Watches the pictures `page` loads from now on; the set it returns fills with the addresses of the SVG ones. */
export function watchVectorPictures(page) {
  const urls = new Set();
  page.on('response', (response) => {
    if (SVG_TYPE.test(response.headers()['content-type'] ?? '')) urls.add(askedUrl(response.request()));
  });
  return urls;
}

// Runs in the page: numbers each large picture not numbered yet, from `from`, and answers [{ index, width, height }],
// the size to capture it at.
function markLargePictures({ from, scale, vectors }) {
  const asLines = new Set(vectors);
  const large = [];
  for (const image of document.images) {
    if (image.dataset.printPicture || !image.complete) continue;
    if (!/^https?:/.test(image.currentSrc) || asLines.has(image.currentSrc.split('#', 1)[0])) continue;
    const { naturalWidth, naturalHeight } = image;
    const printed = image.getBoundingClientRect();
    if (!naturalWidth || !naturalHeight || !printed.width || !printed.height) continue;
    const share = scale * Math.max(printed.width / naturalWidth, printed.height / naturalHeight);
    if (share >= 1) continue;
    const width = Math.ceil(naturalWidth * share);
    const height = Math.ceil(naturalHeight * share);
    const index = from + large.length;
    image.dataset.printPicture = String(index);
    large.push({ index, width, height });
  }
  return large;
}

// Runs in the page: shows the picture on the layer, as large as fits the window, and answers the clip that captures
// it at its full size.
function showPicture({ index, width, height }) {
  const image = document.querySelector(`[data-print-picture="${index}"]`);
  const fit = Math.min(1, window.innerWidth / width, window.innerHeight / height);
  // What shows through a transparent picture: the background colors of the picture and of all it stands in.
  const behind = [];
  for (let element = image; element; element = element.parentElement) {
    const { backgroundColor } = getComputedStyle(element);
    behind.push(`linear-gradient(${backgroundColor},${backgroundColor})`);
  }
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  canvas.dataset.printPictureLayer = '';
  canvas.style.cssText = `position:fixed;left:0;top:0;width:${width * fit}px;height:${height * fit}px;`
    + `max-width:none;max-height:none;background:${behind.join(',')},#fff;z-index:2147483647`;
  const context = canvas.getContext('2d');
  context.imageSmoothingQuality = 'high';
  context.drawImage(image, 0, 0, width, height);
  document.body.append(canvas);
  return { x: window.scrollX, y: window.scrollY, width: width * fit, height: height * fit, scale: 1 / fit };
}

// Runs in the page: takes the layer away and puts its capture in the picture's place.
async function replacePicture({ index, jpeg }) {
  document.querySelector('[data-print-picture-layer]').remove();
  const image = document.querySelector(`[data-print-picture="${index}"]`);
  const src = `data:image/jpeg;base64,${jpeg}`;
  const capture = new Image();
  capture.src = src;
  await capture.decode();
  image.removeAttribute('srcset');
  image.src = src;
  await image.decode();
}

function removeLayer() {
  document.querySelector('[data-print-picture-layer]')?.remove();
}

/**
 * Puts the page's large pictures at `scale` times their printed size, one at a time, until none is left: one that
 * was still loading when the page said it had drawn can arrive meanwhile.
 * @param {import('playwright').Page} page the drawn page, in print media at the paper's width
 * @param {{ vectors: Set<string>, options?: Partial<typeof PRINT_PICTURES> }} config
 *   vectors: watchVectorPictures' set
 * @returns {Promise<{ fitted: number, kept: number }>} pictures replaced, and large ones that could not be
 */
export async function fitPictures(page, { vectors, options = {} }) {
  const { scale, jpegQuality, maxSide } = { ...PRINT_PICTURES, ...options };
  const markFrom = (from) => page.evaluate(markLargePictures, { from, scale, vectors: [...vectors] });
  let kept = 0;
  let marked = 0;
  let large = await markFrom(marked);
  if (large.length === 0) return { fitted: 0, kept };
  const devtools = await page.context().newCDPSession(page);
  while (large.length > 0) {
    for (const picture of large) {
      if (Math.max(picture.width, picture.height) > maxSide) {
        kept += 1;
        continue;
      }
      try {
        const clip = await page.evaluate(showPicture, picture);
        const { data } = await devtools.send('Page.captureScreenshot', {
          format: 'jpeg', quality: jpegQuality, captureBeyondViewport: false, clip,
        });
        await page.evaluate(replacePicture, { index: picture.index, jpeg: data });
      } catch (error) {
        if (page.isClosed()) throw error;
        kept += 1;
        await page.evaluate(removeLayer);
      }
    }
    marked += large.length;
    large = await markFrom(marked);
  }
  await devtools.detach();
  return { fitted: marked - kept, kept };
}
