'use strict';

/**
 * The Instagram catch-up's photo check (migration 110). Replaces dry-dock's
 * text judging as the strong signal: if an Instagram photo is one of a blog
 * post's photos, the post is almost certainly already on the blog, and if
 * it's one of a piece's inventory photos, that's the instrument.
 *
 *   run()      in the background: pull the blog, fingerprint every photo
 *              not done yet (Instagram images, blog images, inventory
 *              photos -- services/photoHash.js), compare, then
 *                - suggest the instrument for posts that have none
 *                - re-score duplicates with "Same photo" as an anchor
 *                  (services/instagramMatch.js refreshDuplicates)
 *   compare()  the comparison alone, from stored fingerprints -- quick
 *
 * A match is never acted on by itself: it flags the pair ("Likely on the
 * blog", with both photos side by side) and a person clicks "Already on the
 * blog". Fingerprinting is once per photo; a photo that can't be read keeps
 * its error and is tried again after a day.
 */

const { query } = require('../db');
const storage = require('../storage');
const blog = require('./blog');
const ph = require('./photoHash');

const FETCH_TIMEOUT_MS = 20000;
const MAX_BYTES = 30 * 1024 * 1024;
const CONCURRENCY = 3;
const MAX_PAIRS_SHOWN = 6;

const state = {
  running: false, phase: null, done: 0, total: 0, failed: 0, error: null,
  started_at: null, finished_at: null, matched_posts: null, instrument_hints: null,
};

// Blog image URLs carry a cache-busting ?v= that changes when nothing else
// does; the key is the URL without its query.
function urlKey(u) {
  try { const x = new URL(u); return `${x.origin}${x.pathname}`; } catch { return String(u); }
}
// Shopify's image server can send a small copy -- no need to pull a 4000px
// original to make a 256px fingerprint.
function smallUrl(u) {
  try {
    const x = new URL(u);
    if (/shopify/i.test(x.hostname) || x.pathname.includes('/cdn/shop/')) x.searchParams.set('width', '640');
    return x.href;
  } catch { return u; }
}

async function fetchImage(url) {
  const res = await fetch(smallUrl(url), { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), redirect: 'follow' });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = res.headers.get('content-type') || '';
  if (type && !/^image\//i.test(type)) throw new Error(`Not an image (${type.split(';')[0]})`);
  const len = Number(res.headers.get('content-length') || 0);
  if (len > MAX_BYTES) throw new Error('Image too large');
  return Buffer.from(await res.arrayBuffer());
}

async function save(kind, ref, result) {
  await query(
    `INSERT INTO photo_fingerprints (source_kind, source_ref, hashes, thumb, error, hashed_at)
     VALUES ($1, $2, $3, $4, $5, now())
     ON CONFLICT (source_kind, source_ref) DO UPDATE SET
       hashes = EXCLUDED.hashes, thumb = EXCLUDED.thumb, error = EXCLUDED.error, hashed_at = now()`,
    [kind, String(ref), result.hashes ? JSON.stringify(result.hashes) : null, result.thumb || null,
      result.error ? String(result.error).slice(0, 300) : null],
  );
}

/** [{ kind, ref, load: () => Buffer, crops }] still to fingerprint. */
async function todo() {
  const stale = "(pf.source_ref IS NULL OR (pf.hashes IS NULL AND pf.hashed_at < now() - interval '1 day'))";
  const { rows: igFiles } = await query(
    `SELECT f.id, f.storage_key FROM instagram_files f
       LEFT JOIN photo_fingerprints pf ON pf.source_kind = 'instagram_file' AND pf.source_ref = f.id::text
      WHERE f.kind = 'image' AND f.driver = $1 AND ${stale}`,
    [storage.name],
  );
  const { rows: instPhotos } = await query(
    `SELECT p.id, p.storage_key FROM instrument_photos p
       LEFT JOIN photo_fingerprints pf ON pf.source_kind = 'instrument_photo' AND pf.source_ref = p.id::text
      WHERE p.driver = $1 AND (p.content_type IS NULL OR p.content_type LIKE 'image/%') AND ${stale}`,
    [storage.name],
  );
  const blogUrls = await blogImageMap();
  const { rows: done } = await query(
    `SELECT source_ref FROM photo_fingerprints pf
      WHERE source_kind = 'blog_image' AND NOT ${stale.replace('pf.source_ref IS NULL OR ', '')}`,
  );
  const doneKeys = new Set(done.map((r) => r.source_ref));
  const read = (key) => () => storage.readObject(key);
  return [
    // Instagram's own photos first: the comparison needs them most.
    ...igFiles.map((f) => ({ kind: 'instagram_file', ref: f.id, load: read(f.storage_key), crops: false })),
    ...[...blogUrls.values()].filter((b) => !doneKeys.has(b.key))
      .map((b) => ({ kind: 'blog_image', ref: b.key, load: () => fetchImage(b.url), crops: true })),
    ...instPhotos.map((p) => ({ kind: 'instrument_photo', ref: p.id, load: read(p.storage_key), crops: true })),
  ];
}

/** Every blog image: Map(key -> { key, url, posts: Set(blog post id) }). */
async function blogImageMap() {
  const { rows: posts } = await query('SELECT id, featured_image_url, body_image_urls FROM blog_posts');
  const { rows: photos } = await query('SELECT post_id, url FROM blog_post_photos');
  const map = new Map();
  const add = (postId, url) => {
    if (!url) return;
    const key = urlKey(url);
    if (!map.has(key)) map.set(key, { key, url, posts: new Set() });
    map.get(key).posts.add(postId);
  };
  for (const p of posts) {
    add(p.id, p.featured_image_url);
    for (const u of p.body_image_urls || []) add(p.id, u);
  }
  for (const p of photos) add(p.post_id, p.url);
  return map;
}

async function hashMissing() {
  const items = await todo();
  state.total = items.length;
  state.done = 0;
  state.failed = 0;
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const it = items[next];
      next += 1;
      try {
        // eslint-disable-next-line no-await-in-loop
        const buf = await it.load();
        // eslint-disable-next-line no-await-in-loop
        await save(it.kind, it.ref, await ph.fingerprint(buf, { crops: it.crops }));
      } catch (err) {
        state.failed += 1;
        // eslint-disable-next-line no-await-in-loop
        await save(it.kind, it.ref, { error: err.message || String(err) }).catch(() => {});
      }
      state.done += 1;
    }
  };
  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
}

/**
 * Compare waiting Instagram posts' photos with blog and inventory photos.
 * -> { blog: Map(igPostId -> Map(blogPostId -> [{ file_id, url, score }])),
 *      instrument: Map(igPostId -> { instrument_id, photo_id, file_id, score }) }
 */
async function compare() {
  const blogMatches = new Map();
  const instMatches = new Map();
  const { rows: igPosts } = await query("SELECT id, media FROM instagram_posts WHERE status IN ('new', 'error')");
  const uris = igPosts.flatMap((p) => (p.media || []).filter((m) => m.kind === 'image').map((m) => m.uri));
  if (!uris.length) return { blog: blogMatches, instrument: instMatches };

  const { rows: igFiles } = await query(
    `SELECT f.id, f.uri, pf.hashes FROM instagram_files f
       JOIN photo_fingerprints pf ON pf.source_kind = 'instagram_file' AND pf.source_ref = f.id::text
      WHERE f.uri = ANY($1) AND pf.hashes IS NOT NULL`,
    [uris],
  );
  const fileByUri = new Map(igFiles.map((f) => [f.uri, { id: f.id, full: ph.prepare(f.hashes[0]) }]));

  const images = await blogImageMap();
  const { rows: blogFps } = await query(
    "SELECT source_ref, hashes FROM photo_fingerprints WHERE source_kind = 'blog_image' AND hashes IS NOT NULL",
  );
  const { rows: instFps } = await query(
    `SELECT p.id, p.instrument_id, pf.hashes FROM instrument_photos p
       JOIN photo_fingerprints pf ON pf.source_kind = 'instrument_photo' AND pf.source_ref = p.id::text
      WHERE pf.hashes IS NOT NULL`,
  );
  const targets = [
    ...blogFps.filter((r) => images.has(r.source_ref))
      .map((r) => ({ kind: 'blog_image', ref: r.source_ref, list: r.hashes.map(ph.prepare) })),
    ...instFps.map((r) => ({ kind: 'instrument_photo', ref: String(r.id), instrumentId: r.instrument_id, list: r.hashes.map(ph.prepare) })),
  ];

  // 1. Shortlist on the hashes (cheap), 2. close look at the thumbnails.
  const shortlisted = [];
  for (const f of new Map([...fileByUri.values()].map((x) => [x.id, x])).values()) {
    for (const t of targets) {
      const s = ph.shortlist(f.full, t.list);
      if (s) shortlisted.push({ fileId: f.id, t, v: s.v });
    }
  }
  if (!shortlisted.length) return { blog: blogMatches, instrument: instMatches };
  const thumbs = new Map();
  const want = [...new Set(shortlisted.flatMap((s) => [`instagram_file|${s.fileId}`, `${s.t.kind}|${s.t.ref}`]))];
  const { rows: thumbRows } = await query(
    `SELECT source_kind, source_ref, thumb FROM photo_fingerprints
      WHERE (source_kind || '|' || source_ref) = ANY($1) AND thumb IS NOT NULL`,
    [want],
  );
  for (const r of thumbRows) thumbs.set(`${r.source_kind}|${r.source_ref}`, r.thumb);
  const same = new Map(); // fileId -> [{ t, score }]
  for (const s of shortlisted) {
    const a = thumbs.get(`instagram_file|${s.fileId}`);
    const b = thumbs.get(`${s.t.kind}|${s.t.ref}`);
    if (!a || !b) continue;
    const score = ph.edgeScore(a, b, s.v);
    if (!ph.isSameShot(score)) continue;
    if (!same.has(s.fileId)) same.set(s.fileId, []);
    same.get(s.fileId).push({ t: s.t, score: Math.round(score * 1000) / 1000 });
  }

  for (const p of igPosts) {
    for (const m of p.media || []) {
      const f = fileByUri.get(m.uri);
      const hits = f && same.get(f.id);
      if (!hits) continue;
      for (const { t, score } of hits) {
        if (t.kind === 'blog_image') {
          const img = images.get(t.ref);
          for (const postId of img.posts) {
            if (!blogMatches.has(p.id)) blogMatches.set(p.id, new Map());
            const byPost = blogMatches.get(p.id);
            if (!byPost.has(postId)) byPost.set(postId, []);
            const pairs = byPost.get(postId);
            if (!pairs.some((x) => x.file_id === f.id) && pairs.length < MAX_PAIRS_SHOWN) pairs.push({ file_id: f.id, url: img.url, score });
          }
        } else {
          const best = instMatches.get(p.id);
          if (!best || score > best.score) {
            instMatches.set(p.id, { instrument_id: t.instrumentId, photo_id: Number(t.ref), file_id: f.id, score });
          }
        }
      }
    }
  }
  return { blog: blogMatches, instrument: instMatches };
}

/**
 * An Instagram photo that is one of a piece's inventory photos names the
 * piece. Fills the suggestion only where there's none; a person's "not
 * this instrument" on it (dismissed) sticks.
 */
async function applyInstrumentHints(instMatches) {
  const { rows } = await query(
    "SELECT id, suggested_instrument_id, photo_instrument FROM instagram_posts WHERE status IN ('new', 'error')",
  );
  let hints = 0;
  for (const r of rows) {
    const m = instMatches.get(r.id) || null;
    const prev = r.photo_instrument;
    const dismissed = !!(m && prev && prev.dismissed && prev.instrument_id === m.instrument_id);
    const next = m ? { ...m, dismissed } : null;
    if (m) hints += 1;
    const fill = m && !dismissed && !r.suggested_instrument_id;
    if (JSON.stringify(next) === JSON.stringify(prev) && !fill) continue;
    // eslint-disable-next-line no-await-in-loop
    await query(
      `UPDATE instagram_posts SET photo_instrument = $2,
              suggested_instrument_id = CASE WHEN $3 THEN $4 ELSE suggested_instrument_id END,
              updated_at = now() WHERE id = $1`,
      [r.id, next ? JSON.stringify(next) : null, fill, m ? m.instrument_id : null],
    );
  }
  return hints;
}

async function run() {
  state.phase = 'Reading the blog';
  try { await blog.sync(); } catch (err) { console.warn('[photos] blog sync failed, using what MC2 has:', err.message); }
  state.phase = 'Fingerprinting photos';
  await hashMissing();
  state.phase = 'Comparing';
  const result = await compare();
  state.instrument_hints = await applyInstrumentHints(result.instrument);
  state.matched_posts = result.blog.size;
  // eslint-disable-next-line global-require
  await require('./instagramMatch').refreshDuplicates({ sync: false, photoMatches: result.blog });
}

/** Start a run unless one is going. */
function start() {
  if (state.running) return status();
  Object.assign(state, {
    running: true, phase: 'Starting', done: 0, total: 0, failed: 0, error: null,
    started_at: new Date().toISOString(), finished_at: null,
  });
  run()
    .catch((err) => { state.error = err.message; console.error('[photos] run failed:', err); })
    .finally(() => { state.running = false; state.phase = null; state.finished_at = new Date().toISOString(); });
  return status();
}

async function status() {
  const { rows: [c] } = await query(
    `SELECT count(*) FILTER (WHERE hashes IS NOT NULL)::int AS fingerprinted,
            count(*) FILTER (WHERE hashes IS NULL)::int AS unreadable
       FROM photo_fingerprints`,
  );
  return { ...state, ...c };
}

/** At startup: catch up if any Instagram posts are waiting. */
async function startIfWaiting() {
  const { rows: [r] } = await query("SELECT count(*)::int AS n FROM instagram_posts WHERE status IN ('new', 'error')");
  if (r.n) start();
}

module.exports = {
  start, status, compare, startIfWaiting, urlKey,
};
