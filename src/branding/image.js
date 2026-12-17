// What an uploaded logo really is, read from its bytes (never from the file
// name or the browser's claim), with its pixel size for keeping the aspect
// ratio. PNG and JPEG are stored as uploaded. SVG and WebP are turned into a
// PNG once, on upload, because Word and the PDF library only embed PNG/JPEG —
// so every report keeps working the same way whatever was uploaded.

const sharp = require('sharp');

const MAX_LOGO_BYTES = 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// JPEG start-of-frame markers that carry the image size (not DHT/JPG/DAC).
const SOF = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function pngInfo(buf) {
  if (buf.length < 24 || !buf.subarray(0, 8).equals(PNG_SIGNATURE) || buf.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { mime: 'image/png', type: 'png', width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
}

function jpegInfo(buf) {
  if (buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) return null;
    const marker = buf[i + 1];
    const length = buf.readUInt16BE(i + 2);
    if (SOF.has(marker)) return { mime: 'image/jpeg', type: 'jpg', width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
    i += 2 + length;
  }
  return null;
}

/** @returns {{ mime: string, type: 'png'|'jpg', width: number, height: number } | null} */
function imageInfo(buf) {
  const info = pngInfo(buf) || jpegInfo(buf);
  return info && info.width > 0 && info.height > 0 && info.width <= 10000 && info.height <= 10000 ? info : null;
}

// A converted logo is drawn about 160 × 60 pt in the header; this leaves room
// for sharp print and the on-screen viewer.
const RASTER_BOX = { width: 1200, height: 600 };
const MAX_INPUT_PIXELS = 40_000_000;

function isWebp(buf) {
  return buf.length > 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP';
}

function svgText(buf) {
  const text = buf.toString('utf8').replace(/^\uFEFF/, '');
  // Skip the XML declaration, comments and a doctype, then expect the <svg> element.
  const head = text.replace(/^\s*(<\?xml[^>]*\?>\s*|<!--[\s\S]*?-->\s*|<!DOCTYPE[^>[]*>\s*)*/i, '');
  return /^<svg[\s>]/i.test(head) ? text : null;
}

/** Anything that could reach outside the file or run code is refused outright. */
function svgProblem(text) {
  if (/<!ENTITY/i.test(text)) return 'That SVG declares XML entities, which are not allowed.';
  if (/<script[\s>]/i.test(text) || /\son[a-z]+\s*=/i.test(text)) return 'That SVG contains scripts, which are not allowed.';
  if (/<foreignObject[\s>]/i.test(text)) return 'That SVG embeds HTML (foreignObject), which is not allowed.';
  const refs = [...text.matchAll(/(?:xlink:)?href\s*=\s*["']\s*([^"']*)["']/gi)].map((m) => m[1]);
  const urls = [...text.matchAll(/url\(\s*["']?\s*([^"')\s]*)/gi)].map((m) => m[1]);
  const external = [...refs, ...urls].find((ref) => !ref.startsWith('#') && !/^data:image\/(png|jpeg|gif|webp);base64,/i.test(ref));
  if (external !== undefined) return 'That SVG links to outside files or web addresses. Save it with all images embedded, or upload a PNG.';
  return null;
}

/** SVG or WebP → PNG that fits RASTER_BOX, keeping transparency. */
async function toPng(buffer, kind) {
  const options = { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' };
  if (kind === 'svg') {
    // Render vector art at a resolution that fills the box, not at 72 dpi.
    const meta = await sharp(buffer, options).metadata();
    const scale = Math.min(RASTER_BOX.width / (meta.width || 300), RASTER_BOX.height / (meta.height || 150));
    options.density = Math.min(2400, Math.max(72, Math.round(72 * scale)));
  }
  const png = await sharp(buffer, options)
    .resize({ ...RASTER_BOX, fit: 'inside', withoutEnlargement: true })
    .png({ compressionLevel: 9 })
    .toBuffer();
  return { ...pngInfo(png), buffer: png };
}

const BAD_TYPE = 'Upload the logo as a PNG, JPEG, SVG or WebP image.';
const DATA_URL = /^data:image\/(png|jpeg|jpg|svg\+xml|webp);base64,([A-Za-z0-9+/=]+)$/;

/**
 * Parses a data URL from the Settings page into a checked PNG or JPEG.
 * @returns {Promise<{ ok: true, image: { mime, type, width, height, buffer }, converted?: 'svg'|'webp' } | { ok: false, error: string }>}
 */
async function parseLogoDataUrl(value) {
  const match = typeof value === 'string' && value.match(DATA_URL);
  if (!match) return { ok: false, error: BAD_TYPE };
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > MAX_LOGO_BYTES) return { ok: false, error: 'The logo must be 1 MB or smaller.' };

  const info = imageInfo(buffer);
  if (info) return { ok: true, image: { ...info, buffer } };

  const kind = isWebp(buffer) ? 'webp' : svgText(buffer) ? 'svg' : null;
  if (!kind) return { ok: false, error: 'That file is not a valid PNG, JPEG, SVG or WebP image.' };
  if (kind === 'svg') {
    const problem = svgProblem(svgText(buffer));
    if (problem) return { ok: false, error: problem };
  }
  try {
    const image = await toPng(buffer, kind);
    if (!image.width || !image.height) throw new Error('empty image');
    return { ok: true, image, converted: kind };
  } catch {
    return { ok: false, error: `That ${kind === 'svg' ? 'SVG' : 'WebP'} file could not be read. Try exporting it again, or upload a PNG.` };
  }
}

/** Width and height that fit inside maxWidth × maxHeight, keeping the shape. */
function fitInside({ width, height }, maxWidth, maxHeight) {
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

module.exports = { imageInfo, parseLogoDataUrl, fitInside, MAX_LOGO_BYTES };
