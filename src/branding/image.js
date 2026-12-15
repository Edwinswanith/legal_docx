// What an uploaded logo really is, read from its bytes (never from the file
// name or the browser's claim): PNG or JPEG only — the formats both Word and
// the PDF library embed — with its pixel size for keeping the aspect ratio.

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

/**
 * Parses a data URL from the profile page into a checked image.
 * @returns {{ ok: true, image: { mime, type, width, height, buffer } } | { ok: false, error: string }}
 */
function parseLogoDataUrl(value) {
  const match = typeof value === 'string' && value.match(/^data:image\/(png|jpeg|jpg);base64,([A-Za-z0-9+/=]+)$/);
  if (!match) return { ok: false, error: 'Upload the logo as a PNG or JPEG image.' };
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > MAX_LOGO_BYTES) return { ok: false, error: 'The logo must be 1 MB or smaller.' };
  const info = imageInfo(buffer);
  if (!info) return { ok: false, error: 'That file is not a valid PNG or JPEG image.' };
  return { ok: true, image: { ...info, buffer } };
}

/** Width and height that fit inside maxWidth × maxHeight, keeping the shape. */
function fitInside({ width, height }, maxWidth, maxHeight) {
  const scale = Math.min(maxWidth / width, maxHeight / height);
  return { width: Math.round(width * scale), height: Math.round(height * scale) };
}

module.exports = { imageInfo, parseLogoDataUrl, fitInside, MAX_LOGO_BYTES };
