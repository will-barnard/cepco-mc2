/**
 * Instagram catch-up (migration 108): export parsing, caption cleanup, MC2's
 * guesses, duplicate scoring, dry-dock reply parsing and the zip reader.
 * Pure -- no database or API needed.
 */

import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import zlib from 'zlib';
import { execFileSync } from 'child_process';

process.env.STORAGE_LOCAL_DIR ||= path.join(os.tmpdir(), 'mc2-test-uploads');
const require = createRequire(import.meta.url);
const ig = require('../src/services/instagramExport.js');
const match = require('../src/services/instagramMatch.js');
const judge = require('../src/services/instagramJudge.js');
const zipRead = require('../src/services/zipRead.js');

let passed = 0;
let failed = 0;
const check = (name, cond, detail) => {
  if (cond) { passed += 1; console.log(`  PASS  ${name}`); } else {
    failed += 1;
    console.log(`  FAIL  ${name}${detail !== undefined ? `\n        ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
};

// The export writes UTF-8 bytes as \u00xx escapes.
const mojibake = (s) => Buffer.from(s, 'utf8').toString('latin1');

// --- export parsing ---------------------------------------------------------
const postsJson = [
  { media: [{ uri: 'media/posts/202203/111_n.jpg', creation_timestamp: 1647000000, title: mojibake('Big Red is back 🔥 Café-grade tolex. #rhodes #CustomShop') }] },
  {
    title: 'Before and after on this 1974 Mark I Stage 73, serial 14012345',
    creation_timestamp: 1650000000,
    media: [
      { uri: 'media/posts/202204/222_n.jpg', creation_timestamp: 1650000000, title: '' },
      { uri: 'media/posts/202204/223_n.mp4', creation_timestamp: 1650000000, title: '' },
      { uri: 'media/posts/202204/224_n.webp', creation_timestamp: 1650000000, title: '' },
    ],
  },
  { media: [{ uri: 'media/posts/202205/333.srt', creation_timestamp: 1652000000, title: 'subtitles only' }] },
];
const posts = ig.parsePostsFile(postsJson, 'post');
check('drops a post with no usable files', posts.length === 2, posts.length);
check('single photo: caption from media[0], mojibake fixed', posts[0].caption.startsWith('Big Red is back 🔥 Café'), posts[0].caption);
check('carousel: caption from top level', posts[1].caption.startsWith('Before and after'));
check('carousel keeps order and kinds', posts[1].media.map((m) => m.kind).join() === 'image,video,image', posts[1].media);
check('source key is the first file', posts[1].source_key === 'media/posts/202204/222_n.jpg');
check('date from creation_timestamp', posts[1].posted_at === new Date(1650000000 * 1000).toISOString());
const reels = ig.parsePostsFile({ ig_reels_media: [{ media: [{ uri: 'media/reels/202301/9.mp4', creation_timestamp: 1673000000, title: 'Tine swap timelapse' }] }] }, 'reel');
check('reels.json read', reels.length === 1 && reels[0].kind === 'reel' && reels[0].media[0].kind === 'video', reels);
check('postsFileKind', ig.postsFileKind('x/your_instagram_activity/media/posts_1.json') === 'post'
  && ig.postsFileKind('your_instagram_activity/media/reels.json') === 'reel'
  && ig.postsFileKind('your_instagram_activity/media/archived_posts.json') === null);
check('normUri strips the zip folder', ig.normUri('instagram-cepco-2026/media/posts/1/a.jpg') === 'media/posts/1/a.jpg');
check('fixText leaves real text alone', ig.fixText('Café 🎹') === 'Café 🎹' && ig.fixText('plain') === 'plain');

// --- captions --------------------------------------------------------------
const cap = 'Just finished this one for Dave! #FenderRhodes sounds great #vintage #keys\nLink in bio\n.\n.\n#rhodes #chicago #ep';
const cleaned = ig.cleanCaption(cap);
check('caption: hashtag block, trailing tags and link-in-bio gone; inline tag kept as words',
  cleaned === 'Just finished this one for Dave! Fender Rhodes sounds great', cleaned);
check('title from caption', ig.titleFromCaption(ig.cleanCaption('🔥🔥 Big Red is back! New tolex.')) === 'Big Red is back');
check('long title cut at a word', (ig.titleFromCaption('word '.repeat(40)) || '').length <= 90);

// --- guesses ----------------------------------------------------------------
const instruments = [
  { id: 1, family: 'rhodes', nickname: 'Big Red', model: 'Mark I Stage 73', year: '1974', serial_no: null, customer_name: null },
  { id: 2, family: 'rhodes', nickname: 'Red', model: 'Mark II', year: '1979', serial_no: null, customer_name: null },
  { id: 3, family: 'wurlitzer', nickname: null, model: '200A', year: '1972', serial_no: '14012345', customer_name: 'Jane Smith' },
  { id: 4, family: 'rhodes', nickname: null, model: 'Mark I Stage 73', year: '1974', serial_no: null, customer_name: null },
];
check('instrument by nickname', match.suggestInstrument('Big Red is back on the bench', instruments)?.id === 1);
check('generic one-word nickname ignored', match.suggestInstrument('Red tolex looks great', instruments) === null);
check('instrument by serial', match.suggestInstrument(posts[1].caption, instruments)?.id === 3);
check('model + year alone is not enough', match.suggestInstrument('A 1974 Mark I Stage 73 came in', [instruments[3]]) === null);
check('two pieces equally named -> no guess', match.suggestInstrument('Big Red', [instruments[0], { ...instruments[0], id: 9 }]) === null);

const tags = match.suggestTags('Custom Shop work on a Mark I #rhodes #ForSale', ['Rhodes', 'Custom Shop', 'Mark I', 'Mark II', 'For Sale', 'Wurlitzer'], ['1974']);
check('tags: existing only, hashtags and words, instrument first, never For Sale',
  JSON.stringify(tags) === JSON.stringify(['1974', 'Rhodes', 'Custom Shop', 'Mark I']), tags);
check('title from instrument', match.suggestTitle('x', instruments[0], '2022-03-11') === '1974 Rhodes Mark I Stage 73 “Big Red”');
check('title falls back to a date', match.suggestTitle('#rhodes', null, '2022-03-11T18:00:00Z').startsWith('From the shop — March 11, 2022'));

// --- duplicates ---------------------------------------------------------------
const igPosts = [
  { id: 10, caption: 'Big Red is back! Fresh tolex, new tines and a full harp rebuild. #rhodes', posted_at: '2022-03-11T12:00:00Z', suggested_instrument_id: 1, instrument_nickname: 'Big Red' },
  { id: 11, caption: 'Our new Wurlitzer 200A amp board kits are in stock', posted_at: '2024-06-01T12:00:00Z', suggested_instrument_id: null },
];
const blogPosts = [
  { id: 100, title: 'Big Red: a 1974 Rhodes Stage 73 gets new tolex', tags: ['Rhodes'], text: 'Tolex, tines and a harp rebuild for Big Red.', date: '2022-03-14T12:00:00Z', instrument_id: 1, instrument_nickname: 'Big Red' },
  { id: 101, title: 'Clavinet D6 restoration', tags: ['Hohner'], text: 'New hammer tips and strings on a Clavinet D6.', date: '2021-01-01T12:00:00Z', instrument_id: null },
  { id: 102, title: 'Rhodes Mark II tune-up', tags: ['Rhodes'], text: 'Tines voiced and a new damper felt set.', date: '2019-05-01T12:00:00Z', instrument_id: null },
];
const scored = match.scoreDuplicates(igPosts, blogPosts);
const s10 = scored.get(10);
check('the real duplicate ranks first and is "likely"', s10[0]?.blog_post_id === 100 && s10[0].score >= match.LIKELY, s10);
check('reasons say why', s10[0].reasons.includes('Same instrument') && s10[0].reasons.some((r) => r.startsWith('Posted 3 days')), s10[0].reasons);
check('an unrelated post is not flagged', !(scored.get(11) || []).some((c) => c.blog_post_id === 101), scored.get(11));

// --- dry-dock replies ---------------------------------------------------------
check('verdict from JSON with chatter', JSON.stringify(judge.parseVerdict('Sure! {"verdict": "Same", "reason": "Same serial."} Hope that helps'))
  === JSON.stringify({ verdict: 'same', reason: 'Same serial.' }));
check('verdict from a bare word', judge.parseVerdict('different')?.verdict === 'different');
check('unreadable reply -> null', judge.parseVerdict('no idea') === null);
const prompt = judge.buildPrompt({
  caption: cap, posted_at: '2022-03-11', instrument_label: '1974 Mark I “Big Red”', blog_title: 'Big Red', blog_tags: ['Rhodes'],
  blog_text: '<p>Hello <b>there</b></p>', blog_date: '2022-03-14', blog_instrument_label: null,
});
check('prompt has both sides, HTML stripped', prompt.includes('A) Instagram post') && prompt.includes('Text: Hello there') && !prompt.includes('<p>'), prompt);

// --- zip reader ---------------------------------------------------------------
function crc32(buf) { return zlib.crc32(buf) >>> 0; }
function makeZip(files) {
  const locals = [];
  const central = [];
  let offset = 0;
  for (const { name, data, deflate } of files) {
    const nameBuf = Buffer.from(name);
    const body = deflate ? zlib.deflateRawSync(data) : data;
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x800, 6); lh.writeUInt16LE(deflate ? 8 : 0, 8);
    lh.writeUInt32LE(crc32(data), 14); lh.writeUInt32LE(body.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nameBuf.length, 26);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x800, 8); ch.writeUInt16LE(deflate ? 8 : 0, 10);
    ch.writeUInt32LE(crc32(data), 16); ch.writeUInt32LE(body.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt32LE(offset, 42);
    locals.push(lh, nameBuf, body);
    central.push(ch, nameBuf);
    offset += 30 + nameBuf.length + body.length;
  }
  const cd = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mc2-ig-'));
const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff]), Buffer.alloc(5000, 7)]);
const exportZip = path.join(tmp, 'export.zip');
fs.writeFileSync(exportZip, makeZip([
  { name: 'instagram-cepco-2026-12-15/your_instagram_activity/media/posts_1.json', data: Buffer.from(JSON.stringify(postsJson)), deflate: true },
  { name: 'instagram-cepco-2026-12-15/media/posts/202203/111_n.jpg', data: jpeg, deflate: false },
  { name: 'instagram-cepco-2026-12-15/media/posts/202204/222_n.jpg', data: jpeg, deflate: true },
]));
{
  const zip = await zipRead.open(exportZip);
  const names = zip.entries.map((e) => e.name);
  const jsonEntry = zip.entries.find((e) => ig.postsFileKind(e.name));
  const parsed = ig.parsePostsFile(JSON.parse((await zip.read(jsonEntry)).toString('utf8')), 'post');
  const stored = await zip.read(zip.entries.find((e) => e.name.endsWith('111_n.jpg')));
  const deflated = await zip.read(zip.entries.find((e) => e.name.endsWith('222_n.jpg')));
  const uris = new Set(zip.entries.map((e) => ig.normUri(e.name)));
  await zip.close();
  check('zip: lists entries', names.length === 3, names);
  check('zip: deflated JSON parses into posts', parsed.length === 2 && parsed[0].caption.includes('Café'));
  check('zip: stored and deflated files come back intact', stored.equals(jpeg) && deflated.equals(jpeg));
  check('zip: post files join to entries by uri', uris.has(parsed[0].source_key) && uris.has(parsed[1].source_key));
}
try {
  await zipRead.open(path.join(tmp, 'nope.txt')).catch(async () => {
    fs.writeFileSync(path.join(tmp, 'nope.txt'), 'not a zip');
    await zipRead.open(path.join(tmp, 'nope.txt'));
  });
  check('zip: a non-zip is refused', false);
} catch (err) {
  check('zip: a non-zip is refused', /isn’t a zip/.test(err.message), err.message);
}

// ZIP64, the way a multi-GB export is written (Info-ZIP's -fz forces it).
let haveZip = false;
try { execFileSync('zip', ['-v'], { stdio: 'ignore' }); haveZip = true; } catch { /* no zip CLI */ }
if (haveZip) {
  const dir = path.join(tmp, 'z64', 'media', 'posts', '1');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'a.jpg'), jpeg);
  fs.writeFileSync(path.join(tmp, 'z64', 'posts_1.json'), JSON.stringify(postsJson));
  const z64 = path.join(tmp, 'z64.zip');
  execFileSync('zip', ['-q', '-r', '-fz', z64, '.'], { cwd: path.join(tmp, 'z64') });
  const zip = await zipRead.open(z64);
  const a = await zip.read(zip.entries.find((e) => e.name.endsWith('a.jpg')));
  const j = JSON.parse((await zip.read(zip.entries.find((e) => e.name.endsWith('posts_1.json')))).toString('utf8'));
  await zip.close();
  check('zip64: entries read', a.equals(jpeg) && Array.isArray(j) && j.length === 3);
} else {
  console.log('  SKIP  zip64 (no zip command here)');
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
