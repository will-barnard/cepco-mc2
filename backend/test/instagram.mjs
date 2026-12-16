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
const names = [{ phrase: ' big red ', label: 'Big Red' }, { phrase: ' jane smith ', label: 'Jane Smith' }];
const blogPosts = [
  { id: 100, title: 'Big Red: a 1974 Rhodes Stage 73 gets new tolex', tags: ['Rhodes'], text: 'Tolex, tines and a harp rebuild for Big Red.', date: '2022-03-14T12:00:00Z', instrument_id: 1 },
  { id: 101, title: 'Clavinet D6 restoration', tags: ['Hohner'], text: 'New hammer tips and strings on a Clavinet D6.', date: '2021-01-01T12:00:00Z', instrument_id: null },
  { id: 102, title: 'Walnut case Rhodes Stage 73 with a plexi lid', tags: ['Rhodes', 'Custom Shop'], text: 'Another walnut case build with a smoked plexi lid, custom tolex and a fully restored harp. Ready to ship.', date: '2023-05-01T12:00:00Z', instrument_id: null },
  { id: 103, title: 'Wurlitzer 200A serial 102345 for Jane Smith', tags: ['Wurlitzer'], text: 'Reeds, amp recap.', date: '2020-02-01T12:00:00Z', instrument_id: null },
  { id: 104, title: 'Mark I Stage 73 serial 14012345', tags: ['Rhodes'], text: 'Full restoration.', date: '2022-06-01T12:00:00Z', instrument_id: null },
];
const igPosts = [
  // Anchored by the linked instrument and the nickname.
  { id: 10, caption: 'Big Red is back! Fresh tolex, new tines and a full harp rebuild. #rhodes', posted_at: '2022-03-11T12:00:00Z', suggested_instrument_id: 1 },
  // The reported problem: a 2026 walnut/plexi build vs a 2023 walnut/plexi post.
  { id: 11, caption: 'Fresh out of the Custom Shop: walnut case Stage 73 with a smoked plexi lid. Built 2026. #rhodes #walnut', posted_at: '2026-11-20T12:00:00Z', suggested_instrument_id: null },
  // Same wording, same month as 102 -- but still nothing identifying: "maybe" at most.
  { id: 12, caption: 'Another walnut case build with a smoked plexi lid, custom tolex and a fully restored harp, headed to Nashville for Matilda', posted_at: '2023-05-03T12:00:00Z', suggested_instrument_id: null },
  // Same serial years later: flagged, but as maybe a later job.
  { id: 13, caption: 'Wurlitzer 200A #102345 back in for new reeds', posted_at: '2025-08-01T12:00:00Z', suggested_instrument_id: null },
  // Different serial from 104: ruled out.
  { id: 14, caption: 'Mark I Stage 73, serial 14099999, full restoration', posted_at: '2022-06-02T12:00:00Z', suggested_instrument_id: null },
  // A Wurlitzer can't be the Rhodes post.
  { id: 15, caption: 'Wurlitzer 200A with Big Red vibes', posted_at: '2022-03-12T12:00:00Z', suggested_instrument_id: null },
];
const scored = match.scoreDuplicates(igPosts, blogPosts, { names });
const ids = (id) => (scored.get(id) || []).map((c) => c.blog_post_id);
const s10 = scored.get(10);
check('anchored duplicate ranks first and is likely', s10[0]?.blog_post_id === 100 && s10[0].score >= match.LIKELY, s10);
check('anchors listed', s10[0].anchors.includes('Same instrument in MC2') && s10[0].anchors.includes('Both name “Big Red”'), s10[0].anchors);
check('walnut/plexi 2026 build does NOT match the 2023 walnut/plexi post', !ids(11).length, scored.get(11));
const s12 = (scored.get(12) || []).find((c) => c.blog_post_id === 102);
check('same wording a few days apart: only a maybe, says nothing identifies it', s12 && s12.score < match.LIKELY && !s12.anchors.length
  && s12.reasons[0].startsWith('Nothing identifies'), scored.get(12));
const s13 = (scored.get(13) || []).find((c) => c.blog_post_id === 103);
check('same serial years later: flagged as maybe a later job', s13 && s13.anchors.includes('Same serial 102345')
  && s13.reasons.some((r) => r.startsWith('Far apart')), scored.get(13));
check('different serials rule it out', !ids(14).includes(104), scored.get(14));
check('Wurlitzer vs Rhodes rules it out, even with a shared name', !ids(15).includes(100), scored.get(15));
// An "identifier" in lots of posts (the shop's zip code) identifies nothing.
const zipBlog = Array.from({ length: 8 }, (_, k) => ({ id: 200 + k, title: `Post ${k}`, tags: [], text: `Visit us, Chicago IL 60622. Item ${k}`, date: '2024-01-01', instrument_id: null }));
const zipScored = match.scoreDuplicates([{ id: 20, caption: 'Open house Saturday, Chicago IL 60622', posted_at: '2025-06-01', suggested_instrument_id: null }], zipBlog, { names });
check('a common number is not an anchor', !(zipScored.get(20) || []).some((c) => c.anchors.length), zipScored.get(20));
check('shop vocabulary carries no weight', match.tokenize('Walnut case Stage 73 plexi lid custom tolex 1974').length === 0, match.tokenize('Walnut case Stage 73 plexi lid custom tolex 1974'));

// --- dry-dock replies ---------------------------------------------------------
check('verdict from JSON with chatter', judge.parseVerdict('Sure! {"verdict": "Same", "reason": "Same serial.", "shared": [], "contradictions": []} Hope that helps')?.verdict === 'same');
check('a bare "same" with no working is only unsure', judge.parseVerdict('same')?.verdict === 'unsure');
check('verdict from a bare word', judge.parseVerdict('different')?.verdict === 'different');
check('unreadable reply -> null', judge.parseVerdict('no idea') === null);
const thinking = '<think>Hmm, {"verdict": "same"} would be wrong, both are just walnut cases. Same model though.</think>\n{"a_identifiers": ["{weird} brace"], "shared": [], "contradictions": [], "verdict": "different", "reason": "Only shop vocabulary in common."}';
check('qwen3-style <think> block skipped, braces inside strings handled', judge.parseVerdict(thinking)?.verdict === 'different', judge.parseVerdict(thinking));
check('cut-off thinking with no answer -> null', judge.parseVerdict('<think>Looking at A, serial {123} ... same') === null);
const A = 'Fresh walnut case Stage 73, serial 14012345, for Jane';
const B = 'Mark I Stage 73 (#14012345) in a walnut case';
check('shared serial quote verified', judge.verifyShared([{ a: 'serial 14012345', b: '#14012345' }], A, B).length === 1);
check('shop vocabulary quote rejected', judge.verifyShared([{ a: 'walnut case', b: 'walnut case' }], A, B).length === 0);
check('a nickname MC2 matched on both sides counts', judge.verifyShared([{ a: 'Big Red', b: 'Big Red' }], 'Big Red is back', 'Big Red gets tolex', ['Big Red']).length === 1);
check('made-up quote rejected', judge.verifyShared([{ a: 'Big Red', b: 'Big Red' }], A, B).length === 0);
const row = { caption: 'New walnut case Stage 73 with plexi lid', blog_title: 'Walnut case Stage 73', blog_text: 'With a plexi lid.', anchors: [], conflicts: [] };
const d1 = judge.decide({ verdict: 'same', reason: 'Both walnut', shared: [{ a: 'walnut case', b: 'Walnut case' }], contradictions: [] }, row);
check('"same" with only shop vocabulary becomes unsure', d1.verdict === 'unsure' && !d1.evidence.length, d1);
const d2 = judge.decide({ verdict: 'same', reason: 'x', shared: [], contradictions: ['different years'] }, { ...row, anchors: ['Same serial 1'] });
check('"same" with a contradiction becomes unsure', d2.verdict === 'unsure', d2);
const prompt = judge.buildPrompt({
  caption: cap, posted_at: '2022-03-11', instrument_label: '1974 Mark I “Big Red”', blog_title: 'Big Red', blog_tags: ['Rhodes'],
  blog_text: '<p>Hello <b>there</b></p>', blog_date: '2022-03-14', blog_instrument_label: null, anchors: [], conflicts: [],
});
check('prompt has both sides, the gap, and says nothing identifies it', prompt.includes('A) Instagram post') && prompt.includes('Hello there')
  && prompt.includes('3 days apart') && prompt.includes('found NO identifier') && !prompt.includes('<p>'), prompt);
check('system prompt says shop vocabulary is not evidence', /walnut cases, plexi lids/.test(judge.SYSTEM));

// --- dry-dock client: telling a proxy cut-off from dry-dock's own timeout ---
{
  const http = require('http');
  const srv = http.createServer((req, res) => {
    res.statusCode = 504;
    res.setHeader('Content-Type', req.url.includes('own') ? 'application/json' : 'text/html');
    res.end(req.url.includes('own') ? '{"detail":"Generation timed out after 120s on worker macbook-coder-1."}' : '<html>504 Gateway Time-out</html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const config = require('../src/config.js');
  const drydock = require('../src/services/drydock.js');
  Object.assign(config.drydock, { baseUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'k' });
  const err1 = await drydock.generate({ prompt: 'x', timeout: 5 }).catch((e) => e);
  check('proxy 504 named as a proxy cut-off, run should stop', /by a proxy/.test(err1.message) && err1.retry === 'later' && err1.elapsedMs >= 0, err1.message);
  config.drydock.baseUrl += '/own';
  const err2 = await drydock.generate({ prompt: 'x', timeout: 5 }).catch((e) => e);
  check('dry-dock’s own 504 points at GENERATE_TIMEOUT_SECONDS', /GENERATE_TIMEOUT_SECONDS/.test(err2.message), err2.message);
  srv.close();
}

// --- dry-dock client: background (submit / poll) ------------------------------
{
  const http = require('http');
  const config = require('../src/config.js');
  const drydock = require('../src/services/drydock.js');
  drydock.polling.intervalMs = 20;
  let scenario = 'ok';
  let polls = 0;
  const srv = http.createServer((req, res) => {
    let b = ''; req.on('data', (c) => { b += c; });
    req.on('end', () => {
      res.setHeader('Content-Type', 'application/json');
      if (req.method === 'POST') {
        const body = JSON.parse(b);
        polls = 0;
        if (scenario === 'old') { res.end(JSON.stringify({ content: 'inline', worker: 'w', pool: 'coder', mode: body.mode })); return; }
        res.statusCode = 202;
        res.end(JSON.stringify({ job_id: 'j1', status: 'running', worker: 'macbook-coder-1', pool: 'coder', model: 'qwen3:32b', mode: scenario === 'nomode' ? null : body.mode, async: body.async }));
        return;
      }
      polls += 1;
      if (scenario === 'lost') { res.statusCode = 404; res.end('{"detail":"No such generate job"}'); return; }
      if (polls < 3) { res.end('{"status":"running"}'); return; }
      if (scenario === 'timeout') { res.end('{"status":"error","error_status":504,"error":"Generation timed out after 900s"}'); return; }
      res.end(JSON.stringify({ status: 'done', content: '{"verdict":"different"}', worker: 'macbook-coder-1', pool: 'coder', model: 'qwen3:32b', mode: 'deep', elapsed_ms: 95000 }));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  Object.assign(config.drydock, { baseUrl: `http://127.0.0.1:${srv.address().port}`, apiKey: 'k' });
  let submitted = null;
  const out = await drydock.generate({ prompt: 'x', mode: 'deep', background: true, timeout: 900, onSubmitted: (j) => { submitted = j; } });
  check('background: submits, polls through running, returns the answer', out.content === '{"verdict":"different"}' && out.model === 'qwen3:32b' && polls === 3 && submitted?.job_id === 'j1', { out, polls });
  scenario = 'timeout';
  const e1 = await drydock.generate({ prompt: 'x', mode: 'deep', background: true }).catch((e) => e);
  check('background: dry-dock’s own timeout points at GENERATE_ASYNC_TIMEOUT_SECONDS', /GENERATE_ASYNC_TIMEOUT_SECONDS/.test(e1.message) && e1.retry === 'later', e1.message);
  scenario = 'lost';
  const e2 = await drydock.generate({ prompt: 'x', mode: 'deep', background: true }).catch((e) => e);
  check('background: a forgotten job (restart) says so', /lost track/.test(e2.message) && e2.retry === 'later', e2.message);
  scenario = 'nomode';
  const e3 = await drydock.generate({ prompt: 'x', mode: 'deep', background: true }).catch((e) => e);
  check('background: mode not honoured is refused before waiting', /didn’t honour mode/.test(e3.message) && e3.retry === 'never', e3.message);
  scenario = 'old';
  const out2 = await drydock.generate({ prompt: 'x', mode: 'deep', background: true });
  check('an older dry-dock without async answers inline', out2.content === 'inline', out2);
  srv.close();
  drydock.polling.intervalMs = 3000;
}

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
