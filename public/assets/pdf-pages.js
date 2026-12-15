// Counts a PDF's pages in the browser, for the cost estimate before upload.
// Same approach as countPdfPages in src/pipeline/timings.js: page objects in
// the file, then inside compressed object streams (inflated with the
// browser's DecompressionStream), then the page-tree /Count. Resolves to
// null when none of those work; the server then guesses from file size.
// Loaded as a plain script (window.PdfPages) and by tests via require().

(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.PdfPages = api;
}(typeof self !== 'undefined' ? self : this, () => {
  const PAGE_RE = /\/Type\s*\/Page(?![a-zA-Z])/g;
  const COUNT_RE = /\/Count\s+(\d+)/g;
  const OBJSTM_RE = /<<((?:(?!<<|>>)[\s\S])*?\/Type\s*\/ObjStm[\s\S]*?)>>\s*stream(?:\r\n|\n|\r)/g;

  const latin1 = (bytes) => {
    let out = '';
    for (let i = 0; i < bytes.length; i += 0x8000) out += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return out;
  };
  const pageObjects = (text) => (text.match(PAGE_RE) || []).length;
  const maxCount = (text) => Math.max(0, ...[...text.matchAll(COUNT_RE)].map((m) => Number(m[1])));

  async function inflate(bytes) {
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate'));
    return latin1(new Uint8Array(await new Response(stream).arrayBuffer()));
  }

  async function objectStreamText(bytes, text) {
    if (typeof DecompressionStream === 'undefined') return '';
    const parts = [];
    for (const m of text.matchAll(OBJSTM_RE)) {
      const length = Number((m[1].match(/\/Length\s+(\d+)(?!\s+\d+\s+R)/) || [])[1]);
      const start = m.index + m[0].length;
      const end = length ? start + length : text.indexOf('endstream', start);
      try {
        parts.push(await inflate(bytes.subarray(start, end)));
      } catch {
        // not deflate, or damaged: skip this stream
      }
    }
    return parts.join('\n');
  }

  /** @param {Uint8Array} bytes @returns {Promise<number|null>} */
  async function countPages(bytes) {
    try {
      const text = latin1(bytes);
      const plain = pageObjects(text);
      if (plain > 0) return plain;
      const inner = await objectStreamText(bytes, text);
      const compressed = pageObjects(inner);
      if (compressed > 0) return compressed;
      return Math.max(maxCount(text), maxCount(inner)) || null;
    } catch {
      return null;
    }
  }

  /** @param {File} file */
  async function countFilePages(file) {
    return countPages(new Uint8Array(await file.arrayBuffer()));
  }

  return { countPages, countFilePages };
}));
