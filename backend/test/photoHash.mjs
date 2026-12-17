/**
 * Photo check fingerprints (services/photoHash.js, migration 110): copies of
 * one photo match -- resized, recompressed, edited, cropped the way Instagram
 * crops -- and a different piano on the same bench doesn't. Synthetic "shop
 * photos" drawn as SVG, so no image files live in the repo. Needs sharp.
 */
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const ph = require('../src/services/photoHash.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`  PASS  ${name}`); } else { failed += 1; console.log(`  FAIL  ${name}  ${JSON.stringify(detail)}`); }
};

// A busy wall, a floor, a keyboard on a stand, clutter.
function scene({ seed = 1, objX = 300, objW = 900, keys = 73, wood = '#6b3e1f', lid = '#ddd' } = {}) {
  let s = seed;
  const rnd = () => { s = (s * 16807) % 2147483647; return s / 2147483647; };
  let clutter = '';
  for (let i = 0; i < 40; i += 1) clutter += `<circle cx="${rnd() * 1600}" cy="${rnd() * 500}" r="${10 + rnd() * 60}" fill="rgb(${Math.floor(rnd() * 255)},${Math.floor(rnd() * 255)},${Math.floor(rnd() * 255)})" opacity="0.6"/>`;
  let k = '';
  const kw = objW / keys;
  for (let i = 0; i < keys; i += 1) k += `<rect x="${objX + i * kw}" y="700" width="${kw - 1}" height="90" fill="#fafafa"/>`;
  return Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1600" height="1200">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#8aa"/><stop offset="1" stop-color="#334"/></linearGradient></defs>
  <rect width="1600" height="1200" fill="url(#g)"/>${clutter}<rect y="850" width="1600" height="350" fill="#5a4a3a"/>
  <rect x="${objX - 40}" y="600" width="${objW + 80}" height="260" rx="20" fill="${wood}"/>
  <rect x="${objX - 40}" y="560" width="${objW + 80}" height="50" fill="${lid}" opacity="0.8"/>${k}</svg>`);
}

const base = await sharp(scene()).jpeg({ quality: 92 }).toBuffer();
const target = await ph.fingerprint(base, { crops: true });
const prepared = target.hashes.map(ph.prepare);
const crop = (left, width) => sharp(base).extract({ left, top: 0, width, height: 1200 }).resize(1080).jpeg({ quality: 80 }).toBuffer();
async function same(buf) {
  const ig = await ph.fingerprint(buf, { crops: false });
  const s = ph.shortlist(ph.prepare(ig.hashes[0]), prepared);
  return s ? { v: s.v, score: ph.edgeScore(ig.thumb, target.thumb, s.v) } : null;
}
const yes = async (name, buf) => { const r = await same(buf); check(`same photo: ${name}`, r && ph.isSameShot(r.score), r); };
const no = async (name, buf) => { const r = await same(buf); check(`not the same: ${name}`, !r || !ph.isSameShot(r.score), r); };

await yes('resized + recompressed', await sharp(base).resize(640).jpeg({ quality: 55 }).toBuffer());
await yes('webp', await sharp(base).resize(1080).webp({ quality: 70 }).toBuffer());
await yes('brightened / saturated', await sharp(base).modulate({ brightness: 1.15, saturation: 1.3 }).jpeg().toBuffer());
await yes('Instagram square, centred', await crop(200, 1200));
await yes('Instagram square, hard left', await crop(0, 1200));
await yes('Instagram 4:5, centred', await crop(320, 960));
await yes('Instagram 4:5, hard right', await crop(640, 960));
await no('different piano on the same bench', await sharp(scene({ objX: 340, objW: 820, keys: 88, wood: '#3b2412' })).jpeg().toBuffer());
await no('same piano, lid swapped', await sharp(scene({ lid: '#111' })).jpeg().toBuffer());
await no('same scene, piano moved 3%', await sharp(scene({ objX: 348 })).jpeg().toBuffer());
await no('a different photo', await sharp(scene({ seed: 99, objX: 500 })).jpeg().toBuffer());

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
