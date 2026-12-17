'use strict';

/**
 * Photo fingerprints for "is this the same photo?" (Dec 2026, the Instagram
 * catch-up's photo check -- services/photoMatch.js).
 *
 * Two 64-bit perceptual hashes per picture, both from a small greyscale copy:
 *   d  difference hash -- is each pixel brighter than the one to its right
 *      (9x8 grid). Survives resizing, recompression and colour tweaks.
 *   p  DCT hash -- the low frequencies of a 32x32 copy against their
 *      median. Survives the same, and disagrees with d in different ways.
 * Hashes alone can't tell two shots of alike pianos on the same bench apart
 * (tested: a different keyboard in the same spot came within 3-6 bits), and
 * the shop takes a lot of those. So the hashes are only a quick shortlist
 * (p within SHORTLIST_MAX bits), and what decides is a third check:
 *   thumb  a 64px greyscale copy, kept per photo. Two photos are the same
 *          shot when the EDGES of their 32x32 versions correlate at
 *          SAME_EDGES or more. Copies of one exposure -- resized,
 *          recompressed, brightened, centre-cropped -- scored 0.994+; a
 *          different piano on the same bench 0.86-0.94, the same piano moved
 *          3% 0.87. (Tested on synthetic shop scenes; tune on real ones.)
 *
 * Instagram crops (square, 4:5 portrait, 1.91:1 landscape) while the blog
 * usually has the full frame, and a crop changes every hash. So the photos
 * Instagram posts are compared AGAINST (blog and inventory photos) also get
 * centred-crop variants at Instagram's shapes; an Instagram photo matches if
 * it's close to any of them -- centred, and pushed hard to either side, which
 * is where Instagram's crop box usually ends up. A crop part-way off
 * centre, or zoomed in, can still slip through.
 *
 * Pure apart from decode(), which uses sharp (required lazily so the maths
 * loads without it).
 */

const WORK = 256;            // longest side of the greyscale working copy
const THUMB = 96;            // longest side of the stored thumbnail (~7 KB)
const SHORTLIST_MAX = 12;    // p-hash bits apart for a pair to be looked at closely
const SAME_EDGES = 0.97;     // edge correlation of the 32x32 copies: same shot
const IG_SHAPES = [
  { v: '1:1', r: 1 },
  { v: '4:5', r: 4 / 5 },
  { v: '1.91:1', r: 1.91 },
];

/** Bytes -> { data (Uint8 greyscale), width, height }, EXIF rotation applied. */
async function decode(buf) {
  // eslint-disable-next-line global-require
  const sharp = require('sharp');
  const { data, info } = await sharp(buf, { failOn: 'none' })
    .rotate()
    .greyscale()
    .resize(WORK, WORK, { fit: 'inside', withoutEnlargement: true })
    .raw()
    .toBuffer({ resolveWithObject: true });
  // greyscale() can still hand back more than one channel for some inputs.
  const ch = info.channels;
  if (ch === 1) return { data, width: info.width, height: info.height };
  const out = new Uint8Array(info.width * info.height);
  for (let i = 0; i < out.length; i += 1) out[i] = data[i * ch];
  return { data: out, width: info.width, height: info.height };
}

/** Area-average a (sub-)rectangle of a greyscale raster down to w x h floats. */
function shrink(img, w, h, crop = { x: 0, y: 0, w: img.width, h: img.height }) {
  const out = new Float64Array(w * h);
  const sx = crop.w / w;
  const sy = crop.h / h;
  for (let oy = 0; oy < h; oy += 1) {
    const y0 = crop.y + oy * sy;
    const y1 = y0 + sy;
    for (let ox = 0; ox < w; ox += 1) {
      const x0 = crop.x + ox * sx;
      const x1 = x0 + sx;
      let sum = 0;
      let area = 0;
      for (let y = Math.floor(y0); y < Math.ceil(y1); y += 1) {
        const wy = Math.min(y + 1, y1) - Math.max(y, y0);
        if (wy <= 0) continue;
        const row = y * img.width;
        for (let x = Math.floor(x0); x < Math.ceil(x1); x += 1) {
          const wx = Math.min(x + 1, x1) - Math.max(x, x0);
          if (wx <= 0) continue;
          sum += img.data[row + x] * wx * wy;
          area += wx * wy;
        }
      }
      out[oy * w + ox] = area ? sum / area : 0;
    }
  }
  return out;
}

const toHex = (bits) => {
  let s = '';
  for (let i = 0; i < 64; i += 4) s += ((bits[i] << 3) | (bits[i + 1] << 2) | (bits[i + 2] << 1) | bits[i + 3]).toString(16);
  return s;
};

function dHash(img, crop) {
  const g = shrink(img, 9, 8, crop);
  const bits = [];
  for (let y = 0; y < 8; y += 1) for (let x = 0; x < 8; x += 1) bits.push(g[y * 9 + x] > g[y * 9 + x + 1] ? 1 : 0);
  return toHex(bits);
}

// 1-D DCT-II basis for N=32, built once.
const N = 32;
const COS = Array.from({ length: 8 }, (_, u) => Float64Array.from({ length: N }, (__, x) => Math.cos(((2 * x + 1) * u * Math.PI) / (2 * N))));

function pHash(img, crop) {
  const g = shrink(img, N, N, crop);
  // Only the top-left 8x8 coefficients are needed: rows first, then columns.
  const rows = new Float64Array(N * 8);
  for (let y = 0; y < N; y += 1) {
    for (let u = 0; u < 8; u += 1) {
      let s = 0;
      for (let x = 0; x < N; x += 1) s += g[y * N + x] * COS[u][x];
      rows[y * 8 + u] = s;
    }
  }
  const coef = [];
  for (let v = 0; v < 8; v += 1) {
    for (let u = 0; u < 8; u += 1) {
      let s = 0;
      for (let y = 0; y < N; y += 1) s += rows[y * 8 + u] * COS[v][y];
      coef.push(s);
    }
  }
  // Median without the DC term (overall brightness says nothing).
  const sorted = coef.slice(1).sort((a, b) => a - b);
  const median = (sorted[31] + sorted[32]) / 2;
  return toHex(coef.map((c) => (c > median ? 1 : 0)));
}

/**
 * A crop of an image at aspect ratio r (width / height), or null if it's
 * already about that shape. pos 0 / 0.5 / 1: hard left (top), centred,
 * hard right (bottom) -- where Instagram's crop box usually ends up.
 */
function centreCrop(img, r, pos = 0.5) {
  const own = img.width / img.height;
  if (Math.abs(own - r) / r < 0.04) return null;
  if (own > r) {
    const w = img.height * r;
    return { x: (img.width - w) * pos, y: 0, w, h: img.height };
  }
  const h = img.width / r;
  return { x: 0, y: (img.height - h) * pos, w: img.width, h };
}
const POSITIONS = [0.5, 0, 1];

/**
 * Fingerprints of a decoded image: [{ v, d, p }]. With crops, also one per
 * Instagram shape the photo isn't already.
 */
function fingerprintImage(img, { crops = false } = {}) {
  if (img.width < 16 || img.height < 16) throw new Error('Image too small to fingerprint');
  const out = [{ v: 'full', d: dHash(img), p: pHash(img) }];
  if (crops) {
    for (const s of IG_SHAPES) {
      for (const pos of POSITIONS) {
        const c = centreCrop(img, s.r, pos);
        if (c) out.push({ v: `${s.v}@${pos}`, d: dHash(img, c), p: pHash(img, c) });
      }
    }
  }
  return out;
}

/** The stored thumbnail: 2 bytes width, 2 bytes height, then greyscale bytes. */
function makeThumb(img) {
  const k = THUMB / Math.max(img.width, img.height);
  const w = Math.max(8, Math.round(img.width * k));
  const h = Math.max(8, Math.round(img.height * k));
  const g = shrink(img, w, h);
  const buf = Buffer.alloc(4 + w * h);
  buf.writeUInt16BE(w, 0);
  buf.writeUInt16BE(h, 2);
  for (let i = 0; i < g.length; i += 1) buf[4 + i] = Math.round(g[i]);
  return buf;
}
function readThumb(raw) {
  // node-pg hands BYTEA back as a Buffer; other drivers as a plain Uint8Array.
  const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  const w = buf.readUInt16BE(0);
  const h = buf.readUInt16BE(2);
  return { width: w, height: h, data: buf.subarray(4, 4 + w * h) };
}

/** -> { hashes: [{ v, d, p }], thumb: Buffer } */
async function fingerprint(buf, opts) {
  const img = await decode(buf);
  return { hashes: fingerprintImage(img, opts), thumb: makeThumb(img) };
}

// --- comparing -----------------------------------------------------------------
// Hex -> two uint32 halves, so popcount stays in plain numbers (fast) rather
// than BigInt. Prepared once per fingerprint before the big comparison loop.
const halves = (hex) => [parseInt(hex.slice(0, 8), 16) >>> 0, parseInt(hex.slice(8), 16) >>> 0];
function pop32(n) {
  let x = n - ((n >>> 1) & 0x55555555);
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
const dist = (a, b) => pop32((a[0] ^ b[0]) >>> 0) + pop32((a[1] ^ b[1]) >>> 0);

function prepare(fp) {
  return { v: fp.v, d: halves(fp.d), p: halves(fp.p) };
}

/**
 * Shortlist: the variant of `target` (prepared list) whose p-hash is
 * closest to the Instagram photo's, if within SHORTLIST_MAX. -> { v, p } | null
 */
function shortlist(igFull, target) {
  let best = null;
  for (const t of target) {
    const p = dist(igFull.p, t.p);
    if (p <= SHORTLIST_MAX && (!best || p < best.p)) best = { v: t.v, p };
  }
  return best;
}

function edges(t, S) {
  const g = new Float64Array(2 * S * (S - 1));
  let k = 0;
  for (let y = 0; y < S; y += 1) for (let x = 0; x < S - 1; x += 1) g[k++] = t[y * S + x + 1] - t[y * S + x];
  for (let y = 0; y < S - 1; y += 1) for (let x = 0; x < S; x += 1) g[k++] = t[(y + 1) * S + x] - t[y * S + x];
  return g;
}
function correlation(a, b) {
  const n = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < n; i += 1) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0;
  let va = 0;
  let vb = 0;
  for (let i = 0; i < n; i += 1) {
    const x = a[i] - ma;
    const y = b[i] - mb;
    num += x * y; va += x * x; vb += y * y;
  }
  return va && vb ? num / Math.sqrt(va * vb) : 0;
}

const SHAPE_R = Object.fromEntries(IG_SHAPES.map((s) => [s.v, s.r]));

/**
 * The close look: edge correlation between an Instagram photo's thumbnail
 * and a target thumbnail, cropped centrally to `variant`'s shape first.
 * -> number (1 = identical)
 */
function edgeScore(igThumbBuf, targetThumbBuf, variant = 'full') {
  const S = 32;
  const a = readThumb(igThumbBuf);
  const b = readThumb(targetThumbBuf);
  const [shape, pos] = String(variant).split('@');
  const crop = shape !== 'full' && SHAPE_R[shape] ? centreCrop(b, SHAPE_R[shape], Number(pos ?? 0.5)) : null;
  return correlation(edges(shrink(a, S, S), S), edges(shrink(b, S, S, crop || undefined), S));
}

const isSameShot = (score) => score >= SAME_EDGES;

module.exports = {
  SHORTLIST_MAX, SAME_EDGES, decode, fingerprint, prepare, shortlist, edgeScore, isSameShot, dist, readThumb,
};
